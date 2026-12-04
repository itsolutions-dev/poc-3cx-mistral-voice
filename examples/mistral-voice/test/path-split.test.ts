import { describe, expect, it } from 'vitest';
import type { MetricEvent } from '../src/metrics/events.ts';
import { ProcessSampler } from '../src/metrics/process-sampler.ts';
import { MemoryRecorder } from '../src/metrics/recorder.ts';
import { agentPbxCallId, renderPathSplit, runsWithBotTurns, splitPath } from '../src/report/path-split.ts';

const RUN = 'r1';

function botTurn(callId: string, pbxCallId: number | null, turn: number, t0: number, t1: number): MetricEvent {
    return { type: 'bot_turn', ts: t1 + 1, callId, runId: RUN, pbxCallId, turn, prompt: 'orari.wav', promptTrailingSilenceMs: 80, t0, speechEndAt: t0 - 80, t1, rxLagMs: 12 };
}

function agentTurn(callId: string, t0: number, t1: number): MetricEvent {
    return { type: 'turn_latency', ts: t1, side: 'agent', callId, t0, t1, latencyMs: t1 - t0 };
}

function sample(process: 'agent' | 'bot', ts: number, wallMinusClockMs: number): MetricEvent {
    return { type: 'process_sample', ts, process, cpuPct: 1, rssMb: 1, heapUsedMb: 1, externalMb: 1, eldP50Ms: 10, eldP99Ms: 10, eldMaxMs: 10, activeCalls: 1, wallMinusClockMs };
}

const host = (process: 'agent' | 'bot'): MetricEvent => ({ type: 'host_info', ts: 0, process, node: 'v24', platform: 'linux 6.1', cpus: 4, cpuModel: 'Xeon', totalMemMb: 4096 });

/**
 * Two bot calls. Call 0: 3CX callid 77 on both legs. Call 1: no callid on the bot side
 * (paired by time). For each turn: the agent hears the end of speech 150 ms after the
 * prompt's speech end (outbound), answers in 1400 ms, the bot hears it 300 ms later.
 */
function events(agentClockOffset = 0): MetricEvent[] {
    const e: MetricEvent[] = [
        host('bot'),
        host('agent'),
        { type: 'run_marker', ts: 1000, runId: RUN, phase: 'start', scenario: 'concurrency', calls: 2 },
    ];
    for (const [call, pbx, agentId, base] of [[0, 77, 'agent-77-5', 10_000], [1, null, 'agent-78-6', 10_500]] as const) {
        for (let turn = 1; turn <= 3; turn++) {
            const t0 = base + turn * 8000;
            const speechEnd = t0 - 80;
            const agentT0 = speechEnd + 150;
            const agentT1 = agentT0 + 1400;
            e.push(agentTurn(agentId, agentT0 - agentClockOffset, agentT1 - agentClockOffset));
            e.push(botTurn(`bot-${RUN}-${call}`, pbx, turn, t0, agentT1 + 300));
        }
    }
    e.push(sample('bot', 5000, 1.5), sample('agent', 5000, 1.5 + agentClockOffset));
    e.push({ type: 'run_marker', ts: 60_000, runId: RUN, phase: 'end', scenario: 'concurrency', calls: 2 });
    return e;
}

describe('splitPath', () => {
    it('pairs calls by 3CX callid, else by time, and splits each turn', () => {
        const s = splitPath(events(), RUN);
        expect(s).not.toBeNull();
        if (s === null) return;
        expect(s.calls.map((c) => [c.botCallId, c.agentCallId, c.by, c.matched])).toEqual([
            [`bot-${RUN}-0`, 'agent-77-5', 'callid', 3],
            [`bot-${RUN}-1`, 'agent-78-6', 'time', 3],
        ]);
        expect(s.rows).toHaveLength(6);
        for (const r of s.rows) {
            expect(r.outboundMs).toBe(70);
            expect(r.outboundSpeechMs).toBe(150);
            expect(r.agentMs).toBe(1400);
            expect(r.returnMs).toBe(300);
            expect(r.botMs).toBe(1770);
            expect(r.checkMs).toBe(0);
        }
        expect(s.suspicious).toBe(0);
        expect(s.clockCorrectionMs).toBe(0);
        expect(renderPathSplit(s)).toContain('Stesso host: sì');
    });

    it('puts agent timestamps on the bot reference with the wall-clock offsets', () => {
        // The agent's clock is 400 ms behind the bot's; without the correction the return would be 700 ms.
        const s = splitPath(events(400), RUN);
        expect(s?.clockCorrectionMs).toBe(400);
        expect(s?.rows.every((r) => r.returnMs === 300 && r.outboundSpeechMs === 150)).toBe(true);
    });

    it('lists only runs with bot_turn events', () => {
        expect(runsWithBotTurns(events())).toEqual([RUN]);
        expect(splitPath(events(), 'nope')).toBeNull();
    });

    it('reads the 3CX call id from the agent callId', () => {
        expect(agentPbxCallId('agent-1234-56')).toBe(1234);
        expect(agentPbxCallId('agent-x-56')).toBeNull();
    });
});

describe('ProcessSampler wall clock offset', () => {
    it('records Date.now() minus the process clock', () => {
        const sampler = new ProcessSampler({ process: 'bot', intervalMs: 1000, activeCalls: () => 0, clock: { now: () => 1_000 }, recorder: new MemoryRecorder(), wallNow: () => 1_012.5 });
        expect(sampler.sample().wallMinusClockMs).toBe(12.5);
    });
});
