import { errorMessage } from '../errors.ts';
import { maskPhone } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import { max, percentile } from '../metrics/stats.ts';
import { type CsdlProperty, type Discovery, discover, parseCsdl } from './metadata.ts';
import {
    type QueueRecord,
    type QueueVerdict,
    type UserStatus,
    evaluateQueue,
    odataValues,
    toQueueRecord,
    toUserStatus,
} from './queue-availability.ts';
import { type XapiClient, XapiHttpError, odataQuery, odataString } from './xapi-client.ts';

/**
 * Read-only verification of what the transfer tool needs from XAPI:
 * token -> $metadata discovery -> queues with agents -> agent status -> verdict -> latency.
 * Every step is a check with its own outcome; a failed step skips the ones that depend on it.
 */

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface CheckResult {
    name: string;
    status: CheckStatus;
    detail: string;
    ms: number | null;
}

export interface LatencyStats {
    samples: number;
    p50: number | null;
    p95: number | null;
    max: number | null;
}

export interface XapiCheckReport {
    ts: string;
    credentials: string;
    checks: CheckResult[];
    token: { grantedScope: string | null; expiresInSec: number | null; claims: Record<string, unknown> } | null;
    version: string | null;
    discovery: DiscoverySummary | null;
    queues: QueueReport[];
    latency: { iterations: number; queues: LatencyStats; users: LatencyStats; total: LatencyStats } | null;
}

export interface DiscoverySummary {
    queueSet: string | null;
    queueType: string | null;
    agentsNav: string | null;
    agentType: string | null;
    userSet: string | null;
    userType: string | null;
    statusField: string | null;
    statusEnum: { name: string; members: string[] } | null;
    loggedInValue: string | null;
    registeredField: string | null;
    agentStatusFields: string[];
    queueFallbackFields: string[];
    queueProperties: string[];
    agentProperties: string[];
    userProperties: string[];
}

export interface QueueReport extends QueueVerdict {
    /** Per-agent status-like fields from the queue membership, if any (keyed by extension number). */
    agentStatus: Record<string, Record<string, unknown>>;
    /** Values of the "no answer / fallback" queue fields, with phone numbers masked. */
    fallback: Record<string, unknown>;
}

export interface XapiCheckOptions {
    client: XapiClient;
    clock: Clock;
    credentials: string;
    /** Restrict to one queue number. */
    queue?: string;
    /** Timed repetitions of the queue + user queries. */
    repeat: number;
}

const USER_FILTER_CHUNK = 15;

const describeProps = (props: CsdlProperty[]): string[] =>
    props.map((p) => `${p.name}: ${p.type}${p.kind === 'navigation' ? ' (nav)' : ''}`);

export function summarizeDiscovery(d: Discovery): DiscoverySummary {
    return {
        queueSet: d.queueSet,
        queueType: d.queueType,
        agentsNav: d.agentsNav,
        agentType: d.agentType,
        userSet: d.userSet,
        userType: d.userType,
        statusField: d.statusField,
        statusEnum: d.statusEnum === null ? null : { name: d.statusEnum.name, members: d.statusEnum.members },
        loggedInValue: d.loggedInValue,
        registeredField: d.registeredField,
        agentStatusFields: d.agentStatusFields,
        queueFallbackFields: d.queueFallbackFields,
        queueProperties: describeProps(d.queueProperties),
        agentProperties: describeProps(d.agentProperties),
        userProperties: describeProps(d.userProperties),
    };
}

/** Masks anything that looks like a phone number (7+ digits) inside a JSON-like value. */
export function maskPhones(value: unknown): unknown {
    if (typeof value === 'string') return /\d{7,}/.test(value.replace(/[\s+()-]/g, '')) ? maskPhone(value) : value;
    if (Array.isArray(value)) return value.map(maskPhones);
    if (typeof value === 'object' && value !== null) {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskPhones(v)]));
    }
    return value;
}

/** Turns HTTP failures into an actionable hint for the operator. */
export function explainFailure(err: unknown): string {
    const message = errorMessage(err);
    if (!(err instanceof XapiHttpError)) return message;
    if (err.status === 401) return `${message} — token rejected: check the client id/secret`;
    if (err.status === 403) {
        return `${message} — the credentials have no XAPI rights: in 3CX Admin > Integrations > API enable "3CX Configuration API Access" for this client (with a role that can read queues and users)`;
    }
    if (err.status === 404) return `${message} — path not found on this PBX version`;
    if (err.status === 400 || err.status === 501) return `${message} — query option not supported`;
    return message;
}

function latencyStats(values: number[]): LatencyStats {
    const round = (v: number | null): number | null => (v === null ? null : Math.round(v));
    return { samples: values.length, p50: round(percentile(values, 50)), p95: round(percentile(values, 95)), max: round(max(values)) };
}

const chunk = <T>(items: readonly T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
};

/** Reads queues with their agents. Tries a single expanded query, then one request per queue. */
class QueueReader {
    mode: 'expand-select' | 'expand' | 'per-queue' = 'expand-select';
    private readonly d: Discovery;
    private readonly client: XapiClient;
    private readonly queue: string | undefined;

    constructor(client: XapiClient, d: Discovery, queue: string | undefined) {
        this.client = client;
        this.d = d;
        this.queue = queue;
    }

    async read(): Promise<{ queues: QueueRecord[]; raw: Record<string, unknown>[]; ms: number }> {
        const set = this.d.queueSet ?? 'Queues';
        const nav = this.d.agentsNav;
        const filter = this.queue === undefined ? undefined : `Number eq ${odataString(this.queue)}`;
        const toRecords = (raw: Record<string, unknown>[]): QueueRecord[] => raw.map((q) => toQueueRecord(q, nav, this.d.agentStatusFields));

        if (nav !== null && this.mode !== 'per-queue') {
            const expand = this.mode === 'expand-select' ? `${nav}($select=${['Number', ...this.d.agentStatusFields].join(',')})` : nav;
            try {
                const res = await this.client.getJson(`/xapi/v1/${set}${odataQuery({ $filter: filter, $expand: expand })}`);
                const raw = odataValues(res.body);
                return { queues: toRecords(raw), raw, ms: res.ms };
            } catch (err) {
                if (!(err instanceof XapiHttpError) || (err.status !== 400 && err.status !== 501)) throw err;
                this.mode = this.mode === 'expand-select' ? 'expand' : 'per-queue';
                return this.read();
            }
        }
        // Per-queue fallback: list, then GET <set>(<Id>)/<nav> for each queue.
        const list = await this.client.getJson(`/xapi/v1/${set}${odataQuery({ $filter: filter })}`);
        const raw = odataValues(list.body);
        let ms = list.ms;
        if (nav === null) return { queues: toRecords(raw), raw, ms };
        for (const q of raw) {
            const id = q['Id'];
            if (typeof id !== 'number' && typeof id !== 'string') continue;
            const agents = await this.client.getJson(`/xapi/v1/${set}(${id})/${nav}`);
            ms += agents.ms;
            q[nav] = odataValues(agents.body);
        }
        return { queues: toRecords(raw), raw, ms };
    }
}

/** Reads the queue status of the given extensions. Tries `$filter` chunks, then all users filtered locally. */
class UserReader {
    mode: 'filter' | 'all' = 'filter';
    private readonly d: Discovery;
    private readonly client: XapiClient;

    constructor(client: XapiClient, d: Discovery) {
        this.client = client;
        this.d = d;
    }

    async read(numbers: readonly string[]): Promise<{ users: Map<string, UserStatus>; ms: number }> {
        const set = this.d.userSet ?? 'Users';
        const select = ['Number', this.d.statusField, this.d.registeredField].filter((f): f is string => f !== null).join(',');
        const users = new Map<string, UserStatus>();
        const collect = (body: unknown, wanted: ReadonlySet<string>): void => {
            for (const raw of odataValues(body)) {
                const u = toUserStatus(raw, this.d.statusField, this.d.registeredField);
                if (u !== null && wanted.has(u.number)) users.set(u.number, u);
            }
        };
        const wanted = new Set(numbers);
        if (wanted.size === 0) return { users, ms: 0 };
        let ms = 0;
        if (this.mode === 'filter') {
            try {
                for (const part of chunk([...wanted], USER_FILTER_CHUNK)) {
                    const filter = part.map((n) => `Number eq ${odataString(n)}`).join(' or ');
                    const res = await this.client.getJson(`/xapi/v1/${set}${odataQuery({ $select: select, $filter: filter })}`);
                    ms += res.ms;
                    collect(res.body, wanted);
                }
                return { users, ms };
            } catch (err) {
                if (!(err instanceof XapiHttpError) || (err.status !== 400 && err.status !== 501)) throw err;
                this.mode = 'all';
                users.clear();
                ms = 0;
            }
        }
        const res = await this.client.getJson(`/xapi/v1/${set}${odataQuery({ $select: select })}`);
        collect(res.body, wanted);
        return { users, ms: res.ms };
    }
}

export async function runXapiCheck(opts: XapiCheckOptions): Promise<XapiCheckReport> {
    const { client, clock } = opts;
    const report: XapiCheckReport = {
        ts: new Date(clock.now()).toISOString(),
        credentials: opts.credentials,
        checks: [],
        token: null,
        version: null,
        discovery: null,
        queues: [],
        latency: null,
    };
    const add = (name: string, status: CheckStatus, detail: string, ms: number | null = null): void => {
        report.checks.push({ name, status, detail, ms });
    };
    const skipRest = (names: string[], why: string): XapiCheckReport => {
        for (const n of names) add(n, 'skip', why);
        return report;
    };
    const REST = ['version', 'metadata', 'queues', 'users', 'verdict', 'latency'];

    // 1. Token
    const t0 = clock.now();
    try {
        const token = await client.authenticate();
        report.token = { grantedScope: token.grantedScope, expiresInSec: token.expiresInSec, claims: token.claims };
        const hasXapi = token.grantedScope?.split(/\s+/).includes('xapi') ?? null;
        const ms = Math.round(clock.now() - t0);
        if (hasXapi === false) add('token', 'warn', `granted scope "${token.grantedScope ?? ''}" does not include xapi`, ms);
        else add('token', 'pass', `granted scope: ${token.grantedScope ?? 'not reported'}`, ms);
    } catch (err) {
        add('token', 'fail', explainFailure(err), Math.round(clock.now() - t0));
        return skipRest(REST, 'no token');
    }

    // 2. Version (diagnostic only)
    try {
        const res = await client.getJson<unknown>('/xapi/v1/SystemStatus');
        const body = res.body;
        const version = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['Version'] : undefined;
        report.version = typeof version === 'string' ? version : null;
        add('version', report.version === null ? 'warn' : 'pass', report.version ?? 'SystemStatus has no Version field', res.ms);
    } catch (err) {
        add('version', 'warn', explainFailure(err));
    }

    // 3. Schema discovery
    let d: Discovery;
    try {
        const res = await client.getText('/xapi/v1/$metadata');
        d = discover(parseCsdl(res.body));
        report.discovery = summarizeDiscovery(d);
        const missing = [
            d.queueSet === null ? 'queue entity set' : null,
            d.agentsNav === null ? 'queue -> agents navigation' : null,
            d.userSet === null ? 'user entity set' : null,
            d.statusField === null ? 'user queue status field' : null,
            d.loggedInValue === null ? 'logged-in enum member' : null,
            d.registeredField === null ? 'registered-device field' : null,
        ].filter((m): m is string => m !== null);
        if (d.queueSet === null || d.userSet === null) {
            add('metadata', 'fail', `missing: ${missing.join(', ')}`, res.ms);
            return skipRest(REST.slice(2), 'schema not understood');
        }
        add('metadata', missing.length === 0 ? 'pass' : 'warn', missing.length === 0 ? 'all fields found' : `missing: ${missing.join(', ')}`, res.ms);
    } catch (err) {
        add('metadata', 'fail', explainFailure(err));
        return skipRest(REST.slice(2), 'no $metadata');
    }

    // 4. Queues with agents
    const queueReader = new QueueReader(client, d, opts.queue);
    let queues: QueueRecord[];
    let rawQueues: Record<string, unknown>[];
    try {
        const res = await queueReader.read();
        queues = res.queues;
        rawQueues = res.raw;
        const agents = queues.reduce((n, q) => n + q.agentNumbers.length, 0);
        const status = queues.length === 0 ? 'warn' : 'pass';
        add('queues', status, `${queues.length} queue(s), ${agents} agent membership(s), mode=${queueReader.mode}`, res.ms);
    } catch (err) {
        add('queues', 'fail', explainFailure(err));
        return skipRest(REST.slice(3), 'queues not readable');
    }

    // 5. Users status
    const allAgents = [...new Set(queues.flatMap((q) => q.agentNumbers))];
    const userReader = new UserReader(client, d);
    let users: Map<string, UserStatus>;
    try {
        const res = await userReader.read(allAgents);
        users = res.users;
        const missing = allAgents.length - users.size;
        add('users', missing === 0 ? 'pass' : 'warn', `${users.size}/${allAgents.length} agent(s) read, mode=${userReader.mode}`, res.ms);
    } catch (err) {
        add('users', 'fail', explainFailure(err));
        users = new Map();
    }

    // 6. Verdicts
    const fallbackOf = (number: string): Record<string, unknown> => {
        const raw = rawQueues.find((q) => String(q['Number']) === number);
        if (raw === undefined) return {};
        return Object.fromEntries(d.queueFallbackFields.filter((f) => f in raw).map((f) => [f, maskPhones(raw[f])]));
    };
    report.queues = queues.map((q) => ({
        ...evaluateQueue(q, users, d.loggedInValue),
        agentStatus: q.agentStatus,
        fallback: fallbackOf(q.number),
    }));
    const unknown = report.queues.filter((q) => q.verdict === 'unknown').length;
    const counts = ['available', 'unavailable', 'unknown'].map((v) => `${report.queues.filter((q) => q.verdict === v).length} ${v}`).join(', ');
    add('verdict', unknown === 0 && report.queues.length > 0 ? 'pass' : 'warn', counts);

    // 7. Latency of the probe the transfer tool would run on a cache miss
    if (opts.repeat > 0) {
        const qMs: number[] = [];
        const uMs: number[] = [];
        const totalMs: number[] = [];
        try {
            for (let i = 0; i < opts.repeat; i++) {
                const started = clock.now();
                const q = await queueReader.read();
                const u = await userReader.read([...new Set(q.queues.flatMap((x) => x.agentNumbers))]);
                qMs.push(q.ms);
                uMs.push(u.ms);
                totalMs.push(clock.now() - started);
            }
            report.latency = { iterations: opts.repeat, queues: latencyStats(qMs), users: latencyStats(uMs), total: latencyStats(totalMs) };
            const total = report.latency.total;
            add('latency', 'pass', `queues+users p50 ${total.p50} ms, p95 ${total.p95} ms, max ${total.max} ms`);
        } catch (err) {
            add('latency', 'fail', explainFailure(err));
        }
    } else {
        add('latency', 'skip', '--repeat 0');
    }
    return report;
}
