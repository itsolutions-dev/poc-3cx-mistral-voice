/**
 * Typed errors for the prototype. Every error carries a stable `code` so that
 * metrics and logs can be aggregated without parsing messages.
 */
export type PocErrorCode =
    | 'config_invalid'
    | 'config_missing_secret'
    | 'wav_invalid'
    | 'session_init_failed'
    | 'session_connect_failed'
    | 'session_error'
    | 'pbx_error'
    | 'audio_error'
    | 'scenario_timeout'
    | 'call_setup_failed'
    | 'capacity_exceeded'
    | 'xapi_error';

export class PocError extends Error {
    readonly code: PocErrorCode;

    constructor(code: PocErrorCode, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'PocError';
        this.code = code;
    }
}

/** Normalises an unknown thrown value into a short message, never throws. */
export function errorMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === 'string') return err;
    try {
        return JSON.stringify(err);
    } catch {
        return String(err);
    }
}

/** Extracts a stable error code from known error shapes, or a fallback. */
export function errorCode(err: unknown, fallback: string): string {
    if (err instanceof PocError) return err.code;
    if (err instanceof Error && err.name && err.name !== 'Error') return err.name;
    return fallback;
}
