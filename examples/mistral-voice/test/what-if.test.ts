import { describe, expect, it } from 'vitest';
import type { TurnRow } from '../src/report/turn-split.ts';
import { simulate, simulateTurn } from '../src/report/what-if.ts';

// End of speech at 0: eager 600, turn.end 1100, request at 600, first word at 1350 (ttft 750),
// synthesis 600 ms, 10 ms to 3CX. Today: max(1350, 1150) + 600 + 10 = 1960.
const row: TurnRow = {
    callId: 'agent-1', turn: 1, latencyMs: 1960, vadToEagerMs: 600, eagerToEndMs: 500, vadToEndMs: 1100, endToLlmMs: 250, llmTtftMs: 750,
    llmToAudioMs: 600, ttsMs: 600, audioToFrameMs: 10, endToAudioMs: 850, startedOn: 'eager_end', userChars: 30, agentChars: 60,
    firstSentenceChars: 40, discarded: 1, discardedResume: 1, discardedText: 0, sttResumes: 1, speculativeTts: false,
    audioReadyBeforeConfirm: false, specTtsSavedMs: 0, specTtsDiscarded: 0, ttsReopened: 0, toolCalls: 0, cancelled: false,
    language: null, replyLanguage: null, languageSwitch: null, voiceSwitch: null,
};
const base = { eagerShiftMs: 0, endShiftMs: 0, llmShiftMs: 0, speculativeTts: false, settleMs: 50 };

describe('what-if', () => {
    it('reproduces the measured turn with no change', () => {
        expect(simulateTurn(row, base)).toBe(1960);
    });

    it('speculative synthesis hides the synthesis only when the first word comes before the confirmation', () => {
        expect(simulateTurn(row, { ...base, speculativeTts: true })).toBe(1960);
        // First word at 1100, confirmation at 1150: audio at max(1700, 1150) + 10.
        expect(simulateTurn(row, { ...base, llmShiftMs: -250, speculativeTts: true })).toBe(1710);
        expect(simulateTurn(row, { ...base, llmShiftMs: -250 })).toBe(1760);
    });

    it('moves the request with the eager end and the confirmation with the turn end', () => {
        expect(simulateTurn(row, { ...base, eagerShiftMs: -200, endShiftMs: -200 })).toBe(1760);
        expect(simulateTurn(row, { ...base, endShiftMs: -200, llmShiftMs: -400 })).toBe(1560);
        expect(simulate([row, { ...row, ttsMs: null }], base)).toEqual({ p50: 1960, p95: 1960, n: 1 });
    });
});
