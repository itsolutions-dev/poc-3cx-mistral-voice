import type { Mistral } from '@mistralai/mistralai';
import type { VoiceAgentSession } from '@mistralai/mistralai/extra/voice-agents/index.js';
import { buildInitRequest, serverHost } from '../bridge/mistral-session.ts';
import type { SessionSettings } from '../bridge/mistral-session.ts';
import { errorMessage } from '../errors.ts';
import { maskText } from '../log.ts';
import { callerHangup, recordCallError, round2 } from './voice-engine.ts';
import type { EngineCall, VoiceEngine } from './voice-engine.ts';

export interface ManagedSessionEngineDeps {
    mistral: Mistral;
    settings: SessionSettings;
}

/**
 * Mistral Voice Agents session (LiveKit/WebRTC): turn detection, LLM and TTS run
 * on Mistral's side. This is the phase-0 code path, moved here unchanged.
 */
export class ManagedSessionEngine implements VoiceEngine {
    readonly name = 'managed';
    readonly inputRatio = 6;
    readonly outputRatio = 6;
    private readonly deps: ManagedSessionEngineDeps;

    constructor(deps: ManagedSessionEngineDeps) {
        this.deps = deps;
    }

    async run(call: EngineCall): Promise<string> {
        const { clock, log, recorder, audio } = call;
        let endReason = 'unknown';
        let session: VoiceAgentSession | null = null;
        try {
            if (call.callerGone.aborted) return 'caller_hangup_before_start';
            const initStart = clock.now();
            try {
                session = await this.deps.mistral.audio.sessions.init(buildInitRequest(this.deps.settings, audio));
            } catch (err) {
                recordCallError(call, 'init', err, true);
                endReason = 'init_failed';
                return endReason;
            }
            const initMs = clock.now() - initStart;
            wireSessionEvents(session, call);

            const connectStart = clock.now();
            try {
                await session.connect();
            } catch (err) {
                recordCallError(call, 'connect', err, true);
                endReason = 'connect_failed';
                return endReason;
            }
            recorder.record({
                type: 'session_ready',
                ts: clock.now(),
                callId: call.callId,
                initMs: round2(initMs),
                connectMs: round2(clock.now() - connectStart),
                serverHost: serverHost(session.session.serverUrl),
                engine: this.name,
            });
            log.info({ sessionId: session.id }, 'voice session connected');

            endReason = await waitForEnd(session, call.callerGone);
        } catch (err) {
            recordCallError(call, 'session', err, true);
            endReason = 'error';
        } finally {
            // Close any pending interruption trial before the session goes away (as in phase 0).
            call.meter.finish(clock.now());
            if (session !== null) {
                try {
                    await session.close();
                } catch (err) {
                    log.warn({ err: errorMessage(err) }, 'session close failed');
                }
            } else {
                await audio.stop();
            }
        }
        return endReason;
    }
}

function wireSessionEvents(session: VoiceAgentSession, call: EngineCall): void {
    const { log, clock, meter, audio } = call;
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
        call.recorder.record({
            type: 'call_error',
            ts: clock.now(),
            side: 'agent',
            callId: call.callId,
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
    const hangup = callerHangup(callerGone).then(() => 'caller_hangup');
    const sessionEnd = session.wait().then(() => 'session_closed', () => 'session_failed');
    return Promise.race([hangup, sessionEnd]);
}
