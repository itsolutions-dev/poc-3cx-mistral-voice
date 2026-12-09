import { PocError, errorMessage } from '../errors.ts';
import type { Clock } from '../metrics/clock.ts';

/**
 * Minimal read-only client for the 3CX XAPI (configuration REST API, OData v4).
 * Only `POST /connect/token` and GET requests: the verification script must
 * never change anything on the PBX.
 */

export interface TokenInfo {
    accessToken: string;
    expiresInSec: number | null;
    /** Scope granted by the PBX: from the response, else from the JWT `scope` claim. */
    grantedScope: string | null;
    /** Non-secret JWT claims useful for diagnosis (never the token itself). */
    claims: Record<string, unknown>;
}

export interface XapiResponse<T> {
    status: number;
    ms: number;
    body: T;
}

export class XapiHttpError extends PocError {
    readonly status: number;
    readonly path: string;
    /** First part of the response body, for diagnosis (OData error message). */
    readonly bodySnippet: string;

    constructor(path: string, status: number, bodySnippet: string) {
        super('xapi_error', `GET ${path} -> HTTP ${status}${bodySnippet ? `: ${bodySnippet}` : ''}`);
        this.name = 'XapiHttpError';
        this.status = status;
        this.path = path;
        this.bodySnippet = bodySnippet;
    }
}

/** Same request the Call Control SDK makes (scope "mcp xapi", multipart form). */
export const TOKEN_SCOPE = 'mcp xapi';
const SAFE_CLAIMS = ['scope', 'role', 'roles', 'aud', 'iss', 'client_id', 'exp', 'iat', 'nbf'] as const;

/** Decodes the payload of a JWT without verifying it, keeping only non-secret claims. */
export function safeJwtClaims(token: string): Record<string, unknown> {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[1] === undefined) return {};
    try {
        const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        if (typeof payload !== 'object' || payload === null) return {};
        const out: Record<string, unknown> = {};
        for (const key of SAFE_CLAIMS) {
            const value = (payload as Record<string, unknown>)[key];
            if (value !== undefined) out[key] = value;
        }
        return out;
    } catch {
        return {};
    }
}

function scopeFromClaims(claims: Record<string, unknown>): string | null {
    const scope = claims['scope'];
    if (typeof scope === 'string') return scope;
    if (Array.isArray(scope) && scope.every((s) => typeof s === 'string')) return scope.join(' ');
    return null;
}

export interface XapiClientOptions {
    pbxBase: string;
    clientId: string;
    clientSecret: string;
    timeoutMs: number;
    clock: Clock;
    fetchImpl?: typeof fetch;
}

export class XapiClient {
    private readonly opts: XapiClientOptions;
    private readonly fetchImpl: typeof fetch;
    private readonly base: string;
    private token: string | null = null;

    constructor(opts: XapiClientOptions) {
        this.opts = opts;
        this.fetchImpl = opts.fetchImpl ?? fetch;
        this.base = opts.pbxBase.replace(/\/+$/, '');
    }

    async authenticate(): Promise<TokenInfo> {
        const form = new FormData();
        form.append('scope', TOKEN_SCOPE);
        form.append('client_id', this.opts.clientId);
        form.append('client_secret', this.opts.clientSecret);
        form.append('grant_type', 'client_credentials');
        let res: Response;
        try {
            res = await this.fetchImpl(`${this.base}/connect/token`, {
                method: 'POST',
                body: form,
                signal: AbortSignal.timeout(this.opts.timeoutMs),
            });
        } catch (err) {
            throw new PocError('xapi_error', `POST /connect/token failed: ${errorMessage(err)}`, { cause: err });
        }
        const text = await res.text();
        if (!res.ok) throw new XapiHttpError('/connect/token', res.status, snippet(text));
        let body: unknown;
        try {
            body = JSON.parse(text);
        } catch {
            throw new PocError('xapi_error', 'token response is not JSON');
        }
        const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
        const accessToken = record['access_token'];
        if (typeof accessToken !== 'string' || accessToken === '') {
            throw new PocError('xapi_error', 'token response has no access_token');
        }
        this.token = accessToken;
        const claims = safeJwtClaims(accessToken);
        const expires = record['expires_in'];
        const scope = record['scope'];
        return {
            accessToken,
            expiresInSec: typeof expires === 'number' ? expires : null,
            grantedScope: typeof scope === 'string' ? scope : scopeFromClaims(claims),
            claims,
        };
    }

    /** GET a JSON resource under the PBX base (path starts with "/xapi/v1/"). */
    async getJson<T = unknown>(path: string): Promise<XapiResponse<T>> {
        const { status, ms, text } = await this.get(path, 'application/json');
        try {
            return { status, ms, body: JSON.parse(text) as T };
        } catch {
            throw new PocError('xapi_error', `GET ${path}: response is not JSON`);
        }
    }

    async getText(path: string, accept = 'application/xml'): Promise<XapiResponse<string>> {
        const { status, ms, text } = await this.get(path, accept);
        return { status, ms, body: text };
    }

    private async get(path: string, accept: string): Promise<{ status: number; ms: number; text: string }> {
        if (this.token === null) throw new PocError('xapi_error', 'authenticate() must be called first');
        const started = this.opts.clock.now();
        let res: Response;
        try {
            res = await this.fetchImpl(`${this.base}${path}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${this.token}`, Accept: accept },
                signal: AbortSignal.timeout(this.opts.timeoutMs),
            });
        } catch (err) {
            throw new PocError('xapi_error', `GET ${path} failed: ${errorMessage(err)}`, { cause: err });
        }
        const text = await res.text();
        const ms = Math.round((this.opts.clock.now() - started) * 100) / 100;
        if (!res.ok) throw new XapiHttpError(path, res.status, snippet(text));
        return { status: res.status, ms, text };
    }
}

function snippet(text: string): string {
    return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** OData query string with properly encoded values; keys keep their `$`. */
export function odataQuery(params: Record<string, string | number | undefined>): string {
    const parts = Object.entries(params)
        .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
    return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/** OData string literal: single quotes doubled. */
export function odataString(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}
