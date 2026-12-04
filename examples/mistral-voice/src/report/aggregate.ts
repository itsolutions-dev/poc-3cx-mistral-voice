import type {
    AvailabilityProbeEvent,
    CascadeProbeEvent,
    BenchResultEvent,
    HostInfoEvent,
    CallEndedEvent,
    CallErrorEvent,
    InterruptionEvent,
    MetricEvent,
    ProcessSampleEvent,
    RunMarkerEvent,
    Scenario,
    SessionReadyEvent,
    Side,
    TurnLatencyEvent,
} from '../metrics/events.ts';
import { countBy, max, mean, percentile } from '../metrics/stats.ts';

export interface Distribution {
    n: number;
    p50: number | null;
    p95: number | null;
    max: number | null;
}

export function distribution(values: readonly number[]): Distribution {
    return { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), max: max(values) };
}

export interface RunWindow {
    runId: string;
    scenario: Scenario;
    calls: number;
    start: number;
    end: number;
}

export interface ConcurrencyRun {
    run: RunWindow;
    botCallsStarted: number;
    botCallsFailed: number;
    agentErrors: Map<string, number>;
    botErrors: Map<string, number>;
    cpuAvg: number | null;
    cpuP95: number | null;
    cpuMax: number | null;
    rssMax: number | null;
    eldP99Max: number | null;
    outGapP95: number | null;
    outputOverflows: number;
    inputFramesDropped: number;
    latencyBot: Distribution;
    latencyAgent: Distribution;
}

export interface InterruptionSummary {
    side: Side;
    trials: number;
    stopped: number;
    timeToSilence: Distribution;
    /** Agent side: barge-in -> provider state change. */
    stateChangeDelay: Distribution;
}

export interface AvailabilitySummary {
    probes: number;
    ok: number;
    failuresByStage: Map<string, number>;
    failuresByCode: Map<string, number>;
    initMs: Distribution;
    connectMs: Distribution;
    agentReadyMs: Distribution;
    serverHosts: Map<string, number>;
    firstAt: number | null;
    lastAt: number | null;
    callSessionsReady: number;
    callSessionFailures: number;
    callInitMs: Distribution;
    callConnectMs: Distribution;
}

export interface CascadeStepSummary {
    step: CascadeProbeEvent['step'];
    probes: number;
    ok: number;
    /** Successful probes only: stt end of speech -> turn.end, llm first token, tts first audio. */
    ms: Distribution;
    connectMs: Distribution;
    errorsByCode: Map<string, number>;
}

export interface CascadeProbeSummary {
    rounds: number;
    /** Rounds in which all three steps succeeded. */
    roundsAllOk: number;
    firstAt: number | null;
    lastAt: number | null;
    steps: CascadeStepSummary[];
    errors: { ts: number; step: string; code: string; message: string }[];
}

export interface InterruptionRun {
    run: RunWindow;
    bot: InterruptionSummary;
    agent: InterruptionSummary;
    /** Barge-ins on which the bridge muted the agent itself (0 = local barge-in off or never triggered). */
    localBargeIns: number;
}

export interface Report {
    sources: { events: number; byType: Map<string, number> };
    concurrency: ConcurrencyRun[];
    latencyOverall: { bot: Distribution; agent: Distribution };
    interruptions: InterruptionSummary[];
    interruptionRuns: InterruptionRun[];
    availability: AvailabilitySummary;
    cascadeProbe: CascadeProbeSummary;
    bench: BenchRow[];
    hosts: HostInfoEvent[];
}

export interface BenchRow {
    result: BenchResultEvent;
    /** The bench host_info of the file the result came from; null if none precedes it. */
    host: HostInfoEvent | null;
}

function ofType<T extends MetricEvent['type']>(events: readonly MetricEvent[], type: T): Extract<MetricEvent, { type: T }>[] {
    return events.filter((e): e is Extract<MetricEvent, { type: T }> => e.type === type);
}

const within = (w: RunWindow) => (e: { ts: number }): boolean => e.ts >= w.start && e.ts <= w.end;

export function runWindows(markers: readonly RunMarkerEvent[]): RunWindow[] {
    const byRun = new Map<string, { start?: RunMarkerEvent; end?: RunMarkerEvent }>();
    for (const m of markers) {
        const entry = byRun.get(m.runId) ?? {};
        if (m.phase === 'start') entry.start = m;
        else entry.end = m;
        byRun.set(m.runId, entry);
    }
    const windows: RunWindow[] = [];
    for (const [runId, { start, end }] of byRun) {
        // A run without an end marker (crashed bot) is still reported up to its last event.
        if (start === undefined) continue;
        windows.push({ runId, scenario: start.scenario, calls: start.calls, start: start.ts, end: end?.ts ?? Number.POSITIVE_INFINITY });
    }
    return windows.sort((a, b) => a.start - b.start);
}

function concurrencyRun(w: RunWindow, events: readonly MetricEvent[]): ConcurrencyRun {
    const inRun = within(w);
    const samples = ofType(events, 'process_sample').filter((s: ProcessSampleEvent) => s.process === 'agent' && s.activeCalls > 0 && inRun(s));
    const errors = ofType(events, 'call_error');
    const agentErrors = errors.filter((e: CallErrorEvent) => e.side === 'agent' && inRun(e));
    const botErrors = errors.filter((e) => e.side === 'bot' && e.runId === w.runId);
    // By start time: the agent sees the hangup after the bot has written its end marker.
    const agentEnded = ofType(events, 'call_ended').filter((e: CallEndedEvent) => e.side === 'agent' && inRun({ ts: e.ts - e.durationMs }));
    const latencies = ofType(events, 'turn_latency');
    const cpu = samples.map((s) => s.cpuPct);
    return {
        run: w,
        botCallsStarted: ofType(events, 'call_started').filter((e) => e.side === 'bot' && e.runId === w.runId).length,
        botCallsFailed: new Set(botErrors.filter((e) => e.fatal).map((e) => e.callId)).size,
        agentErrors: countBy(agentErrors, (e) => `${e.stage}/${e.code}${e.fatal ? ' (fatal)' : ''}`),
        botErrors: countBy(botErrors, (e) => `${e.stage}/${e.code}${e.fatal ? ' (fatal)' : ''}`),
        cpuAvg: mean(cpu),
        cpuP95: percentile(cpu, 95),
        cpuMax: max(cpu),
        rssMax: max(samples.map((s) => s.rssMb)),
        eldP99Max: max(samples.map((s) => s.eldP99Ms)),
        outGapP95: percentile(agentEnded.flatMap((e) => (e.outFrameGapMaxMs === undefined ? [] : [e.outFrameGapMaxMs])), 95),
        outputOverflows: agentEnded.reduce((acc, e) => acc + (e.outputOverflows ?? 0), 0),
        inputFramesDropped: agentEnded.reduce((acc, e) => acc + (e.inputFramesDropped ?? 0), 0),
        latencyBot: distribution(latencies.filter((l: TurnLatencyEvent) => l.side === 'bot' && l.runId === w.runId).map((l) => l.latencyMs)),
        latencyAgent: distribution(latencies.filter((l) => l.side === 'agent' && inRun(l)).map((l) => l.latencyMs)),
    };
}

function interruptionRun(w: RunWindow, interruptions: readonly InterruptionEvent[], events: readonly MetricEvent[]): InterruptionRun {
    const inRun = within(w);
    const own = interruptions.filter((e) => (e.side === 'bot' ? e.runId === w.runId : inRun(e)));
    const agentEnded = ofType(events, 'call_ended').filter((e) => e.side === 'agent' && inRun({ ts: e.ts - e.durationMs }));
    return {
        run: w,
        bot: interruptionSummary('bot', own),
        agent: interruptionSummary('agent', own),
        localBargeIns: agentEnded.reduce((acc, e) => acc + (e.localBargeIns ?? 0), 0),
    };
}

function interruptionSummary(side: Side, events: readonly InterruptionEvent[]): InterruptionSummary {
    const own = events.filter((e) => e.side === side);
    const stopped = own.flatMap((e) => (e.timeToSilenceMs === null ? [] : [e.timeToSilenceMs]));
    const stateDelay = own.flatMap((e) => (e.stateChangeAt === undefined || e.stateChangeAt === null ? [] : [e.stateChangeAt - e.bargeInAt]));
    return { side, trials: own.length, stopped: stopped.length, timeToSilence: distribution(stopped), stateChangeDelay: distribution(stateDelay) };
}

function availability(probes: readonly AvailabilityProbeEvent[], ready: readonly SessionReadyEvent[], errors: readonly CallErrorEvent[]): AvailabilitySummary {
    const ok = probes.filter((p) => p.ok);
    const failed = probes.filter((p) => !p.ok);
    const num = (vals: (number | undefined)[]): number[] => vals.flatMap((v) => (v === undefined ? [] : [v]));
    const ts = probes.map((p) => p.ts);
    const sessionFailures = errors.filter((e) => e.side === 'agent' && (e.stage === 'init' || e.stage === 'connect'));
    return {
        probes: probes.length,
        ok: ok.length,
        failuresByStage: countBy(failed, (p) => p.errorStage ?? 'unknown'),
        failuresByCode: countBy(failed, (p) => p.errorCode ?? 'unknown'),
        initMs: distribution(num(ok.map((p) => p.initMs))),
        connectMs: distribution(num(ok.map((p) => p.connectMs))),
        agentReadyMs: distribution(num(ok.map((p) => p.agentReadyMs))),
        serverHosts: countBy(probes.filter((p) => p.serverHost !== undefined), (p) => p.serverHost ?? ''),
        firstAt: ts.length === 0 ? null : Math.min(...ts),
        lastAt: ts.length === 0 ? null : Math.max(...ts),
        callSessionsReady: ready.length,
        callSessionFailures: sessionFailures.length,
        callInitMs: distribution(ready.map((r) => r.initMs)),
        callConnectMs: distribution(ready.map((r) => r.connectMs)),
    };
}

/** Cascade probe: success per service, timings, every error with its time. */
export function cascadeProbeSummary(events: readonly CascadeProbeEvent[]): CascadeProbeSummary {
    const sorted = [...events].sort((a, b) => a.ts - b.ts);
    // A round starts with its transcription step (round numbers restart in each probe process).
    const rounds: CascadeProbeEvent[][] = [];
    for (const e of sorted) {
        const last = rounds.at(-1);
        if (e.step === 'stt' || last === undefined) rounds.push([e]);
        else last.push(e);
    }
    const num = (vals: (number | null | undefined)[]): number[] => vals.flatMap((v) => (v === null || v === undefined ? [] : [v]));
    const steps = (['stt', 'llm', 'tts'] as const).map((step): CascadeStepSummary => {
        const own = sorted.filter((e) => e.step === step);
        const ok = own.filter((e) => e.ok);
        return {
            step,
            probes: own.length,
            ok: ok.length,
            ms: distribution(num(ok.map((e) => e.ms))),
            connectMs: distribution(num(ok.map((e) => e.connectMs))),
            errorsByCode: countBy(own.filter((e) => !e.ok), (e) => e.errorCode ?? 'unknown'),
        };
    });
    return {
        rounds: rounds.length,
        roundsAllOk: rounds.filter((r) => r.length === 3 && r.every((e) => e.ok)).length,
        firstAt: sorted[0]?.ts ?? null,
        lastAt: sorted.at(-1)?.ts ?? null,
        steps,
        errors: sorted.filter((e) => !e.ok).map((e) => ({ ts: e.ts, step: e.step, code: e.errorCode ?? 'unknown', message: e.errorMessage ?? '' })),
    };
}

/**
 * Bench results carry no host: each bench file starts with its own host_info and the files are
 * concatenated in order, so a result belongs to the last bench host_info before it.
 */
function benchRows(events: readonly MetricEvent[]): BenchRow[] {
    const rows: BenchRow[] = [];
    let host: HostInfoEvent | null = null;
    for (const e of events) {
        if (e.type === 'host_info' && e.process === 'bench') host = e;
        else if (e.type === 'bench_result') rows.push({ result: e, host });
    }
    return rows.sort((a, b) => a.result.calls - b.result.calls || a.result.ts - b.result.ts);
}

/** One entry per distinct (process, host) combination. */
function uniqueHosts(items: readonly HostInfoEvent[]): HostInfoEvent[] {
    const seen = new Map<string, HostInfoEvent>();
    for (const h of items) {
        const key = `${h.process}|${h.node}|${h.platform}|${h.cpus}|${h.cpuModel}|${h.totalMemMb}`;
        if (!seen.has(key)) seen.set(key, h);
    }
    return [...seen.values()].sort((a, b) => a.process.localeCompare(b.process));
}

export function aggregate(events: readonly MetricEvent[]): Report {
    const windows = runWindows(ofType(events, 'run_marker'));
    const latencies = ofType(events, 'turn_latency');
    // Agent events carry no runId: keep only those inside interruption runs (overlaps in load tests are not trials).
    const interruptionRuns = windows.filter((w) => w.scenario === 'interruption').map(within);
    const interruptions = ofType(events, 'interruption').filter((e) => e.side === 'bot' || interruptionRuns.some((inRun) => inRun(e)));
    return {
        sources: { events: events.length, byType: countBy(events, (e) => e.type) },
        concurrency: windows.filter((w) => w.scenario === 'concurrency').map((w) => concurrencyRun(w, events)),
        latencyOverall: {
            bot: distribution(latencies.filter((l) => l.side === 'bot').map((l) => l.latencyMs)),
            agent: distribution(latencies.filter((l) => l.side === 'agent').map((l) => l.latencyMs)),
        },
        interruptions: [interruptionSummary('bot', interruptions), interruptionSummary('agent', interruptions)],
        interruptionRuns: windows.filter((w) => w.scenario === 'interruption').map((w) => interruptionRun(w, interruptions, events)),
        availability: availability(ofType(events, 'availability_probe'), ofType(events, 'session_ready'), ofType(events, 'call_error')),
        cascadeProbe: cascadeProbeSummary(ofType(events, 'cascade_probe')),
        bench: benchRows(events),
        hosts: uniqueHosts(ofType(events, 'host_info')),
    };
}

/** Parses JSON Lines, skipping blank and malformed lines (reported via the callback). */
export function parseJsonl(text: string, onBadLine: (lineNo: number) => void): MetricEvent[] {
    const events: MetricEvent[] = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
            const parsed: unknown = JSON.parse(line);
            if (typeof parsed === 'object' && parsed !== null && 'type' in parsed && 'ts' in parsed) {
                events.push(parsed as MetricEvent);
            } else {
                onBadLine(i + 1);
            }
        } catch {
            onBadLine(i + 1);
        }
    }
    return events;
}
