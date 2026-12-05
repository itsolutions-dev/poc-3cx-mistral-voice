import type { MetricEvent } from '../metrics/events.ts';
import { percentile } from '../metrics/stats.ts';
import { splitTurns } from '../report/turn-split.ts';

/**
 * Validation of `yarn replay-turns`: the replayed questions of a recorded call against the
 * same turns measured live by the agent (`cascade_turn`, `turn_latency`, `stt_trace`).
 * The recording and the agent have no common clock: the offset is the one that pairs
 * the most ends of speech (replay VAD on the recording vs live `turn_latency.t0`).
 */

export interface LiveTurn {
    turn: number;
    /** End of speech, epoch ms (turn_latency.t0). */
    t0: number;
    vadToEagerMs: number | null;
    vadToEndMs: number;
    resumes: number | null;
    /** Last transcript text (2+ characters: stt_trace has no text) of the turn, ms after t0. */
    lastWordMs: number | null;
}

export function liveTurns(events: readonly MetricEvent[], callId: string): LiveTurn[] {
    const split = splitTurns(events, [callId]);
    const ends = new Map<number, number>();
    for (const e of events) if (e.type === 'cascade_turn' && e.callId === callId && e.turnEndAt !== null) ends.set(e.turn, e.turnEndAt);
    const texts = events.filter((e): e is Extract<MetricEvent, { type: 'stt_trace' }> => e.type === 'stt_trace' && e.callId === callId && e.kind === 'text' && e.chars >= 2);
    let previousEnd = Number.NEGATIVE_INFINITY;
    return split.rows.map((r) => {
        const end = ends.get(r.turn) ?? 0;
        const t0 = end - r.vadToEndMs;
        const last = texts.filter((e) => e.ts > previousEnd && e.ts <= end).at(-1);
        previousEnd = end;
        return { turn: r.turn, t0, vadToEagerMs: r.vadToEagerMs, vadToEndMs: r.vadToEndMs, resumes: r.sttResumes, lastWordMs: last === undefined ? null : last.ts - t0 };
    });
}

export interface ReplayPoint {
    seg: number;
    /** End of speech, ms from the start of the recording. */
    speechEndRecMs: number;
    lastEagerMs: number | null;
    turnEndMs: number | null;
    resumes: number;
    lastWordMs: number | null;
}

export interface Pair {
    seg: number;
    turn: number;
    /** Live t0 - (recording start + replay end of speech) - offset: how well the ends of speech agree. */
    residualMs: number;
    live: LiveTurn;
    replay: ReplayPoint;
}

const PAIR_TOLERANCE_MS = 250;

/** Offset (live epoch - recording ms) pairing the most points within the tolerance; then the pairs. */
export function alignAndPair(live: readonly LiveTurn[], replay: readonly ReplayPoint[], tolerance = PAIR_TOLERANCE_MS): { offsetMs: number | null; pairs: Pair[] } {
    let best: { offset: number; count: number; spread: number } | null = null;
    for (const l of live) {
        for (const r of replay) {
            const offset = l.t0 - r.speechEndRecMs;
            const residuals = replay.map((x) => Math.min(...live.map((y) => Math.abs(y.t0 - x.speechEndRecMs - offset)))).filter((d) => d <= tolerance);
            const spread = residuals.reduce((s, d) => s + d, 0);
            if (best === null || residuals.length > best.count || (residuals.length === best.count && spread < best.spread)) best = { offset, count: residuals.length, spread };
        }
    }
    if (best === null) return { offsetMs: null, pairs: [] };
    // Refine: median residual of the matched points.
    const pairsAt = (offset: number): Pair[] => {
        const used = new Set<number>();
        const pairs: Pair[] = [];
        for (const r of replay) {
            let match: LiveTurn | null = null;
            for (const l of live) {
                if (used.has(l.turn)) continue;
                const d = l.t0 - r.speechEndRecMs - offset;
                if (Math.abs(d) <= tolerance && (match === null || Math.abs(d) < Math.abs(match.t0 - r.speechEndRecMs - offset))) match = l;
            }
            if (match !== null) {
                used.add(match.turn);
                pairs.push({ seg: r.seg, turn: match.turn, residualMs: match.t0 - r.speechEndRecMs - offset, live: match, replay: r });
            }
        }
        return pairs;
    };
    const first = pairsAt(best.offset);
    const shift = percentile(first.map((p) => p.residualMs), 50) ?? 0;
    const offsetMs = best.offset + shift;
    return { offsetMs, pairs: pairsAt(offsetMs) };
}
