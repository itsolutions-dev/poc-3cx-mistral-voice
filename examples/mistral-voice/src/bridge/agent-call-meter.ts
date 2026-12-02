import { EnergyVad } from '../audio/vad.ts';
import type { VadOptions } from '../audio/vad.ts';
import type { InterruptionEvent, TurnLatencyEvent } from '../metrics/events.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';

export interface AgentCallMeterOptions {
    callId: string;
    vad: VadOptions;
    /** Output gap that counts as "agent went silent". */
    agentSilenceGapMs: number;
    /** Give up on an interruption trial after this long. */
    interruptionWindowMs: number;
    recorder: MetricRecorder;
}

interface PendingInterruption {
    bargeInAt: number;
    stateChangeAt: number | null;
}

/**
 * Agent-side measurement state for one call. Pure logic: callers feed it
 * timestamped inbound frames (caller audio, 8 kHz), output frames (agent
 * audio, any rate) and provider state changes.
 *
 * - Latency: end of caller speech (VAD) -> first non-silent agent frame handed to 3CX.
 *   "Audible" output frames are those the bridge delivers to 3CX: frames muted by the
 *   bridge do not count, so the measurement reflects what the caller can hear.
 * - Interruption: caller speech start while the agent is audible -> end of the
 *   last agent frame before a gap of `agentSilenceGapMs`.
 * - Pacing: largest gap between two consecutive output frames from the provider mixer.
 */
export class AgentCallMeter {
    private readonly opts: AgentCallMeterOptions;
    private readonly vad: EnergyVad;
    private pendingT0: number | null = null;
    private lastAudibleOutputAt: number | null = null;
    private lastOutputFrameAt: number | null = null;
    private pending: PendingInterruption | null = null;
    private maxGapMs = 0;

    constructor(opts: AgentCallMeterOptions) {
        this.opts = opts;
        this.vad = new EnergyVad(opts.vad);
    }

    /** True while the caller is speaking according to the local VAD. */
    get callerSpeaking(): boolean {
        return this.vad.isSpeaking;
    }

    /** True while an interruption trial is waiting for the agent to go silent. */
    get interruptionPending(): boolean {
        return this.pending !== null;
    }

    get outFrameGapMaxMs(): number {
        return Math.round(this.maxGapMs * 100) / 100;
    }

    /** Returns true when this frame starts a barge-in (caller speech while the agent is audible). */
    onInboundFrame(frame: Int16Array, frameEndAt: number): boolean {
        const transition = this.vad.push(frame, frameEndAt);
        let bargeIn = false;
        if (transition?.kind === 'speech_start') {
            // The caller talks again: any pending end-of-turn is no longer the last one.
            this.pendingT0 = null;
            if (this.pending === null && this.isAgentAudible(transition.at)) {
                this.pending = { bargeInAt: transition.at, stateChangeAt: null };
                bargeIn = true;
            }
        } else if (transition?.kind === 'speech_end') {
            this.pendingT0 = transition.at;
        }
        this.resolveInterruption(frameEndAt);
        return bargeIn;
    }

    onOutputFrame(at: number, audible: boolean): void {
        if (this.lastOutputFrameAt !== null) {
            const gap = at - this.lastOutputFrameAt;
            if (gap > this.maxGapMs) this.maxGapMs = gap;
        }
        this.lastOutputFrameAt = at;
        if (audible) {
            if (this.pendingT0 !== null && at >= this.pendingT0 && !this.vad.isSpeaking) {
                const event: TurnLatencyEvent = {
                    type: 'turn_latency',
                    ts: at,
                    side: 'agent',
                    callId: this.opts.callId,
                    t0: this.pendingT0,
                    t1: at,
                    latencyMs: round2(at - this.pendingT0),
                };
                this.opts.recorder.record(event);
                this.pendingT0 = null;
            }
            this.lastAudibleOutputAt = at;
        }
        this.resolveInterruption(at);
    }

    /**
     * Records a provider state change. Returns true when it should be treated
     * as an interruption (agent stopped speaking while the caller talks), in
     * which case the bridge clears the 3CX output buffer.
     */
    onAgentStateChanged(from: string, to: string, at: number): boolean {
        if (from !== 'speaking' || to === 'speaking') return false;
        const interrupted = this.vad.isSpeaking || this.pending !== null;
        if (this.pending !== null && this.pending.stateChangeAt === null) {
            this.pending.stateChangeAt = at;
        }
        return interrupted;
    }

    /** Closes any pending trial (call ended). */
    finish(at: number): void {
        if (this.pending !== null) this.emitInterruption(at, true);
    }

    private isAgentAudible(at: number): boolean {
        return this.lastAudibleOutputAt !== null && at - this.lastAudibleOutputAt < this.opts.agentSilenceGapMs;
    }

    private resolveInterruption(now: number): void {
        if (this.pending === null) return;
        const last = this.lastAudibleOutputAt;
        if (last !== null && now - last >= this.opts.agentSilenceGapMs) {
            this.emitInterruption(now, false);
            return;
        }
        if (now - this.pending.bargeInAt > this.opts.interruptionWindowMs) {
            this.emitInterruption(now, true);
        }
    }

    private emitInterruption(now: number, timedOut: boolean): void {
        const pending = this.pending;
        if (pending === null) return;
        this.pending = null;
        const last = this.lastAudibleOutputAt;
        const agentSilentAt = timedOut || last === null ? null : Math.max(last, pending.bargeInAt);
        const event: InterruptionEvent = {
            type: 'interruption',
            ts: now,
            side: 'agent',
            callId: this.opts.callId,
            bargeInAt: pending.bargeInAt,
            agentSilentAt,
            timeToSilenceMs: agentSilentAt === null ? null : round2(agentSilentAt - pending.bargeInAt),
            stateChangeAt: pending.stateChangeAt,
        };
        this.opts.recorder.record(event);
    }
}

function round2(v: number): number {
    return Math.round(v * 100) / 100;
}
