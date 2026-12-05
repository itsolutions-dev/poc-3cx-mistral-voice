import type { SttEvent } from '../engine/cascade/ports.ts';
import { percentile } from '../metrics/stats.ts';

/**
 * `yarn replay-turns`, pure part: what the cascade engine would have done with the turn
 * events of one replayed question, and the measures of experiment E1.
 *
 * Times are ms on the segment's audio timeline (0 = first sample of the segment). An
 * event's time is when it arrived, with the audio sent in real time: the same clock as
 * the agent's `stt_trace`.
 */

export type ReplayKind = Exclude<SttEvent['kind'], 'error' | 'done'>;

export interface TimedEvent {
    at: number;
    kind: ReplayKind;
    /** Length of the text of a `text` event (0 otherwise). */
    chars: number;
    /** A `text` event with letters or digits (not only punctuation or spaces). */
    words?: boolean | undefined;
    /** Text of a `text` event: kept in memory only, never written. */
    text?: string;
}

export interface SpeechSpan {
    /** ms on the segment timeline. */
    start: number;
    end: number;
}

/** A caller turn as the engine would confirm it (turn.end + settle, not cancelled by a turn.start). */
export interface ConfirmedTurn {
    turnEndAt: number;
    confirmAt: number;
    /** Last eager end still valid at the confirmation (no resume after it), or null. */
    eagerAt: number | null;
    /** Confirmation of the previous turn (or -Infinity): the turn's events come after it. */
    previousConfirmAt: number;
    chars: number;
}

export interface SegmentMeasure {
    /** End of the caller's speech by the agent's measurement VAD (turn_latency.t0). */
    speechEndMs: number;
    /** The turn answering the question: the first confirmed turn ending after the speech end. */
    answered: boolean;
    firstEagerMs: number | null;
    lastEagerMs: number | null;
    turnEndMs: number | null;
    confirmMs: number | null;
    /** turn.resume events between the previous confirmation and the answered turn's end. */
    resumes: number;
    /** Confirmed turns followed by caller speech within the cut window: the agent would talk over the caller. */
    premature: number;
    /** Text events arriving after the last confirmation of the segment: words lost for this answer. */
    lateTextEvents: number;
    confirmed: number;
    /**
     * Last transcript words of the answered turn, ms after the speech end. Words more than
     * STALL_MS after the caller stopped mean the events were held back (delivery stall).
     */
    lastWordMs: number | null;
}

/** Words of a finished utterance arriving later than this: the stream stalled, not turn detection. */
export const STALL_MS = 1500;

export interface MeasureOptions {
    speechEndMs: number;
    /** Caller speech in the segment (analyze-recording VAD), for the premature cuts. */
    callerSpeech: readonly SpeechSpan[];
    settleMs: number;
    /** Caller speech starting this soon after a confirmed turn.end makes it a premature cut. */
    cutWindowMs?: number;
    /** An eager end this long before the speech end can already be the turn's first one. */
    eagerLeadMs?: number;
}

export const CUT_WINDOW_MS = 2000;
const EAGER_LEAD_MS = 300;

/**
 * Replays the engine's turn logic (cascade-engine onTurnEnd / onTurnStart / confirmTurn):
 * a `turn.end` is confirmed `settleMs` later unless a `turn.start` arrives first; with
 * settle 0 it is confirmed at once. A confirmation without words since the previous one
 * does not start an answer and is ignored. An eager end is forgotten on `turn.resume`.
 */
export function confirmTurns(events: readonly TimedEvent[], settleMs: number): ConfirmedTurn[] {
    const out: ConfirmedTurn[] = [];
    let pendingEnd: number | null = null;
    let eagerAt: number | null = null;
    let chars = 0;
    let previousConfirmAt = Number.NEGATIVE_INFINITY;
    const confirm = (turnEndAt: number): void => {
        const confirmAt = turnEndAt + settleMs;
        if (chars > 0) {
            out.push({ turnEndAt, confirmAt, eagerAt, previousConfirmAt, chars });
            previousConfirmAt = confirmAt;
        }
        chars = 0;
        eagerAt = null;
        pendingEnd = null;
    };
    const sorted = [...events].sort((a, b) => a.at - b.at);
    for (const e of sorted) {
        if (pendingEnd !== null && e.at >= pendingEnd + settleMs) confirm(pendingEnd);
        switch (e.kind) {
            case 'text':
                chars += e.chars;
                break;
            case 'eager_end':
                eagerAt = e.at;
                break;
            case 'resume':
                eagerAt = null;
                break;
            case 'turn_start':
                if (pendingEnd !== null) pendingEnd = null; // the caller goes on: not the end
                break;
            case 'turn_end':
                if (settleMs === 0) {
                    pendingEnd = e.at;
                    confirm(e.at);
                } else {
                    pendingEnd = e.at;
                }
                break;
        }
    }
    if (pendingEnd !== null) confirm(pendingEnd);
    return out;
}

export function measureSegment(events: readonly TimedEvent[], opts: MeasureOptions): SegmentMeasure {
    const cutWindow = opts.cutWindowMs ?? CUT_WINDOW_MS;
    const lead = opts.eagerLeadMs ?? EAGER_LEAD_MS;
    const turns = confirmTurns(events, opts.settleMs);
    const premature = turns.filter((t) => opts.callerSpeech.some((s) => (s.start > t.turnEndAt && s.start <= t.turnEndAt + cutWindow) || (s.start <= t.turnEndAt && s.end > t.turnEndAt))).length;
    const lastConfirm = turns.at(-1)?.confirmAt ?? Number.NEGATIVE_INFINITY;
    const lateTextEvents = events.filter((e) => e.kind === 'text' && e.words === true && e.at > lastConfirm && turns.length > 0).length;
    const answered = turns.find((t) => t.turnEndAt > opts.speechEndMs) ?? null;
    const base: SegmentMeasure = {
        speechEndMs: opts.speechEndMs, answered: answered !== null, firstEagerMs: null, lastEagerMs: null, turnEndMs: null, confirmMs: null,
        resumes: 0, premature, lateTextEvents, confirmed: turns.length, lastWordMs: null,
    };
    if (answered === null) return base;
    const inTurn = events.filter((e) => e.at > answered.previousConfirmAt && e.at <= answered.turnEndAt);
    const first = inTurn.find((e) => e.kind === 'eager_end' && e.at >= opts.speechEndMs - lead);
    const lastWord = inTurn.filter((e) => e.kind === 'text' && e.words === true).at(-1);
    return {
        ...base,
        firstEagerMs: first === undefined ? null : first.at - opts.speechEndMs,
        lastEagerMs: answered.eagerAt === null ? null : answered.eagerAt - opts.speechEndMs,
        turnEndMs: answered.turnEndAt - opts.speechEndMs,
        confirmMs: answered.confirmAt - opts.speechEndMs,
        resumes: inTurn.filter((e) => e.kind === 'resume').length,
        lastWordMs: lastWord === undefined ? null : lastWord.at - opts.speechEndMs,
    };
}

// ---------------------------------------------------------------------------
// Transcript divergence

export function normalizeWords(text: string): string[] {
    return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w !== '');
}

/** Word-level edit distance (substitutions, insertions, deletions). */
export function wordEdits(ref: readonly string[], hyp: readonly string[]): number {
    let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
    for (let i = 1; i <= ref.length; i++) {
        const cur = [i];
        for (let j = 1; j <= hyp.length; j++) {
            const sub = (prev[j - 1] ?? 0) + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
            cur.push(Math.min(sub, (prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1));
        }
        prev = cur;
    }
    return prev[hyp.length] ?? 0;
}

export interface Divergence {
    edits: number;
    refWords: number;
}

export function divergence(ref: string, hyp: string): Divergence {
    const r = normalizeWords(ref);
    return { edits: wordEdits(r, normalizeWords(hyp)), refWords: r.length };
}

/** Text of a segment's events, in order (memory only). */
export function transcript(events: readonly TimedEvent[]): string {
    return [...events].sort((a, b) => a.at - b.at).filter((e) => e.kind === 'text').map((e) => e.text ?? '').join('');
}

// ---------------------------------------------------------------------------
// Summary per configuration

export interface SegmentRow {
    config: string;
    call: string;
    seg: number;
    settleMs: number;
    measure: SegmentMeasure;
    /** Word edits against the reference configuration (null: reference itself or not computed). */
    div: Divergence | null;
    audioS: number;
}

export interface ConfigSummary {
    config: string;
    settleMs: number;
    segments: number;
    answered: number;
    lastEager: { p50: number | null; p95: number | null; n: number };
    /** Answered turns with a delivery stall (words later than STALL_MS), and tratta 1 without them. */
    stalls: number;
    lastEagerNoStall: { p50: number | null; p95: number | null };
    firstEager: { p50: number | null; p95: number | null };
    turnEnd: { p50: number | null; p95: number | null };
    confirm: { p50: number | null; p95: number | null };
    resumesPerTurn: number | null;
    turnsWithResume: number;
    prematureSegments: number;
    lateTextSegments: number;
    wer: number | null;
    audioS: number;
}

export function summarize(rows: readonly SegmentRow[]): ConfigSummary[] {
    const keys = [...new Set(rows.map((r) => `${r.config}\u0000${r.settleMs}`))];
    return keys.map((k) => {
        const [config = '', settle = '0'] = k.split('\u0000');
        const mine = rows.filter((r) => r.config === config && r.settleMs === Number(settle));
        const answered = mine.filter((r) => r.measure.answered);
        const vals = (pick: (m: SegmentMeasure) => number | null): number[] => answered.map((r) => pick(r.measure)).filter((v): v is number => v !== null);
        const pp = (v: number[]): { p50: number | null; p95: number | null } => ({ p50: percentile(v, 50), p95: percentile(v, 95) });
        const last = vals((m) => m.lastEagerMs);
        const stalled = (m: SegmentMeasure): boolean => m.lastWordMs !== null && m.lastWordMs > STALL_MS;
        const lastNoStall = answered.filter((r) => !stalled(r.measure)).map((r) => r.measure.lastEagerMs).filter((v): v is number => v !== null);
        const divs = mine.map((r) => r.div).filter((d): d is Divergence => d !== null);
        const refWords = divs.reduce((s, d) => s + d.refWords, 0);
        return {
            config,
            settleMs: Number(settle),
            segments: mine.length,
            answered: answered.length,
            lastEager: { ...pp(last), n: last.length },
            stalls: answered.filter((r) => stalled(r.measure)).length,
            lastEagerNoStall: pp(lastNoStall),
            firstEager: pp(vals((m) => m.firstEagerMs)),
            turnEnd: pp(vals((m) => m.turnEndMs)),
            confirm: pp(vals((m) => m.confirmMs)),
            resumesPerTurn: answered.length === 0 ? null : answered.reduce((s, r) => s + r.measure.resumes, 0) / answered.length,
            turnsWithResume: answered.filter((r) => r.measure.resumes > 0).length,
            prematureSegments: mine.filter((r) => r.measure.premature > 0).length,
            lateTextSegments: mine.filter((r) => r.measure.lateTextEvents > 0).length,
            wer: refWords === 0 ? null : divs.reduce((s, d) => s + d.edits, 0) / refWords,
            audioS: mine.reduce((s, r) => s + r.audioS, 0),
        };
    });
}
