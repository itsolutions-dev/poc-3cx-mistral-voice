import { FRAME_MS, int16ToBytes } from '../../audio/pcm.ts';

export interface SpeechOutputOptions {
    /** Samples per 20 ms frame at the provider output rate (480 at 24 kHz). */
    frameSamples: number;
    /** Receives one 20 ms frame (16-bit PCM bytes) every 20 ms, silence when nothing is queued. */
    emit: (frame: Uint8Array) => void;
    now: () => number;
    /** Timer resolution; frames are emitted on the 20 ms schedule, catching up after a late tick. */
    tickMs?: number;
}

/** Ticks this late or more are not caught up: the schedule restarts from now. */
const MAX_LATE_MS = 100;

/**
 * Paces synthesized speech in real time, one 20 ms frame every 20 ms, like the
 * Mistral session mixer does in phase 0. Speech synthesis returns audio faster
 * than real time; writing it to 3CX in bursts would overflow the output buffer
 * cap and make the meter see the agent as silent while 3CX is still playing.
 * Pacing also keeps a barge-in cheap: `clear()` drops what has not been played.
 */
export class SpeechOutput {
    private readonly opts: SpeechOutputOptions;
    private readonly silence: Uint8Array;
    private readonly queue: Int16Array[] = [];
    private partial: Int16Array;
    private partialLen = 0;
    private timer: ReturnType<typeof setInterval> | null = null;
    private nextAt = 0;
    private isPaused = false;

    constructor(opts: SpeechOutputOptions) {
        if (!Number.isInteger(opts.frameSamples) || opts.frameSamples <= 0) throw new RangeError('frameSamples must be a positive integer');
        this.opts = opts;
        this.silence = new Uint8Array(opts.frameSamples * 2);
        this.partial = new Int16Array(opts.frameSamples);
    }

    /** Audio queued and not yet emitted, in ms. */
    get queuedMs(): number {
        return (this.queue.length + (this.partialLen > 0 ? 1 : 0)) * FRAME_MS;
    }

    /** True while paused: silence is emitted and the queue is kept. */
    get paused(): boolean {
        return this.isPaused;
    }

    /** Possible barge-in: stop playing at once, keep what is queued (see `resume`). */
    pause(): void {
        this.isPaused = true;
    }

    /** The barge-in was not confirmed: play the kept audio from where it stopped. */
    resume(): void {
        this.isPaused = false;
    }

    start(): void {
        if (this.timer !== null) return;
        this.nextAt = this.opts.now();
        this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 5);
    }

    stop(): void {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        this.clear();
    }

    enqueue(samples: Int16Array): void {
        const n = this.opts.frameSamples;
        let i = 0;
        while (i < samples.length) {
            const take = Math.min(n - this.partialLen, samples.length - i);
            this.partial.set(samples.subarray(i, i + take), this.partialLen);
            this.partialLen += take;
            i += take;
            if (this.partialLen === n) {
                this.queue.push(this.partial);
                this.partial = new Int16Array(n);
                this.partialLen = 0;
            }
        }
    }

    /** End of an utterance: the last partial frame is padded with silence and queued. */
    endUtterance(): void {
        if (this.partialLen === 0) return;
        this.queue.push(this.partial);
        this.partial = new Int16Array(this.opts.frameSamples);
        this.partialLen = 0;
    }

    /** Barge-in or cancelled reply: drop everything not yet emitted. */
    clear(): void {
        this.queue.length = 0;
        this.partial = new Int16Array(this.opts.frameSamples);
        this.partialLen = 0;
    }

    /** Emits the frames that are due. Public for tests. */
    tick(): void {
        const now = this.opts.now();
        if (now - this.nextAt >= MAX_LATE_MS) this.nextAt = now;
        while (this.nextAt <= now) {
            const frame = this.isPaused ? undefined : this.queue.shift();
            this.opts.emit(frame === undefined ? this.silence : int16ToBytes(frame));
            this.nextAt += FRAME_MS;
        }
    }
}
