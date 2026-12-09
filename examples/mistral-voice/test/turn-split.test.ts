import { describe, expect, it } from 'vitest';
import type { CascadeTurnEvent, MetricEvent } from '../src/metrics/events.ts';
import { renderLanguageTurns, renderTurnSplit, selectCalls, splitTurns } from '../src/report/turn-split.ts';

function turn(callId: string, n: number, base: number, extra: Partial<CascadeTurnEvent> = {}): CascadeTurnEvent {
    // VAD end at base; eager +300; end +800; first word +1000; tts start +1000; first audio +1500.
    return {
        type: 'cascade_turn', ts: base + 3000, callId, turn: n, startedOn: 'eager_end',
        eagerEndAt: base + 300, turnEndAt: base + 800, llmStartAt: base + 300, llmFirstTextAt: base + 1000,
        ttsStartAt: base + 1000, ttsFirstAudioAt: base + 1500, speculativeDiscarded: 1, specDiscardedResume: 1, specDiscardedText: 0,
        toolCalls: 0, toolMs: 0, cancelled: false, userChars: 30, agentChars: 80, firstSentenceChars: 20, ...extra,
    };
}

function latency(callId: string, t0: number, t1: number): MetricEvent {
    return { type: 'turn_latency', ts: t1, side: 'agent', callId, t0, t1, latencyMs: t1 - t0 };
}

describe('analyze-turns', () => {
    it('splits the agent side into stages that add up, pairing each turn with its turn_latency', () => {
        const events: MetricEvent[] = [
            latency('agent-7-1', 500, 700), // an echo before the first turn: no cascade_turn
            turn('agent-7-1', 1, 10_000),
            latency('agent-7-1', 10_000, 11_520),
            { type: 'stt_trace', ts: 10_200, callId: 'agent-7-1', kind: 'eager_end', chars: 0 },
            { type: 'stt_trace', ts: 10_250, callId: 'agent-7-1', kind: 'resume', chars: 0 },
            turn('agent-7-1', 2, 20_000, { llmFirstTextAt: 20_700, ttsStartAt: 20_850, ttsFirstAudioAt: 21_300, speculativeTts: true, audioReleasedAt: 21_400, specTtsSavedMs: 0 }),
            latency('agent-7-1', 20_000, 21_410),
            turn('agent-8-2', 1, 30_000),
        ];
        expect(selectCalls(events, ['agent-7'])).toEqual(['agent-7-1']);
        const split = splitTurns(events, selectCalls(events, []));
        expect(split.rows).toHaveLength(2);
        const [a, b] = split.rows;
        expect(a).toMatchObject({ vadToEagerMs: 300, eagerToEndMs: 500, endToLlmMs: 200, llmToAudioMs: 500, audioToFrameMs: 20, llmTtftMs: 700, ttsMs: 500, sttResumes: 1 });
        const sum = (r: typeof a): number => (r?.vadToEagerMs ?? 0) + (r?.eagerToEndMs ?? 0) + (r?.endToLlmMs ?? 0) + (r?.llmToAudioMs ?? 0) + (r?.audioToFrameMs ?? 0);
        expect(sum(a)).toBe(a?.latencyMs);
        // Speculative: the audio is ready when released, not when received.
        expect(b).toMatchObject({ endToLlmMs: -100, llmToAudioMs: 700, audioToFrameMs: 10, endToAudioMs: 600, speculativeTts: true });
        expect(sum(b)).toBe(b?.latencyMs);
        const calls = split.calls;
        expect(calls.find((c) => c.callId === 'agent-7-1')).toMatchObject({ unpaired: 0, latencyWithoutTurn: 1 });
        expect(calls.find((c) => c.callId === 'agent-8-2')).toMatchObject({ unpaired: 1 });
        expect(split.discardedPerTurn).toBe(1);
        const md = renderTurnSplit(split, 'Prova', true);
        expect(md).toContain('| Lato agente (`turn_latency`) | 1410 / 1520 | 2 |');
        expect(md).toContain('| `agent-7-1` | 2 |');
    });

    it('lists the language and voice changes per turn (phase 0c)', () => {
        const events: MetricEvent[] = [
            turn('agent-9-1', 1, 10_000, { language: 'en', replyLanguage: 'en', voiceSwitched: true }),
            latency('agent-9-1', 10_000, 11_520),
            { type: 'language_switch', ts: 10_810, callId: 'agent-9-1', turn: 1, sinceCallStartMs: 9000, from: 'it', to: 'en', reason: 'long_turn' },
            { type: 'voice_switch', ts: 11_500, callId: 'agent-9-1', turn: 1, fromLanguage: 'it', toLanguage: 'en', preopened: true, connectMs: 600, waitMs: 0, confirmToFirstAudioMs: 700, ttsFirstAudioMs: 500 },
            turn('agent-9-1', 2, 20_000, { language: 'en', replyLanguage: 'it', voiceSwitched: false }),
            latency('agent-9-1', 20_000, 21_520),
        ];
        const split = splitTurns(events, ['agent-9-1']);
        expect(split.rows[0]).toMatchObject({ language: 'en', languageSwitch: 'long_turn', voiceSwitch: { preopened: true, waitMs: 0, connectMs: 600 } });
        expect(split.rows[1]).toMatchObject({ languageSwitch: null, voiceSwitch: null });
        const md = renderLanguageTurns(split, 'Prova');
        expect(md).toContain('| `agent-9-1` | 1 | en | en | long_turn | sì, 0, 600 | 1520 | 700 |');
        expect(md).toContain('non coincide con quella della conversazione: 1.');
    });
});
