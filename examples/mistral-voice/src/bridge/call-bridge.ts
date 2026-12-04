import type { PocConfig } from '../config.ts';
import { errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import { FRAME_MS } from '../audio/pcm.ts';
import { recordCallError, round2 } from '../engine/voice-engine.ts';
import type { EngineCall, VoiceEngine } from '../engine/voice-engine.ts';
import { AgentCallMeter } from './agent-call-meter.ts';
import { TcxAudioInterface } from './tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from './tcx-audio-interface.ts';
import type { TxStreamProbe, TxWriterLike } from './tx-stream-probe.ts';

/** The parts of a 3CX participant the bridge needs (keeps the SDK out of tests). */
export interface BridgeParticipant {
    readonly id: number;
    getAudioStream(): Promise<PcmSource>;
    getAudioWriter(): PcmSink;
    drop(): Promise<void>;
}

export interface AgentCallDeps {
    participant: BridgeParticipant;
    callId: string;
    engine: VoiceEngine;
    bridge: PocConfig['bridge'];
    vad: PocConfig['vad'];
    recorder: MetricRecorder;
    clock: Clock;
    log: Logger;
    /** Aborted when the caller hangs up (participantDisconnected). */
    callerGone: AbortSignal;
    /** Diagnostic of the agent → caller writer (agent_tx_stream); optional. */
    txProbe?: TxStreamProbe;
}

/**
 * Runs one call end to end: set up the 3CX audio and the meter, let the engine
 * run the conversation, then always record the call end and drop the caller if
 * the agent side ended first.
 */
export async function runAgentCall(deps: AgentCallDeps): Promise<void> {
    const { participant, callId, recorder, clock, log, engine } = deps;
    const startedAt = clock.now();
    recorder.record({ type: 'call_started', ts: startedAt, side: 'agent', callId });

    const meter = new AgentCallMeter({
        callId,
        vad: { ...deps.vad, frameMs: FRAME_MS },
        agentSilenceGapMs: deps.bridge.agentSilenceGapMs,
        interruptionWindowMs: deps.bridge.interruptionWindowMs,
        recorder,
    });
    const sink = participant.getAudioWriter();
    const stopTxProbe = deps.txProbe?.watch(participant.id, callId, sink as PcmSink & TxWriterLike);
    const audio = new TcxAudioInterface({
        openInput: () => participant.getAudioStream(),
        sink,
        meter,
        clock,
        dropSilentFrames: deps.bridge.dropSilentFrames,
        outputSilenceDbfs: deps.bridge.outputSilenceDbfs,
        silenceHangoverMs: deps.bridge.agentSilenceGapMs,
        maxOutputBufferMs: deps.bridge.maxOutputBufferMs,
        postInterruptMuteMs: deps.bridge.postInterruptMuteMs,
        localBargeInMuteMs: deps.bridge.localBargeInMuteMs,
        maxInputBacklogMs: deps.bridge.maxInputBacklogMs,
        localBargeInVad: deps.bridge.localBargeInDbfs === undefined ? undefined : { ...deps.vad, thresholdDbfs: deps.bridge.localBargeInDbfs, frameMs: FRAME_MS },
        inputRatio: engine.inputRatio,
        outputRatio: engine.outputRatio,
    });
    const call: EngineCall = {
        callId,
        audio,
        meter,
        recorder,
        clock,
        log,
        callerGone: deps.callerGone,
    };

    let endReason = 'unknown';
    try {
        endReason = await engine.run(call);
    } catch (err) {
        // Engines must not reject; this is a safety net.
        recordCallError(call, 'session', err, true);
        endReason = 'error';
        await audio.stop();
    } finally {
        meter.finish(clock.now());
        stopTxProbe?.();
        // Never leave the caller in silence when the agent side died first.
        if (!deps.callerGone.aborted) {
            await participant.drop().catch((err: unknown) => log.warn({ err: errorMessage(err) }, 'drop failed'));
        }
        const stats = audio.audioStats;
        recorder.record({
            type: 'call_ended',
            ts: clock.now(),
            side: 'agent',
            callId,
            reason: endReason,
            durationMs: round2(clock.now() - startedAt),
            framesOut: stats.framesOut,
            framesDroppedSilent: stats.framesDroppedSilent,
            framesDroppedGate: stats.framesDroppedGate,
            outputOverflows: stats.outputOverflows,
            inputFramesDropped: stats.inputFramesDropped,
            localBargeIns: stats.localBargeIns,
            outFrameGapMaxMs: meter.outFrameGapMaxMs,
            outLevelHistDbfs: audio.outputLevels,
            inLevelHistDbfs: audio.inputLevels,
        });
        log.info({ reason: endReason, engine: engine.name }, 'call ended');
    }
}
