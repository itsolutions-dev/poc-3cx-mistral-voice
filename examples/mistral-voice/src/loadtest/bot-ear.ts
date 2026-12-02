import { EnergyVad } from '../audio/vad.ts';
import type { VadOptions } from '../audio/vad.ts';

export interface EarState {
    /** Agent speaking according to the VAD. */
    speaking: boolean;
    /** Start time of the most recent agent speech segment. */
    lastSpeechStartAt: number | null;
    /** End time of the most recent voiced frame. */
    lastVoicedAt: number | null;
    /** Time of the most recent frame (the bot's notion of "now"). */
    now: number;
}

type Predicate = (state: EarState) => boolean;

interface Waiter {
    predicate: Predicate;
    resolve: (state: EarState) => void;
}

export class WaitTimeoutError extends Error {
    constructor(what: string) {
        super(`timeout waiting for ${what}`);
        this.name = 'WaitTimeoutError';
    }
}

/**
 * The bot's ear: listens to the agent audio coming from the PBX, tracks
 * speech with a VAD and lets the scenario await conditions on it.
 * Conditions are evaluated on every received frame (every 20 ms).
 */
export class BotEar {
    private readonly vad: EnergyVad;
    private readonly waiters = new Set<Waiter>();
    private state: EarState = { speaking: false, lastSpeechStartAt: null, lastVoicedAt: null, now: 0 };

    constructor(vad: VadOptions) {
        this.vad = new EnergyVad(vad);
    }

    get snapshot(): Readonly<EarState> {
        return this.state;
    }

    onFrame(frame: Int16Array, frameEndAt: number): void {
        const transition = this.vad.push(frame, frameEndAt);
        this.state = {
            speaking: this.vad.isSpeaking,
            lastSpeechStartAt: transition?.kind === 'speech_start' ? transition.at : this.state.lastSpeechStartAt,
            lastVoicedAt: this.vad.lastVoicedAt,
            now: frameEndAt,
        };
        for (const waiter of [...this.waiters]) {
            if (waiter.predicate(this.state)) {
                this.waiters.delete(waiter);
                waiter.resolve(this.state);
            }
        }
    }

    /**
     * Resolves with the first state that satisfies the predicate (checked
     * immediately and then on every frame). Rejects with WaitTimeoutError or
     * with the abort reason.
     */
    waitFor(what: string, predicate: Predicate, timeoutMs: number, signal: AbortSignal): Promise<EarState> {
        if (predicate(this.state)) return Promise.resolve(this.state);
        return new Promise<EarState>((resolve, reject) => {
            const cleanup = (): void => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                this.waiters.delete(waiter);
            };
            const waiter: Waiter = {
                predicate,
                resolve: (s) => {
                    cleanup();
                    resolve(s);
                },
            };
            const onAbort = (): void => {
                cleanup();
                reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new WaitTimeoutError(what));
            }, timeoutMs);
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            this.waiters.add(waiter);
        });
    }

    /** Agent speech that started at or after `after`. */
    waitForSpeechStart(after: number, timeoutMs: number, signal: AbortSignal): Promise<EarState> {
        return this.waitFor('agent speech', (s) => s.lastSpeechStartAt !== null && s.lastSpeechStartAt >= after, timeoutMs, signal);
    }

    /** The agent has been silent for at least `silenceMs` (or never spoke). */
    waitForSilence(silenceMs: number, timeoutMs: number, signal: AbortSignal): Promise<EarState> {
        return this.waitFor(
            'agent silence',
            (s) => !s.speaking && (s.lastVoicedAt === null || s.now - s.lastVoicedAt >= silenceMs),
            timeoutMs,
            signal,
        );
    }
}
