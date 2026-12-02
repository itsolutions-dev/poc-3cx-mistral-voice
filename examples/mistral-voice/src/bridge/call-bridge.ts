import type { Mistral } from '@mistralai/mistralai';
import type { VoiceAgentSession } from '@mistralai/mistralai/extra/voice-agents/index.js';
import type { PocConfig } from '../config.ts';
import { errorCode, errorMessage } from '../errors.ts';
import { maskText } from '../log.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import { FRAME_MS } from '../audio/pcm.ts';
import { AgentCallMeter } from './agent-call-meter.ts';
import { buildInitRequest, serverHost } from './mistral-session.ts';
import type { SessionSettings } from './mistral-session.ts';
import { TcxAudioInterface } from './tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from './tcx-audio-interface.ts';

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
    mistral: Mistral;
    settings: SessionSettings;
    bridge: PocConfig['bridge'];
    vad: PocConfig['vad'];
    recorder: MetricRecorder;
    clock: Clock;
    log: Logger;
    /** Aborted when the caller hangs up (participantDisconnected). */
    callerGone: AbortSignal;
}

/**
 * Runs one call end to end: create the Mistral session, connect, bridge audio
 * until either side ends, then always close the session.
 */
export async function runAgentCall(deps: AgentCallDeps): Promise<void> {
    const { participant, callId, recorder, clock, log } = deps;
    const startedAt = clock.now();
    recorder.record({ type: 'call_started', ts: startedAt, side: 'agent', callId });

    const meter = new AgentCallMeter({
        callId,
        vad: { ...deps.vad, frameMs: FRAME_MS },
        agentSilenceGapMs: deps.bridge.agentSilenceGapMs,
        interruptionWindowMs: deps.bridge.interruptionWindowMs,
        recorder,
    });
    const audio = new TcxAudioInterface({
        openInput: () => participant.getAudioStream(),
        sink: participant.getAudioWriter(),
        meter,
        clock,
        dropSilentFrames: deps.bridge.dropSilentFrames,
        outputSilenceDbfs: deps.bridge.outputSilenceDbfs,
        silenceHangoverMs: deps.bridge.agentSilenceGapMs,
        maxOutputBufferMs: deps.bridge.maxOutputBufferMs,
        postInterruptMuteMs: deps.bridge.postInterruptMuteMs,
        localBargeInMuteMs: deps.bridge.localBargeInMuteMs,
        maxInputBacklogMs: deps.bridge.maxInputBacklogMs,
    });

    let endReason = 'unknown';
    let session: VoiceAgentSession | null = null;
    try {
        if (deps.callerGone.aborted) {
            endReason = 'caller_hangup_before_start';
            return;
        }
        const initStart = clock.now();
        try {
            session = await deps.mistral.audio.sessions.init(buildInitRequest(deps.settings, audio));
        } catch (err) {
            recordError(deps, 'init', err, true);
            endReason = 'init_failed';
            return;
        }
        const initMs = clock.now() - initStart;
        wireSessionEvents(session, deps, meter, audio);

        const connectStart = clock.now();
        try {
            await session.connect();
        } catch (err) {
            recordError(deps, 'connect', err, true);
            endReason = 'connect_failed';
            return;
        }
        recorder.record({
            type: 'session_ready',
            ts: clock.now(),
            callId,
            initMs: round2(initMs),
            connectMs: round2(clock.now() - connectStart),
            serverHost: serverHost(session.session.serverUrl),
        });
        log.info({ sessionId: session.id }, 'voice session connected');

        endReason = await waitForEnd(session, deps.callerGone);
    } catch (err) {
        recordError(deps, 'session', err, true);
        endReason = 'error';
    } finally {
        meter.finish(clock.now());
        if (session !== null) {
            try {
                await session.close();
            } catch (err) {
                log.warn({ err: errorMessage(err) }, 'session close failed');
            }
        } else {
            await audio.stop();
        }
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
        });
        log.info({ reason: endReason }, 'call ended');
    }
}

function wireSessionEvents(session: VoiceAgentSession, deps: AgentCallDeps, meter: AgentCallMeter, audio: TcxAudioInterface): void {
    const { log, clock } = deps;
    session.on('agent_state_changed', (e) => {
        const at = clock.now();
        if (e.state === 'speaking') audio.unmute();
        if (meter.onAgentStateChanged(e.oldState, e.state, at)) {
            audio.interrupt(at);
            log.debug('interruption: output cleared');
        }
    });
    session.on('transcript', (e) => {
        // Only final segments; content masked (personal data).
        if (e.final) log.debug({ role: e.role, text: maskText(e.content) }, 'transcript');
    });
    session.on('tool_call_started', (e) => log.info({ tool: e.name }, 'tool call started'));
    session.on('tool_call_ended', (e) => log.info({ tool: e.name, status: e.status }, 'tool call ended'));
    session.on('unhandled_tool', (e) => log.warn({ tool: e.name }, 'unhandled tool'));
    session.on('error', (e) => {
        deps.recorder.record({
            type: 'call_error',
            ts: clock.now(),
            side: 'agent',
            callId: deps.callId,
            stage: 'session',
            code: `${e.source}:${e.code}`,
            message: e.message,
            fatal: e.fatal,
        });
        log.warn({ source: e.source, code: e.code, fatal: e.fatal }, 'voice session error');
    });
    session.on('disconnected', (e) => log.info({ reason: e.reason }, 'voice session disconnected'));
}

/**
 * Resolves with the end reason: caller hang-up or session end. A fatal session
 * error is already recorded by the `error` handler, so here it only maps to a reason.
 */
async function waitForEnd(session: VoiceAgentSession, callerGone: AbortSignal): Promise<string> {
    const hangup = new Promise<string>((resolve) => {
        if (callerGone.aborted) resolve('caller_hangup');
        else callerGone.addEventListener('abort', () => resolve('caller_hangup'), { once: true });
    });
    const sessionEnd = session.wait().then(() => 'session_closed', () => 'session_failed');
    return Promise.race([hangup, sessionEnd]);
}

function recordError(deps: AgentCallDeps, stage: 'init' | 'connect' | 'session', err: unknown, fatal: boolean): void {
    deps.recorder.record({
        type: 'call_error',
        ts: deps.clock.now(),
        side: 'agent',
        callId: deps.callId,
        stage,
        code: errorCode(err, `${stage}_failed`),
        message: errorMessage(err),
        fatal,
    });
    deps.log.error({ stage, err: errorMessage(err) }, 'call failed');
}

function round2(v: number): number {
    return Math.round(v * 100) / 100;
}
