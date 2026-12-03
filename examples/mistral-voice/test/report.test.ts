import { describe, expect, it } from 'vitest';
import type { MetricEvent } from '../src/metrics/events.ts';
import { aggregate, parseJsonl, runWindows } from '../src/report/aggregate.ts';
import { renderMarkdown } from '../src/report/markdown.ts';

const fixture: MetricEvent[] = [
    { type: 'run_marker', ts: 1000, runId: 'r1', phase: 'start', scenario: 'concurrency', calls: 5 },
    { type: 'call_started', ts: 1001, side: 'bot', callId: 'b1', runId: 'r1' },
    { type: 'call_started', ts: 1002, side: 'bot', callId: 'b2', runId: 'r1' },
    { type: 'call_error', ts: 1500, side: 'bot', callId: 'b2', runId: 'r1', stage: 'setup', code: 'call_setup_failed', message: 'x', fatal: true },
    { type: 'process_sample', ts: 2000, process: 'agent', cpuPct: 10, rssMb: 200, heapUsedMb: 50, externalMb: 5, eldP50Ms: 10, eldP99Ms: 12, eldMaxMs: 20, activeCalls: 1 },
    { type: 'process_sample', ts: 3000, process: 'agent', cpuPct: 30, rssMb: 250, heapUsedMb: 60, externalMb: 5, eldP50Ms: 10, eldP99Ms: 25, eldMaxMs: 40, activeCalls: 1 },
    { type: 'process_sample', ts: 3500, process: 'agent', cpuPct: 99, rssMb: 999, heapUsedMb: 60, externalMb: 5, eldP50Ms: 10, eldP99Ms: 99, eldMaxMs: 99, activeCalls: 0 },
    { type: 'turn_latency', ts: 2500, side: 'bot', callId: 'b1', runId: 'r1', t0: 0, t1: 800, latencyMs: 800 },
    { type: 'turn_latency', ts: 2600, side: 'bot', callId: 'b1', runId: 'r1', t0: 0, t1: 1200, latencyMs: 1200 },
    { type: 'turn_latency', ts: 2550, side: 'agent', callId: 'a1', t0: 0, t1: 600, latencyMs: 600 },
    { type: 'call_ended', ts: 3900, side: 'agent', callId: 'a1', reason: 'caller_hangup', durationMs: 2000, outFrameGapMaxMs: 35, outputOverflows: 1 },
    { type: 'run_marker', ts: 4000, runId: 'r1', phase: 'end', scenario: 'concurrency', calls: 5 },
    // Outside the run window: must be ignored by the per-run stats.
    { type: 'process_sample', ts: 9000, process: 'agent', cpuPct: 500, rssMb: 5000, heapUsedMb: 60, externalMb: 5, eldP50Ms: 10, eldP99Ms: 500, eldMaxMs: 500, activeCalls: 3 },
    { type: 'run_marker', ts: 4900, runId: 'r2', phase: 'start', scenario: 'interruption', calls: 1 },
    { type: 'interruption', ts: 5000, side: 'bot', callId: 'b3', runId: 'r2', bargeInAt: 0, agentSilentAt: 300, timeToSilenceMs: 300 },
    { type: 'interruption', ts: 5100, side: 'bot', callId: 'b3', runId: 'r2', bargeInAt: 0, agentSilentAt: null, timeToSilenceMs: null },
    { type: 'interruption', ts: 5200, side: 'agent', callId: 'a3', bargeInAt: 100, agentSilentAt: 350, timeToSilenceMs: 250, stateChangeAt: 280 },
    { type: 'run_marker', ts: 5300, runId: 'r2', phase: 'end', scenario: 'interruption', calls: 1 },
    { type: 'availability_probe', ts: 6000, ok: true, server: 'eu', initMs: 300, connectMs: 500, agentReadyMs: 900, serverHost: 'media.eu' },
    { type: 'availability_probe', ts: 7000, ok: false, server: 'eu', errorStage: 'init', errorCode: 'HTTPClientError', errorMessage: 'boom' },
    { type: 'bench_result', ts: 8000, calls: 5, durationSec: 30, cpuPctAvg: 3, cpuPctMax: 4, rssMbMax: 90, eldP99MsMax: 11, pacingLateP99Ms: 2 },
];

describe('report', () => {
    it('pairs run markers into windows', () => {
        const windows = runWindows([
            { type: 'run_marker', ts: 10, runId: 'a', phase: 'start', scenario: 'concurrency', calls: 5 },
            { type: 'run_marker', ts: 5, runId: 'b', phase: 'start', scenario: 'interruption', calls: 1 },
            { type: 'run_marker', ts: 20, runId: 'a', phase: 'end', scenario: 'concurrency', calls: 5 },
        ]);
        expect(windows.map((w) => [w.runId, w.end])).toEqual([['b', Number.POSITIVE_INFINITY], ['a', 20]]);
    });

    it('aggregates per run, using only agent samples inside the window with active calls', () => {
        const r = aggregate(fixture);
        expect(r.concurrency).toHaveLength(1);
        const run = r.concurrency[0];
        expect(run).toBeDefined();
        expect(run?.botCallsStarted).toBe(2);
        expect(run?.botCallsFailed).toBe(1);
        expect(run?.cpuAvg).toBe(20);
        expect(run?.cpuMax).toBe(30);
        expect(run?.rssMax).toBe(250);
        expect(run?.eldP99Max).toBe(25);
        expect(run?.outputOverflows).toBe(1);
        expect(run?.latencyBot).toEqual({ n: 2, p50: 800, p95: 1200, max: 1200 });
        expect(run?.latencyAgent.n).toBe(1);
    });

    it('assigns agent calls to the run in which they started, also if they end after the bot end marker', () => {
        const events: MetricEvent[] = [
            ...fixture,
            // Started at 3500 (inside r1), ended at 4300, after the bot's end marker at 4000.
            { type: 'call_ended', ts: 4300, side: 'agent', callId: 'a2', reason: 'caller_hangup', durationMs: 800, outputOverflows: 2, inputFramesDropped: 7 },
            // Started at 4500, after r1: belongs to no concurrency run.
            { type: 'call_ended', ts: 4600, side: 'agent', callId: 'a4', reason: 'caller_hangup', durationMs: 100, outputOverflows: 50 },
        ];
        const run = aggregate(events).concurrency[0];
        expect(run?.outputOverflows).toBe(3);
        expect(run?.inputFramesDropped).toBe(7);
    });

    it('counts agent-side interruptions only inside interruption runs', () => {
        const events: MetricEvent[] = [
            ...fixture,
            // During the concurrency run r1: an overlap, not a barge-in trial.
            { type: 'interruption', ts: 3000, side: 'agent', callId: 'a1', bargeInAt: 0, agentSilentAt: 10, timeToSilenceMs: 10, stateChangeAt: 5 },
        ];
        const agent = aggregate(events).interruptions.find((i) => i.side === 'agent');
        expect(agent).toMatchObject({ trials: 1, stopped: 1 });
        expect(agent?.timeToSilence.p50).toBe(250);
    });

    it('breaks interruptions down per run, with the barge-ins handled locally by the bridge', () => {
        const events: MetricEvent[] = [
            ...fixture,
            { type: 'call_ended', ts: 5250, side: 'agent', callId: 'a3', reason: 'caller_hangup', durationMs: 300, localBargeIns: 3 },
        ];
        const report = aggregate(events);
        expect(report.interruptionRuns).toHaveLength(1);
        const run = report.interruptionRuns[0];
        expect(run?.run.runId).toBe('r2');
        expect(run?.bot).toMatchObject({ trials: 2, stopped: 1 });
        expect(run?.agent).toMatchObject({ trials: 1, stopped: 1 });
        expect(run?.localBargeIns).toBe(3);
        const md = renderMarkdown(report, new Date(0), ['a.jsonl']);
        expect(md).toContain('Barge-in gestiti dal ponte');
        expect(md).toMatch(/\| r2 \|.*\| 3 \|/);
    });

    it('summarises interruptions, availability and bench', () => {
        const r = aggregate(fixture);
        const bot = r.interruptions.find((i) => i.side === 'bot');
        const agent = r.interruptions.find((i) => i.side === 'agent');
        expect(bot).toMatchObject({ trials: 2, stopped: 1 });
        expect(agent?.stateChangeDelay.p50).toBe(180);
        expect(r.availability).toMatchObject({ probes: 2, ok: 1 });
        expect(r.availability.failuresByStage.get('init')).toBe(1);
        expect(r.availability.serverHosts.get('media.eu')).toBe(1);
        expect(r.bench).toHaveLength(1);
    });

    it('labels each bench result with the host of its own file', () => {
        const host = (cpuModel: string, platform: string): MetricEvent => ({ type: 'host_info', ts: 0, process: 'bench', node: 'v24', platform, cpus: 4, cpuModel, totalMemMb: 1 });
        const bench = (ts: number, calls: number): MetricEvent => ({ type: 'bench_result', ts, calls, durationSec: 30, cpuPctAvg: 1, cpuPctMax: 2, rssMbMax: 3, eldP99MsMax: 4, pacingLateP99Ms: 5 });
        // Files are concatenated in order, each starting with its host_info.
        const events = [host('CPU-A', 'win32 10.0'), bench(10, 5), bench(11, 10), host('CPU-B', 'linux 6.12'), bench(20, 5), bench(30, 1)];
        const r = aggregate(events);
        expect(r.bench.map((b) => [b.result.calls, b.host?.cpuModel])).toEqual([[1, 'CPU-B'], [5, 'CPU-A'], [5, 'CPU-B'], [10, 'CPU-A']]);
        const md = renderMarkdown(r, new Date(0), []);
        expect(md).toContain('| Host | Chiamate simulate |');
        expect(md).toContain('| CPU-A (win32) | 5 | 30 s |');
        expect(md).toContain('| CPU-B (linux) | 5 | 30 s |');
        // A bench result with no preceding bench host_info has no host.
        expect(renderMarkdown(aggregate([bench(1, 5)]), new Date(0), [])).toContain('| — | 5 | 30 s |');
    });

    it('renders all four measurement sections, also with no data', () => {
        const full = renderMarkdown(aggregate(fixture), new Date(0), ['a.jsonl']);
        for (const heading of ['## 1.', '## 2.', '## 3.', '## 4.']) expect(full).toContain(heading);
        expect(full).toContain('| r1 | 5 |');
        const empty = renderMarkdown(aggregate([]), new Date(0), []);
        expect(empty).toContain('Nessuna esecuzione registrata');
        expect(empty).toContain('Nessun benchmark registrato');
    });

    it('skips malformed JSONL lines', () => {
        const bad: number[] = [];
        const events = parseJsonl('{"type":"bench_result","ts":1}\nnot json\n\n{"x":1}\n', (n) => bad.push(n));
        expect(events).toHaveLength(1);
        expect(bad).toEqual([2, 4]);
    });
});
