import { performance } from 'node:perf_hooks';

/** Clock abstraction so that measurement logic can be tested deterministically. */
export interface Clock {
    /** Epoch milliseconds with sub-millisecond resolution, monotonic within the process. */
    now(): number;
}

/**
 * Monotonic epoch clock: `performance.timeOrigin + performance.now()`.
 * Unlike Date.now() it never jumps backwards on NTP adjustments, while still
 * being comparable (to NTP accuracy) with the other processes' timestamps.
 */
export const systemClock: Clock = {
    now: () => performance.timeOrigin + performance.now(),
};
