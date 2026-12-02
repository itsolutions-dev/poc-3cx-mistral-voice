/**
 * Metric events written as JSON Lines. Every event carries `ts`, an epoch
 * timestamp in milliseconds with sub-millisecond resolution (see clock.ts).
 *
 * `side` tells which process observed the event:
 * - `agent`: the bridge (3CX <-> Mistral), measures bridge + provider;
 * - `bot`: the synthetic caller, measures end-to-end through the PBX.
 */
export type Side = 'agent' | 'bot';

export type Scenario = 'concurrency' | 'interruption';

export interface ProcessSampleEvent {
    type: 'process_sample';
    ts: number;
    process: Side | 'probe' | 'bench';
    /** CPU time over wall time, in percent of one core (can exceed 100). */
    cpuPct: number;
    rssMb: number;
    heapUsedMb: number;
    externalMb: number;
    eldP50Ms: number;
    eldP99Ms: number;
    eldMaxMs: number;
    activeCalls: number;
}

export interface RunMarkerEvent {
    type: 'run_marker';
    ts: number;
    runId: string;
    phase: 'start' | 'end';
    scenario: Scenario;
    calls: number;
}

export interface CallStartedEvent {
    type: 'call_started';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
}

export interface SessionReadyEvent {
    type: 'session_ready';
    ts: number;
    callId: string;
    initMs: number;
    connectMs: number;
    serverHost: string;
}

export type CallStage = 'setup' | 'init' | 'connect' | 'session' | 'pbx' | 'audio' | 'scenario';

export interface CallErrorEvent {
    type: 'call_error';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    stage: CallStage;
    code: string;
    message: string;
    fatal: boolean;
}

export interface CallEndedEvent {
    type: 'call_ended';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    reason: string;
    durationMs: number;
    /** Agent side only: frames written to 3CX and frames dropped. */
    framesOut?: number;
    framesDroppedSilent?: number;
    framesDroppedGate?: number;
    /** Agent side only: largest gap between two agent output frames while the agent was speaking. */
    outFrameGapMaxMs?: number;
    /** Agent side only: agent frame levels, 5 dB bins keyed by lower edge ("zero" = all-zero frames). */
    outLevelHistDbfs?: Record<string, number>;
    /** Agent side only: output buffer overflows (writer buffer above the configured cap). */
    outputOverflows?: number;
    /** Agent side only: caller frames dropped because the provider was not consuming (mostly before the agent joined). */
    inputFramesDropped?: number;
    /** Barge-ins on which the bridge muted the agent itself (bridge.localBargeInMuteMs > 0). */
    localBargeIns?: number;
}

export interface TurnLatencyEvent {
    type: 'turn_latency';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    /** End of caller speech. */
    t0: number;
    /** First agent audio. */
    t1: number;
    latencyMs: number;
}

export interface InterruptionEvent {
    type: 'interruption';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    /** Start of caller speech while the agent was talking. */
    bargeInAt: number;
    /** End of the last agent audio frame after the barge-in, null if the agent never stopped within the window. */
    agentSilentAt: number | null;
    timeToSilenceMs: number | null;
    /** Agent side only: when the provider reported speaking -> not speaking. */
    stateChangeAt?: number | null;
}

export interface AvailabilityProbeEvent {
    type: 'availability_probe';
    ts: number;
    ok: boolean;
    server: string;
    initMs?: number;
    connectMs?: number;
    agentReadyMs?: number;
    serverHost?: string;
    errorStage?: 'init' | 'connect' | 'agent_ready' | 'close';
    errorCode?: string;
    errorMessage?: string;
}

export interface HostInfoEvent {
    type: 'host_info';
    ts: number;
    process: ProcessSampleEvent['process'];
    node: string;
    platform: string;
    cpus: number;
    cpuModel: string;
    totalMemMb: number;
}

export interface BenchResultEvent {
    type: 'bench_result';
    ts: number;
    calls: number;
    durationSec: number;
    cpuPctAvg: number;
    cpuPctMax: number;
    rssMbMax: number;
    eldP99MsMax: number;
    /** Largest deviation from the 20 ms schedule of the simulated pacing loops. */
    pacingLateP99Ms: number;
}

export type MetricEvent =
    | ProcessSampleEvent
    | RunMarkerEvent
    | CallStartedEvent
    | SessionReadyEvent
    | CallErrorEvent
    | CallEndedEvent
    | TurnLatencyEvent
    | InterruptionEvent
    | AvailabilityProbeEvent
    | BenchResultEvent
    | HostInfoEvent;

export type MetricEventType = MetricEvent['type'];
