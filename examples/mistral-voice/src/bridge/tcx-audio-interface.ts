import type { AudioInterface } from '@mistralai/mistralai/extra/voice-agents/index.js';
import { PcmFramer } from '../audio/framer.ts';
import { FRAME_MS, TCX_FRAME_SAMPLES, bytesToInt16, int16ToBuffer, int16ToBytes, rmsDbfs } from '../audio/pcm.ts';
import { createDownsampler, createUpsampler } from '../audio/resampler.ts';
import { EnergyVad } from '../audio/vad.ts';
import type { VadOptions } from '../audio/vad.ts';
import type { Resampler } from '../audio/resampler.ts';
import type { Clock } from '../metrics/clock.ts';
import { LevelHistogram } from '../metrics/level-histogram.ts';
import type { AgentCallMeter } from './agent-call-meter.ts';

/** Subset of the 3CX SDK AudioWriter used by the bridge (eases testing). */
export interface PcmSink {
    write(chunk: Buffer): void;
    clear(): void;
    readonly bufferedBytes: number;
}

/** Subset of a Node Readable used by the bridge. */
export interface PcmSource extends AsyncIterable<Uint8Array | string> {
    destroy(error?: Error): unknown;
}

export interface TcxAudioInterfaceOptions {
    openInput: () => Promise<PcmSource>;
    sink: PcmSink;
    meter: AgentCallMeter;
    clock: Clock;
    /** Drop silent agent frames once the agent has been silent for `silenceHangoverMs`. */
    dropSilentFrames: boolean;
    /** Agent frames below this RMS level are silence (the mixer sends low-level noise, not zeros). */
    outputSilenceDbfs: number;
    /** Silent frames this soon after an audible one are pauses inside an utterance and are kept. */
    silenceHangoverMs: number;
    maxOutputBufferMs: number;
    postInterruptMuteMs: number;
    /**
     * >0: when the local VAD hears the caller over the agent, clear the 3CX buffer at once and mute
     * the agent for up to this long, without waiting for the provider (~1.3 s). The mute ends earlier
     * when the provider starts a new answer (`unmute()`). 0 disables it.
     */
    localBargeInMuteMs: number;
    /**
     * Own VAD for the local barge-in (bridge.localBargeInDbfs): a caller voice must reach this level to
     * stop the agent, so a distant voice does not. Absent: the measurement VAD decides, as in phase 0.
     * The measurement itself (meter) always uses the measurement VAD.
     */
    localBargeInVad?: VadOptions | undefined;
    /** Caller audio kept while the provider is not consuming (e.g. before the agent joins). */
    maxInputBacklogMs: number;
    /** Provider input rate / 8 kHz (6 = 48 kHz, the Mistral voice session; 2 = 16 kHz; 1 = no resampling). Default 6. */
    inputRatio?: number;
    /** Provider output rate / 8 kHz (6 = 48 kHz; 3 = 24 kHz, Voxtral TTS). Default 6. */
    outputRatio?: number;
}

export interface AudioStats {
    framesOut: number;
    framesDroppedSilent: number;
    framesDroppedGate: number;
    outputOverflows: number;
    inputFramesDropped: number;
    /** Barge-ins handled locally (only with `localBargeInMuteMs` > 0). */
    localBargeIns: number;
}

/** 8 kHz, 16-bit mono = 16 bytes per millisecond. */
const TCX_BYTES_PER_MS = 16;

/**
 * Mistral `AudioInterface` backed by a 3CX participant.
 *
 * Input:  3CX stream (8 kHz, arbitrary chunks) is read continuously from
 *         `start()` into a bounded queue of 20 ms frames; `inputAudio()`
 *         drains it, upsampling to the provider rate (x6 = 48 kHz by default). The SDK only starts pulling once
 *         the agent has joined: without the bound, the audio received before
 *         would become a permanent delay for the whole call.
 * Output: Mistral mixer (48 kHz, one 20 ms frame every 20 ms, low-level noise
 *         rather than zeros when the agent is silent) -> frames below
 *         `outputSilenceDbfs` count as silence and are dropped after the hangover
 *         -> /6 (or /outputRatio) -> 3CX AudioWriter (which paces and fills silence itself).
 *
 * The cascade engine uses the same class with other ratios and feeds `outputAudio()`
 * from its own 20 ms pacer, so both engines are measured by the same code.
 */
export class TcxAudioInterface implements AudioInterface {
    private readonly opts: TcxAudioInterfaceOptions;
    private readonly framer = new PcmFramer(TCX_FRAME_SAMPLES);
    private readonly up: Resampler;
    private readonly down: Resampler;
    private readonly maxQueuedFrames: number;
    private readonly queue: Int16Array[] = [];
    private wake: (() => void) | null = null;
    private input: PcmSource | null = null;
    private inputEnded = false;
    private inputError: unknown = null;
    private stopped = false;
    private downIdle = true;
    private muteUntil = 0;
    private lastAudibleAt: number | null = null;
    /** Last audible frame actually delivered to 3CX (not muted): what the caller hears. */
    private lastHeardAt: number | null = null;
    private readonly localVad: EnergyVad | null;
    private localBargeInHandler: ((at: number) => void) | null = null;
    private readonly levels = new LevelHistogram();
    private readonly inLevels = new LevelHistogram();
    private readonly stats: AudioStats = { framesOut: 0, framesDroppedSilent: 0, framesDroppedGate: 0, outputOverflows: 0, inputFramesDropped: 0, localBargeIns: 0 };

    constructor(opts: TcxAudioInterfaceOptions) {
        this.opts = opts;
        this.up = createUpsampler(opts.inputRatio ?? 6);
        this.down = createDownsampler(opts.outputRatio ?? 6);
        this.maxQueuedFrames = Math.max(1, Math.ceil(opts.maxInputBacklogMs / FRAME_MS));
        this.localVad = opts.localBargeInVad === undefined ? null : new EnergyVad(opts.localBargeInVad);
    }

    get audioStats(): Readonly<AudioStats> {
        return this.stats;
    }

    /** Distribution of agent frame levels (dBFS, 5 dB bins), to check `outputSilenceDbfs`. */
    get outputLevels(): Record<string, number> {
        return this.levels.toJSON();
    }

    /** Distribution of caller frame levels (dBFS, 5 dB bins), to choose `bridge.localBargeInDbfs`. */
    get inputLevels(): Record<string, number> {
        return this.inLevels.toJSON();
    }

    /**
     * An engine that can pause its own speech (cascade) handles the local barge-in itself:
     * the bridge then only clears the 3CX buffer and calls `handler`, without muting.
     */
    setLocalBargeInHandler(handler: (at: number) => void): void {
        this.localBargeInHandler = handler;
    }

    async start(): Promise<void> {
        this.input = await this.opts.openInput();
        // readLoop never rejects: errors are stored and rethrown by inputAudio().
        void this.readLoop(this.input);
    }

    async *inputAudio(): AsyncGenerator<Uint8Array> {
        while (!this.stopped) {
            const frame = this.queue.shift();
            if (frame !== undefined) {
                yield int16ToBytes(this.up.process(frame));
                continue;
            }
            if (this.inputEnded) {
                if (this.inputError !== null && !this.stopped) throw this.inputError;
                return;
            }
            await new Promise<void>((resolve) => {
                this.wake = resolve;
            });
        }
    }

    outputAudio(audio: Uint8Array): Promise<void> {
        const now = this.opts.clock.now();
        const samples = bytesToInt16(audio);
        const level = rmsDbfs(samples);
        this.levels.add(level);
        const audible = level >= this.opts.outputSilenceDbfs;
        const muted = now < this.muteUntil;
        // The meter sees what reaches 3CX: a muted frame is silence for the caller.
        this.opts.meter.onOutputFrame(now, audible && !muted);
        if (audible) this.lastAudibleAt = now;
        if (audible && !muted) this.lastHeardAt = now;

        const inPause = this.lastAudibleAt !== null && now - this.lastAudibleAt < this.opts.silenceHangoverMs;
        if (!audible && !inPause && this.opts.dropSilentFrames) {
            this.stats.framesDroppedSilent++;
            this.resetDownsampler();
            return Promise.resolve();
        }
        if (muted) {
            this.stats.framesDroppedGate++;
            this.resetDownsampler();
            return Promise.resolve();
        }
        this.downIdle = false;
        const out = this.down.process(samples);
        const capBytes = this.opts.maxOutputBufferMs * TCX_BYTES_PER_MS;
        if (this.opts.sink.bufferedBytes > capBytes) {
            this.opts.sink.clear();
            this.stats.outputOverflows++;
        }
        this.opts.sink.write(int16ToBuffer(out));
        this.stats.framesOut++;
        return Promise.resolve();
    }

    /** Barge-in: drop what is queued for the caller and optionally mute for a while. */
    interrupt(at: number): void {
        this.opts.sink.clear();
        if (this.opts.postInterruptMuteMs > 0) this.muteUntil = Math.max(this.muteUntil, at + this.opts.postInterruptMuteMs);
    }

    /** Drops what is queued in 3CX, without muting (the cascade engine pauses its own speech). */
    clearOutput(): void {
        this.opts.sink.clear();
    }

    /** The agent started a new utterance: lift any post-interruption mute. */
    unmute(): void {
        this.muteUntil = 0;
    }

    /**
     * Ends `inputAudio()` immediately. The read loop is not awaited: it ends
     * when the destroyed stream rejects, and must not be able to block close().
     */
    stop(): Promise<void> {
        this.stopped = true;
        this.input?.destroy();
        this.input = null;
        this.notify();
        return Promise.resolve();
    }

    private async readLoop(input: PcmSource): Promise<void> {
        try {
            for await (const chunk of input) {
                if (this.stopped) break;
                const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
                for (const frame of this.framer.push(bytes)) {
                    // Timestamped on arrival, independently of when the provider consumes it.
                    const now = this.opts.clock.now();
                    const measuredBargeIn = this.opts.meter.onInboundFrame(frame, now);
                    this.inLevels.add(rmsDbfs(frame));
                    const bargeIn = this.localVad === null ? measuredBargeIn : this.ownBargeIn(frame, now);
                    if (bargeIn && this.opts.localBargeInMuteMs > 0) this.localBargeIn(now);
                    this.queue.push(frame);
                    if (this.queue.length > this.maxQueuedFrames) {
                        this.queue.shift();
                        this.stats.inputFramesDropped++;
                    }
                }
                this.notify();
            }
        } catch (err) {
            // Destroying the stream in stop() rejects the iterator: that is a normal end.
            if (!this.stopped) this.inputError = err;
        } finally {
            this.inputEnded = true;
            this.notify();
        }
    }

    /** Caller speech at or above `localBargeInVad.thresholdDbfs` while the caller can hear the agent. */
    private ownBargeIn(frame: Int16Array, now: number): boolean {
        const transition = this.localVad?.push(frame, now);
        if (transition?.kind !== 'speech_start') return false;
        return this.lastHeardAt !== null && transition.at - this.lastHeardAt < this.opts.silenceHangoverMs;
    }

    /** Barge-in heard by the bridge: clear 3CX, then let the engine pause or mute for a while. */
    private localBargeIn(at: number): void {
        this.stats.localBargeIns++;
        this.opts.sink.clear();
        if (this.localBargeInHandler !== null) this.localBargeInHandler(at);
        else this.muteUntil = Math.max(this.muteUntil, at + this.opts.localBargeInMuteMs);
    }

    /** Avoid filtering the next utterance with stale history. */
    private resetDownsampler(): void {
        if (this.downIdle) return;
        this.down.reset();
        this.downIdle = true;
    }

    private notify(): void {
        const wake = this.wake;
        this.wake = null;
        wake?.();
    }
}
