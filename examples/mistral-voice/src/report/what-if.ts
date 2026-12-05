import { percentile } from '../metrics/stats.ts';
import type { TurnRow } from './turn-split.ts';

/**
 * Recomputes the agent-side latency of recorded cascade turns under a change, from their
 * measured stages (addendum 2 § 2.5). Times from the end of speech (t0 = 0):
 *
 * - eager end and turn end move by `eagerShiftMs` and `endShiftMs` (another turn detection);
 * - the model request starts at the eager end (or at the confirmation when the turn started on
 *   the end) and its first word comes `llmShiftMs` sooner (another model), never under 50 ms;
 * - the confirmation is turn end + `settleMs`;
 * - without speculative synthesis the audio is ready at max(first word, confirmation) + synthesis;
 *   with it, at max(first word + synthesis, confirmation);
 * - then the measured delay to the first frame written to 3CX.
 */

export interface WhatIf {
    eagerShiftMs: number;
    endShiftMs: number;
    llmShiftMs: number;
    speculativeTts: boolean;
    settleMs: number;
}

const MIN_TTFT_MS = 50;

/** null when the row lacks a stage. */
export function simulateTurn(r: TurnRow, w: WhatIf): number | null {
    if (r.endToLlmMs === null || r.llmTtftMs === null || r.ttsMs === null || r.audioToFrameMs === null) return null;
    const turnEnd = r.vadToEndMs + w.endShiftMs;
    const llmStartLive = r.vadToEndMs + r.endToLlmMs - r.llmTtftMs;
    const onEager = r.startedOn === 'eager_end' && r.vadToEagerMs !== null;
    const llmStart = llmStartLive + (onEager ? w.eagerShiftMs : w.endShiftMs);
    const firstWord = llmStart + Math.max(MIN_TTFT_MS, r.llmTtftMs + w.llmShiftMs);
    const confirm = turnEnd + w.settleMs;
    const ready = w.speculativeTts ? Math.max(firstWord + r.ttsMs, confirm) : Math.max(firstWord, confirm) + r.ttsMs;
    return ready + r.audioToFrameMs;
}

export function simulate(rows: readonly TurnRow[], w: WhatIf): { p50: number | null; p95: number | null; n: number } {
    const v = rows.map((r) => simulateTurn(r, w)).filter((x): x is number => x !== null);
    return { p50: percentile(v, 50), p95: percentile(v, 95), n: v.length };
}
