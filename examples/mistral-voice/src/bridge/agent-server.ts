import type { CallControlClient, Participant } from '@3cx/call-control-sdk';
import type { PocConfig } from '../config.ts';
import { errorMessage } from '../errors.ts';
import { maskPhone } from '../log.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import type { VoiceEngine } from '../engine/voice-engine.ts';
import { runAgentCall } from './call-bridge.ts';
import type { TxStreamProbe } from './tx-stream-probe.ts';

export interface AgentServerDeps {
    client: CallControlClient;
    engine: VoiceEngine;
    config: PocConfig;
    recorder: MetricRecorder;
    clock: Clock;
    log: Logger;
    /** Diagnostic of the agent → caller writer; optional. */
    txProbe?: TxStreamProbe;
}

interface ActiveCall {
    controller: AbortController;
    done: Promise<void>;
}

/**
 * Accepts calls on the agent's programmable extension and runs one bridge per
 * call, up to `bridge.maxConcurrentCalls`.
 */
export class AgentServer {
    private readonly deps: AgentServerDeps;
    private readonly calls = new Map<number, ActiveCall>();
    private readonly onConnected = (p: Participant): void => this.handleConnected(p);
    private readonly onDisconnected = (id: number): void => this.handleDisconnected(id);

    constructor(deps: AgentServerDeps) {
        this.deps = deps;
    }

    get activeCalls(): number {
        return this.calls.size;
    }

    start(): void {
        this.deps.client.on('participantConnected', this.onConnected);
        this.deps.client.on('participantDisconnected', this.onDisconnected);
    }

    /** Stops accepting calls, ends the active ones and waits for their cleanup. */
    async stop(): Promise<void> {
        this.deps.client.off('participantConnected', this.onConnected);
        this.deps.client.off('participantDisconnected', this.onDisconnected);
        const pending = [...this.calls.values()];
        for (const call of pending) call.controller.abort();
        await Promise.allSettled(pending.map((c) => c.done));
    }

    private handleConnected(participant: Participant): void {
        const { config, recorder, clock } = this.deps;
        if (this.calls.has(participant.id)) return;
        const callId = `agent-${participant.info.callid ?? 'x'}-${participant.id}`;
        const log = this.deps.log.child({ callId, caller: maskPhone(participant.info.party_caller_id) });

        if (this.calls.size >= config.bridge.maxConcurrentCalls) {
            recorder.record({
                type: 'call_error',
                ts: clock.now(),
                side: 'agent',
                callId,
                stage: 'setup',
                code: 'capacity_exceeded',
                message: `max ${config.bridge.maxConcurrentCalls} concurrent calls`,
                fatal: true,
            });
            log.warn('capacity exceeded, dropping call');
            participant.drop().catch((err: unknown) => log.warn({ err: errorMessage(err) }, 'drop failed'));
            return;
        }

        const controller = new AbortController();
        const done = runAgentCall({
            participant,
            callId,
            engine: this.deps.engine,
            bridge: config.bridge,
            vad: config.vad,
            recorder,
            clock,
            log,
            callerGone: controller.signal,
            ...(this.deps.txProbe === undefined ? {} : { txProbe: this.deps.txProbe }),
        })
            .catch((err: unknown) => log.error({ err: errorMessage(err) }, 'bridge crashed'))
            .finally(() => this.calls.delete(participant.id));
        this.calls.set(participant.id, { controller, done });
        log.info('call accepted');
    }

    private handleDisconnected(id: number): void {
        this.calls.get(id)?.controller.abort();
    }
}
