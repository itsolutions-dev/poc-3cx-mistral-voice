import { PocError } from '../errors.ts';

/** Fixed margin after the planned length of a run before the safety deadline aborts it. */
export const RUN_MARGIN_MS = 120_000;
/** After an abort, how long the calls get to drop and record their end before the bot stops waiting. */
export const ABORT_GRACE_MS = 15_000;

export interface Deadline {
    /** True once the deadline has aborted the run. */
    readonly fired: boolean;
    cancel(): void;
}

/**
 * Safety net of a load-test run: aborts `controller` with a `run_timeout`
 * PocError once `ms` have passed. Every wait of the scenario honours the
 * signal, so the calls then drop and record `call_ended`.
 */
export function armDeadline(ms: number, controller: AbortController): Deadline {
    let fired = false;
    const timer = setTimeout(() => {
        fired = true;
        controller.abort(new PocError('run_timeout', `run still going after ${Math.round(ms / 1000)} s (duration + ${RUN_MARGIN_MS / 1000} s margin)`));
    }, ms);
    timer.unref();
    return {
        get fired() {
            return fired;
        },
        cancel: () => clearTimeout(timer),
    };
}

/**
 * Waits for every call. Once `signal` is aborted (deadline or Ctrl-C) waits at
 * most `graceMs` more, so a call stuck in a PBX request cannot keep the run
 * open. Returns how many calls had not settled when it stopped waiting.
 */
export async function settleCalls(calls: readonly Promise<unknown>[], signal: AbortSignal, graceMs: number): Promise<number> {
    let settled = 0;
    const all = Promise.all(calls.map((c) => c.then(() => undefined, () => undefined).finally(() => settled++))).then(() => true);
    const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    const afterGrace = aborted.then(() => new Promise<false>((resolve) => setTimeout(() => resolve(false), graceMs).unref()));
    const done = await Promise.race([all, afterGrace]);
    return done ? 0 : calls.length - settled;
}

/** The PocError code of an abort reason (run_timeout), or 'aborted' for a plain abort (Ctrl-C). */
export function abortReason(signal: AbortSignal): string {
    const reason: unknown = signal.reason;
    return reason instanceof PocError ? reason.code : 'aborted';
}
