import type { Mistral } from '@mistralai/mistralai';
import type { AudioInterface, VoiceAgentSession } from '@mistralai/mistralai/extra/voice-agents/index.js';
import { AGENT_FRAME_SAMPLES, FRAME_MS, bytesToInt16, int16ToBytes, rmsDbfs } from '../audio/pcm.ts';
import { errorCode, errorMessage } from '../errors.ts';
import type { Clock } from '../metrics/clock.ts';
import type { AvailabilityProbeEvent } from '../metrics/events.ts';
import { buildInitRequest, serverHost } from '../bridge/mistral-session.ts';
import type { MistralServer, SessionSettings } from '../bridge/mistral-session.ts';

/**
 * Audio interface for the probe: sends paced digital silence and resolves
 * `firstAudio` on the first agent frame at or above `silenceDbfs` (the welcome
 * message): the mixer sends low-level noise, not zeros, before the agent speaks.
 */
export class ProbeAudioInterface implements AudioInterface {
    private stopped = false;
    private resolveFirst: ((at: number) => void) | null = null;
    readonly firstAudio: Promise<number>;
    private readonly clock: Clock;
    private readonly silenceDbfs: number;

    constructor(clock: Clock, silenceDbfs: number) {
        this.clock = clock;
        this.silenceDbfs = silenceDbfs;
        this.firstAudio = new Promise((resolve) => {
            this.resolveFirst = resolve;
        });
    }

    start(): Promise<void> {
        return Promise.resolve();
    }

    async *inputAudio(): AsyncGenerator<Uint8Array> {
        const silence = int16ToBytes(new Int16Array(AGENT_FRAME_SAMPLES));
        while (!this.stopped) {
            yield silence;
            await new Promise((r) => setTimeout(r, FRAME_MS));
        }
    }

    outputAudio(audio: Uint8Array): Promise<void> {
        if (this.resolveFirst !== null && rmsDbfs(bytesToInt16(audio)) >= this.silenceDbfs) {
            this.resolveFirst(this.clock.now());
            this.resolveFirst = null;
        }
        return Promise.resolve();
    }

    stop(): Promise<void> {
        this.stopped = true;
        return Promise.resolve();
    }
}

export interface ProbeDeps {
    mistral: Mistral;
    server: MistralServer;
    settings: SessionSettings;
    agentReadyTimeoutMs: number;
    /** First agent frame at or above this level counts as the agent being ready. */
    outputSilenceDbfs: number;
    clock: Clock;
}

/**
 * One availability probe: create a session on the configured server, join it,
 * wait for the first agent audio, then always close it.
 */
export async function runProbe(deps: ProbeDeps): Promise<AvailabilityProbeEvent> {
    const { clock } = deps;
    const base = { type: 'availability_probe' as const, server: deps.server };
    const audio = new ProbeAudioInterface(clock, deps.outputSilenceDbfs);
    const t0 = clock.now();
    let session: VoiceAgentSession;
    try {
        session = await deps.mistral.audio.sessions.init(buildInitRequest(deps.settings, audio));
    } catch (err) {
        return { ...base, ts: clock.now(), ok: false, errorStage: 'init', errorCode: errorCode(err, 'init_failed'), errorMessage: errorMessage(err) };
    }
    const initMs = clock.now() - t0;
    const host = serverHost(session.session.serverUrl);
    try {
        const t1 = clock.now();
        try {
            await session.connect();
        } catch (err) {
            return { ...base, ts: clock.now(), ok: false, initMs: round2(initMs), serverHost: host, errorStage: 'connect', errorCode: errorCode(err, 'connect_failed'), errorMessage: errorMessage(err) };
        }
        const connectMs = clock.now() - t1;
        const ready = await Promise.race([
            audio.firstAudio,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), deps.agentReadyTimeoutMs)),
        ]);
        if (ready === null) {
            return { ...base, ts: clock.now(), ok: false, initMs: round2(initMs), connectMs: round2(connectMs), serverHost: host, errorStage: 'agent_ready', errorCode: 'agent_ready_timeout', errorMessage: `no agent audio within ${deps.agentReadyTimeoutMs} ms` };
        }
        return { ...base, ts: clock.now(), ok: true, initMs: round2(initMs), connectMs: round2(connectMs), agentReadyMs: round2(ready - t1), serverHost: host };
    } finally {
        await session.close().catch(() => undefined);
    }
}

function round2(v: number): number {
    return Math.round(v * 100) / 100;
}
