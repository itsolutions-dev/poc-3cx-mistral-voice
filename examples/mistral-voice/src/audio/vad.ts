import { rmsDbfs } from './pcm.ts';

/**
 * Energy VAD used only to place measurement markers (end of caller speech,
 * barge-in, end of agent speech). It never drives the conversation: turn
 * detection is done by the voice agent provider.
 *
 * Timestamps passed to `push` are the *end* time of the frame in ms.
 */
export interface VadOptions {
    thresholdDbfs: number;
    /** Voiced run needed to declare speech start (rejects clicks). */
    minSpeechMs: number;
    /** Unvoiced run needed to declare speech end. */
    hangoverMs: number;
    frameMs: number;
}

export type VadTransition =
    | { kind: 'speech_start'; at: number }
    | { kind: 'speech_end'; at: number };

export class EnergyVad {
    private readonly opts: VadOptions;
    private speaking = false;
    private voicedRunStart: number | null = null;
    private voicedRunMs = 0;
    private lastVoicedEnd: number | null = null;

    constructor(opts: VadOptions) {
        this.opts = opts;
    }

    get isSpeaking(): boolean {
        return this.speaking;
    }

    /** End time of the most recent voiced frame, or null if none yet. */
    get lastVoicedAt(): number | null {
        return this.lastVoicedEnd;
    }

    push(frame: Int16Array, frameEndAt: number): VadTransition | null {
        const voiced = rmsDbfs(frame) >= this.opts.thresholdDbfs;
        return this.pushDecision(voiced, frameEndAt);
    }

    /** Same state machine, fed with a pre-computed decision (used by tests and by the bench). */
    pushDecision(voiced: boolean, frameEndAt: number): VadTransition | null {
        const frameStart = frameEndAt - this.opts.frameMs;
        if (voiced) {
            this.lastVoicedEnd = frameEndAt;
            if (this.speaking) return null;
            if (this.voicedRunStart === null) {
                this.voicedRunStart = frameStart;
                this.voicedRunMs = 0;
            }
            this.voicedRunMs += this.opts.frameMs;
            if (this.voicedRunMs >= this.opts.minSpeechMs) {
                this.speaking = true;
                const at = this.voicedRunStart;
                this.voicedRunStart = null;
                return { kind: 'speech_start', at };
            }
            return null;
        }
        this.voicedRunStart = null;
        this.voicedRunMs = 0;
        if (this.speaking && this.lastVoicedEnd !== null && frameEndAt - this.lastVoicedEnd >= this.opts.hangoverMs) {
            this.speaking = false;
            return { kind: 'speech_end', at: this.lastVoicedEnd };
        }
        return null;
    }

    reset(): void {
        this.speaking = false;
        this.voicedRunStart = null;
        this.voicedRunMs = 0;
        this.lastVoicedEnd = null;
    }
}
