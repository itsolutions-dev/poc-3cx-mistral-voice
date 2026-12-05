import { describe, expect, it } from 'vitest';
import type { SttEvent, SttStream } from '../src/engine/cascade/ports.ts';
import type { MetricEvent } from '../src/metrics/events.ts';
import { fullGrid, parseConfigName } from '../src/replay/configs.ts';
import { alignAndPair, liveTurns } from '../src/replay/live-compare.ts';
import type { LiveTurn, ReplayPoint } from '../src/replay/live-compare.ts';
import { replayStream, splitByWindow } from '../src/replay/runner.ts';
import type { ReplayClock } from '../src/replay/runner.ts';
import { concatWindows, questionWindows } from '../src/replay/segments.ts';
import { confirmTurns, divergence, measureSegment, summarize, transcript, wordEdits } from '../src/replay/turn-metrics.ts';
import type { SegmentRow, TimedEvent } from '../src/replay/turn-metrics.ts';

const ev = (at: number, kind: TimedEvent['kind'], text?: string): TimedEvent =>
    kind === 'text' ? { at, kind, chars: (text ?? 'x').length, words: /\p{L}/u.test(text ?? 'x'), text: text ?? 'x' } : { at, kind, chars: 0 };

describe('confirmTurns', () => {
    it('confirms turn.end after the settle time, with the last eager end not retracted', () => {
        const turns = confirmTurns([ev(0, 'turn_start'), ev(100, 'text', 'ciao'), ev(400, 'eager_end'), ev(450, 'resume'), ev(500, 'text', ' a'), ev(700, 'eager_end'), ev(1200, 'turn_end')], 50);
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({ turnEndAt: 1200, confirmAt: 1250, eagerAt: 700 });
    });

    it('a turn.start within the settle time cancels the end; with settle 0 it cannot', () => {
        const events = [ev(0, 'text', 'sì'), ev(1000, 'turn_end'), ev(1030, 'turn_start'), ev(1100, 'text', 'allora'), ev(2000, 'turn_end')];
        expect(confirmTurns(events, 50).map((t) => t.turnEndAt)).toEqual([2000]);
        expect(confirmTurns(events, 0).map((t) => t.turnEndAt)).toEqual([1000, 2000]);
        expect(confirmTurns(events, 20).map((t) => t.turnEndAt)).toEqual([1000, 2000]);
    });

    it('ignores a confirmation without words (the engine starts no answer)', () => {
        expect(confirmTurns([ev(100, 'turn_end'), ev(200, 'text', 'ok'), ev(900, 'turn_end')], 50)).toHaveLength(1);
    });
});

describe('measureSegment', () => {
    const speech = [{ start: 1000, end: 3000 }];

    it('measures tratta 1, the eager ends, the resumes and the last words', () => {
        const events = [ev(1200, 'turn_start'), ev(2000, 'text', 'vorrei'), ev(3300, 'eager_end'), ev(3500, 'resume'), ev(3520, 'text', ' sapere'), ev(3700, 'eager_end'), ev(4200, 'turn_end')];
        const m = measureSegment(events, { speechEndMs: 3000, callerSpeech: speech, settleMs: 50 });
        expect(m).toMatchObject({ answered: true, firstEagerMs: 300, lastEagerMs: 700, turnEndMs: 1200, confirmMs: 1250, resumes: 1, premature: 0, lateTextEvents: 0, lastWordMs: 520 });
    });

    it('counts a premature cut: turn.end in a pause, then the caller speaks within 2 s', () => {
        const events = [ev(1500, 'text', 'allora'), ev(1900, 'turn_end'), ev(2600, 'turn_start'), ev(2800, 'text', ' dicevo'), ev(3600, 'turn_end')];
        const m = measureSegment(events, { speechEndMs: 3000, callerSpeech: [{ start: 1000, end: 1700 }, { start: 2400, end: 3000 }], settleMs: 50 });
        expect(m.premature).toBe(1);
        expect(m.turnEndMs).toBe(600);
    });

    it('counts words that arrive after the last confirmation, not punctuation', () => {
        const events = [ev(1500, 'text', 'grazie'), ev(3400, 'turn_end'), ev(3460, 'text', '.'), ev(3470, 'text', ' mille')];
        expect(measureSegment(events, { speechEndMs: 3000, callerSpeech: speech, settleMs: 50 }).lateTextEvents).toBe(1);
        expect(measureSegment(events, { speechEndMs: 3000, callerSpeech: speech, settleMs: 100 }).lateTextEvents).toBe(0);
    });

    it('reports no answer when no turn ends after the speech', () => {
        expect(measureSegment([ev(1500, 'text', 'x')], { speechEndMs: 3000, callerSpeech: speech, settleMs: 50 }).answered).toBe(false);
    });
});

describe('divergence', () => {
    it('counts word edits, ignoring case and punctuation', () => {
        expect(wordEdits(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])).toBe(2);
        expect(divergence('Vorrei sapere gli orari.', 'vorrei sapere orari')).toEqual({ edits: 1, refWords: 4 });
        expect(transcript([ev(20, 'text', ' mondo'), ev(10, 'text', 'Ciao')])).toBe('Ciao mondo');
    });
});

describe('summarize', () => {
    it('gives per configuration the percentiles, stalls and divergence', () => {
        const m = (last: number, lastWord: number) => ({ speechEndMs: 0, answered: true, firstEagerMs: 200, lastEagerMs: last, turnEndMs: last + 500, confirmMs: last + 550, resumes: 1, premature: 0, lateTextEvents: 0, confirmed: 1, lastWordMs: lastWord });
        const rows: SegmentRow[] = [
            { config: '160-def', call: 'L1', seg: 0, settleMs: 50, measure: m(600, 400), div: { edits: 1, refWords: 10 }, audioS: 8 },
            { config: '160-def', call: 'L1', seg: 1, settleMs: 50, measure: m(2600, 2500), div: { edits: 0, refWords: 10 }, audioS: 8 },
        ];
        const [s] = summarize(rows);
        expect(s).toMatchObject({ config: '160-def', segments: 2, answered: 2, stalls: 1, turnsWithResume: 2, audioS: 16, wer: 0.05 });
        expect(s?.lastEager.p95).toBe(2600);
        expect(s?.lastEagerNoStall.p95).toBe(600);
    });
});

describe('configs', () => {
    it('parses grid names and rejects unknown ones', () => {
        expect(fullGrid()).toHaveLength(12);
        expect(parseConfigName('80-pronta')).toMatchObject({ delayMs: 80, turnDetection: { minSilenceMs: 350 } });
        expect(() => parseConfigName('160-fast')).toThrow();
        // Mistral rejects a configuration with eager > start or end >= eager.
        for (const n of fullGrid()) {
            const td = parseConfigName(n).turnDetection;
            expect(td.eagerEndThreshold ?? 0.5).toBeLessThanOrEqual(td.startThreshold ?? 0.5);
            expect(td.endThreshold ?? 0.33).toBeLessThan(td.eagerEndThreshold ?? 0.5);
        }
    });
});

describe('segments', () => {
    const tone = (n: number, amp: number): Int16Array => Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin(i / 3)));
    it('cuts one window per caller question, 1 s before and up to 4 s after, clipped at the next question', () => {
        const rate = 8000;
        const total = rate * 20;
        const caller = new Int16Array(total);
        const agent = new Int16Array(total);
        caller.set(tone(rate * 2, 8000), rate * 2); // question 1: 2-4 s
        agent.set(tone(rate * 2, 8000), rate * 5); // answer: 5-7 s
        caller.set(tone(rate * 1, 8000), rate * 9); // question 2: 9-10 s
        agent.set(tone(rate * 1, 8000), rate * 11);
        caller.set(tone(rate * 1, 8000), rate * 12); // question 3: 12-13 s
        const audio = (s: Int16Array) => ({ sampleRate: rate, channels: 2, bitsPerSample: 16, samples: s });
        const w = questionWindows(audio(caller), audio(agent));
        expect(w).toHaveLength(3);
        expect(w[0]?.startS).toBeCloseTo(1, 1);
        expect(w[0]?.endS).toBeCloseTo(8, 1);
        expect(w[0]?.speechEndMs).toBeCloseTo(3000, -2);
        expect(w[1]?.clipped).toBe(true); // question 3 starts 2 s after question 2
        expect(w[1]?.endS).toBeCloseTo(11.7, 1);
        const cat = concatWindows(w, rate);
        expect(cat.offsetsMs[1]).toBeCloseTo(7000, -2);
        expect(cat.samples.length).toBe(w.reduce((s, x) => s + x.samples.length, 0));
    });
});

class FakeStt implements SttStream {
    sent: number[] = [];
    private readonly queue: SttEvent[] = [];
    private wake: (() => void) | null = null;
    private ended = false;
    private readonly script: (frame: number) => SttEvent[];
    constructor(script: (frame: number) => SttEvent[]) {
        this.script = script;
    }
    sendAudio(pcm: Uint8Array): Promise<void> {
        this.sent.push(pcm.byteLength);
        this.push(...this.script(this.sent.length));
        return Promise.resolve();
    }
    end(): Promise<void> {
        this.push({ kind: 'done', audioSeconds: 1 });
        return Promise.resolve();
    }
    close(): Promise<void> {
        this.ended = true;
        this.wake?.();
        return Promise.resolve();
    }
    private push(...e: SttEvent[]): void {
        this.queue.push(...e);
        this.wake?.();
    }
    async *events(): AsyncIterable<SttEvent> {
        for (;;) {
            const e = this.queue.shift();
            if (e !== undefined) {
                yield e;
                if (e.kind === 'done') return;
                continue;
            }
            if (this.ended) return;
            await new Promise<void>((r) => {
                this.wake = r;
            });
        }
    }
}

describe('replayStream', () => {
    it('sends upsampled 20 ms frames on schedule and times the events on the audio timeline', async () => {
        const clock = { t: 0 };
        // Pending events are read before time moves on, as with a real event loop.
        const fakeClock: ReplayClock = { now: () => clock.t, sleep: async (ms) => { await new Promise((r) => setImmediate(r)); clock.t += ms; } };
        const stt = new FakeStt((n) => (n === 5 ? [{ kind: 'text', text: 'ciao' }, { kind: 'eager_end' }] : []));
        const r = await replayStream(() => Promise.resolve(stt), new Int16Array(160 * 10), 2, fakeClock);
        expect(stt.sent).toHaveLength(10);
        expect(stt.sent[0]).toBe(640); // 160 samples x2, 16-bit
        expect(r.events.map((e) => [e.kind, e.at])).toEqual([['text', 100], ['eager_end', 100]]);
        expect(r.events[0]?.words).toBe(true);
        expect(r.audioSeconds).toBe(1);
        expect(r.error).toBeNull();
    });

    it('assigns events to windows by arrival time', () => {
        const parts = splitByWindow([ev(100, 'eager_end'), ev(7100, 'turn_end')], [0, 7000]);
        expect(parts[0]?.map((e) => e.at)).toEqual([100]);
        expect(parts[1]?.map((e) => e.at)).toEqual([100]);
    });
});

describe('alignAndPair', () => {
    it('finds the clock offset and pairs the turns', () => {
        const base = 1_796_460_720_000;
        const live: LiveTurn[] = [3000, 15000, 40000].map((t, i) => ({ turn: i + 1, t0: base + t + 20, vadToEagerMs: 500, vadToEndMs: 1000, resumes: 1, lastWordMs: 300 }));
        const replay: ReplayPoint[] = [3000, 15000, 27000, 40000].map((t, i) => ({ seg: i, speechEndRecMs: t, lastEagerMs: 550, turnEndMs: 1050, resumes: 1, lastWordMs: 300 }));
        const { offsetMs, pairs } = alignAndPair(live, replay);
        expect(offsetMs).toBe(base + 20);
        expect(pairs.map((p) => [p.seg, p.turn])).toEqual([[0, 1], [1, 2], [3, 3]]);
    });

    it('reads the live turns of a call: end of speech, tratta 1, resumes, last words', () => {
        const callId = 'agent-1195-1';
        const events = [
            { type: 'stt_trace', ts: 900, callId, kind: 'text', chars: 6 },
            { type: 'stt_trace', ts: 1300, callId, kind: 'resume', chars: 0 },
            { type: 'stt_trace', ts: 1350, callId, kind: 'text', chars: 7 },
            { type: 'stt_trace', ts: 1360, callId, kind: 'text', chars: 1 },
            { type: 'turn_latency', ts: 2600, side: 'agent', callId, t0: 1000, t1: 2600, latencyMs: 1600 },
            { type: 'cascade_turn', ts: 2700, callId, turn: 1, startedOn: 'eager_end', eagerEndAt: 1600, turnEndAt: 2100, llmStartAt: 1600, llmFirstTextAt: 2000, ttsStartAt: 2150, ttsFirstAudioAt: 2590, speculativeDiscarded: 1, toolCalls: 0, toolMs: 0, cancelled: false, userChars: 13, agentChars: 40 },
        ] as unknown as MetricEvent[];
        expect(liveTurns(events, callId)).toEqual([{ turn: 1, t0: 1000, vadToEagerMs: 600, vadToEndMs: 1100, resumes: 1, lastWordMs: 350 }]);
    });
});
