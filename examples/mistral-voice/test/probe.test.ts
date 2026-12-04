import { describe, expect, it } from 'vitest';
import type { CascadeProbeEvent } from '../src/metrics/events.ts';
import { classifyProbeError, runCascadeProbe } from '../src/probe/cascade.ts';
import { cascadeProbeSummary } from '../src/report/aggregate.ts';
import { cascadeProbeSection } from '../src/report/markdown.ts';

const clock = { now: () => 1_700_000_000_000 };
const models = { stt: 'voxtral-rt', llm: 'mistral-small-2603', tts: 'voxtral-tts' };

describe('classifyProbeError', () => {
    it.each([
        ['API error occurred: Status 503 Content-Type text/plain. Body: upstream connect error', 'stream', 'http_503'],
        ['Unexpected server response: 429', 'connect', 'http_429'],
        ['no speech.audio.done within 20 s (generation 1)', 'generate', 'timeout'],
        ['The operation was aborted due to timeout', 'stream', 'timeout'],
        ['speech connection closed', 'generate', 'server_closed'],
        ['WebSocket was closed before the connection was established', 'connect', 'server_closed'],
        ['fetch failed', 'stream', 'network'],
        ['no frame after 500 ms', 'stream', 'error'],
        ['gateway said 502', 'stream', 'http_502'],
        ['missing text or turn.end', 'events', 'no_text'],
    ])('%s -> %s', (message, stage, code) => {
        expect(classifyProbeError(message, stage, 0)).toBe(code);
    });

    it('a transcription with text but no turn.end', () => {
        expect(classifyProbeError('missing text or turn.end', 'events', 42)).toBe('no_turn_end');
    });
});

describe('runCascadeProbe', () => {
    it('records the three steps with their times, never the transcript', async () => {
        const events = await runCascadeProbe({
            round: 3,
            server: 'eu',
            models,
            clock,
            steps: {
                stt: () => Promise.resolve({ ok: true, text: 'segreto', details: { speechEndToTurnEndMs: 1100.4, connectMs: 210, textChars: 37 } } as never),
                llm: () => Promise.resolve({ ok: false, errorStage: 'stream', errorMessage: 'API error occurred: Status 503', details: {} }),
                tts: () => Promise.reject(new Error('speech connection closed')),
            },
        });
        expect(events.map((e) => [e.step, e.ok, e.ms, e.errorCode])).toEqual([
            ['stt', true, 1100.4, undefined],
            ['llm', false, null, 'http_503'],
            ['tts', false, null, 'server_closed'],
        ]);
        expect(events[0]).toMatchObject({ round: 3, server: 'eu', model: 'voxtral-rt', connectMs: 210, textChars: 37 });
        expect(JSON.stringify(events)).not.toContain('segreto');
        expect(events[2]?.errorStage).toBe('exception');
    });
});

describe('cascade probe report', () => {
    const ev = (ts: number, step: CascadeProbeEvent['step'], ok: boolean, ms: number | null, errorCode?: string): CascadeProbeEvent => ({
        type: 'cascade_probe', ts, server: 'eu', round: 0, step, model: 'm', ok, ms, ...(errorCode === undefined ? {} : { errorCode, errorMessage: `err ${errorCode}` }),
    });

    it('success per service, timings and errors with their time', () => {
        const events: CascadeProbeEvent[] = [];
        for (let r = 0; r < 4; r++) {
            const t = r * 300_000;
            events.push(ev(t, 'stt', true, 1000 + r * 100), ev(t + 1, 'llm', r !== 2, r !== 2 ? 500 : null, r !== 2 ? undefined : 'http_503'), ev(t + 2, 'tts', true, 400));
        }
        const s = cascadeProbeSummary(events);
        expect(s.rounds).toBe(4);
        expect(s.roundsAllOk).toBe(3);
        expect(s.steps.map((x) => [x.step, x.ok, x.probes])).toEqual([['stt', 4, 4], ['llm', 3, 4], ['tts', 4, 4]]);
        expect(s.steps[0]?.ms.p50).toBe(1100);
        expect(s.errors).toEqual([{ ts: 600_001, step: 'llm', code: 'http_503', message: 'err http_503' }]);
        const md = cascadeProbeSection(s);
        expect(md).toContain('75.00% (3/4)');
        expect(md).toContain('http_503');
        expect(cascadeProbeSection(cascadeProbeSummary([]))).toContain('Nessuna sonda');
    });
});
