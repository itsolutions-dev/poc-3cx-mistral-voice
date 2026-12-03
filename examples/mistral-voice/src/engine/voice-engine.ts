import type { AgentCallMeter } from '../bridge/agent-call-meter.ts';
import type { TcxAudioInterface } from '../bridge/tcx-audio-interface.ts';
import { errorCode, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { CallStage } from '../metrics/events.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';

export type EngineName = 'managed' | 'cascade';

/** What the bridge hands to an engine for one call. */
export interface EngineCall {
    callId: string;
    /** 3CX audio at the engine's rates (see `inputRatio` / `outputRatio`). Not started yet. */
    audio: TcxAudioInterface;
    meter: AgentCallMeter;
    recorder: MetricRecorder;
    clock: Clock;
    log: Logger;
    /** Aborted when the caller hangs up. */
    callerGone: AbortSignal;
}

/**
 * A conversation engine. The bridge owns the 3CX side (audio interface, meter,
 * `call_started` / `call_ended`, dropping the caller); the engine owns everything
 * between that audio and the models.
 *
 * `run` resolves with the end reason once the call is over and never rejects:
 * errors are recorded as `call_error` events and mapped to a reason. Before it
 * resolves, the engine has released every provider resource and stopped `audio`.
 */
export interface VoiceEngine {
    readonly name: EngineName;
    /** Provider input rate / 8 kHz. */
    readonly inputRatio: number;
    /** Provider output rate / 8 kHz. */
    readonly outputRatio: number;
    run(call: EngineCall): Promise<string>;
}

export function recordCallError(call: EngineCall, stage: CallStage, err: unknown, fatal: boolean): void {
    call.recorder.record({
        type: 'call_error',
        ts: call.clock.now(),
        side: 'agent',
        callId: call.callId,
        stage,
        code: errorCode(err, `${stage}_failed`),
        message: errorMessage(err),
        fatal,
    });
    if (fatal) call.log.error({ stage, err: errorMessage(err) }, 'call failed');
    else call.log.warn({ stage, err: errorMessage(err) }, 'call error');
}

/** Resolves when the caller hangs up. */
export function callerHangup(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

export function round2(v: number): number {
    return Math.round(v * 100) / 100;
}
