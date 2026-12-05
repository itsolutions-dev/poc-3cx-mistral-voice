import { TCX_FRAME_SAMPLES, FRAME_MS, int16ToBytes } from '../audio/pcm.ts';
import { createUpsampler } from '../audio/resampler.ts';
import type { SttConnector } from '../engine/cascade/ports.ts';
import { errorMessage } from '../errors.ts';
import type { TimedEvent } from './turn-metrics.ts';

/**
 * Sends 8 kHz audio to a realtime transcription connection as the agent does: upsampled
 * by the same filter (one upsampler per stream), in 20 ms frames, at real speed (frame i
 * leaves when its last sample would have arrived from 3CX). Events are timed on the same
 * timeline: ms since the start of the audio.
 */

export interface ReplayClock {
    now(): number;
    sleep(ms: number): Promise<void>;
}

export const realClock: ReplayClock = {
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
};

export interface ReplayResult {
    events: TimedEvent[];
    connectMs: number;
    /** Largest lateness of a frame against its schedule. */
    maxLateMs: number;
    audioSeconds: number | null;
    error: string | null;
}

const DONE_TIMEOUT_MS = 15_000;

export async function replayStream(connect: SttConnector, samples8k: Int16Array, ratio: number, clock: ReplayClock = realClock): Promise<ReplayResult> {
    const connectStart = clock.now();
    const stt = await connect();
    const connectMs = clock.now() - connectStart;
    const events: TimedEvent[] = [];
    const up = createUpsampler(ratio);
    let audioSeconds: number | null = null;
    let error: string | null = null;
    let t0 = clock.now();
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((r) => {
        resolveDone = r;
    });
    const reader = (async () => {
        try {
            for await (const e of stt.events()) {
                const at = clock.now() - t0;
                if (e.kind === 'done') {
                    audioSeconds = e.audioSeconds;
                    break;
                }
                if (e.kind === 'error') {
                    error ??= e.message.slice(0, 300);
                    continue;
                }
                if (e.kind === 'text') events.push({ at, kind: 'text', chars: e.text.length, words: /[\p{L}\p{N}]/u.test(e.text), text: e.text });
                else events.push({ at, kind: e.kind, chars: 0 });
            }
        } catch (err) {
            error ??= errorMessage(err).slice(0, 300);
        } finally {
            resolveDone();
        }
    })();
    let maxLateMs = 0;
    try {
        t0 = clock.now();
        const frames = Math.floor(samples8k.length / TCX_FRAME_SAMPLES);
        for (let i = 0; i < frames; i++) {
            const due = (i + 1) * FRAME_MS;
            const wait = due - (clock.now() - t0);
            if (wait > 0) await clock.sleep(wait);
            maxLateMs = Math.max(maxLateMs, clock.now() - t0 - due);
            await stt.sendAudio(int16ToBytes(up.process(samples8k.subarray(i * TCX_FRAME_SAMPLES, (i + 1) * TCX_FRAME_SAMPLES))));
            if (error !== null) break;
        }
        await stt.end();
        await Promise.race([done, clock.sleep(DONE_TIMEOUT_MS)]);
    } catch (err) {
        error ??= errorMessage(err).slice(0, 300);
    } finally {
        await stt.close().catch(() => undefined);
        await Promise.race([reader, clock.sleep(1000)]);
    }
    return { events, connectMs, maxLateMs, audioSeconds, error };
}

/** Events of each window, times relative to the window start (an event belongs to the window it arrives in). */
export function splitByWindow(events: readonly TimedEvent[], offsetsMs: readonly number[]): TimedEvent[][] {
    const out: TimedEvent[][] = offsetsMs.map(() => []);
    for (const e of events) {
        let k = 0;
        while (k + 1 < offsetsMs.length && e.at >= (offsetsMs[k + 1] ?? Infinity)) k++;
        out[k]?.push({ ...e, at: e.at - (offsetsMs[k] ?? 0) });
    }
    return out;
}
