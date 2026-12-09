import type { CallUsageEvent, CascadeBargeInEvent, CascadeTurnEvent, MetricEvent, SttTraceEvent, TurnLatencyEvent } from '../metrics/events.ts';
import { distribution } from './aggregate.ts';
import type { Distribution } from './aggregate.ts';

/**
 * Splits the agent-side latency of each cascade turn (`turn_latency`: end of the
 * caller's speech by the agent's VAD -> first audible frame written to 3CX) into
 * the stages of the pipeline, from `cascade_turn`:
 *
 * - vadToEager  = last `turn.eager_end` - end of speech (VAD);
 * - eagerToEnd  = `turn.end` - last `turn.eager_end`;
 * - endToLlm    = first model word - `turn.end` (negative: the model answered before the end);
 * - llmToAudio  = first audio ready to play - first model word. Without speculative
 *   synthesis the audio is ready when it arrives; with it, when the turn is confirmed;
 * - audioToFrame = first frame written to 3CX - first audio ready to play.
 *
 * The five stages add up to the agent-side latency. A turn without an eager end has
 * vadToEager and eagerToEnd null; vadToEnd is always there.
 */

export interface TurnRow {
    callId: string;
    turn: number;
    latencyMs: number;
    vadToEagerMs: number | null;
    eagerToEndMs: number | null;
    vadToEndMs: number;
    endToLlmMs: number | null;
    /** Time to the first word from the request (the request starts at the eager end or at the end). */
    llmTtftMs: number | null;
    llmToAudioMs: number | null;
    /** First synthesized audio - first text sent to synthesis. */
    ttsMs: number | null;
    audioToFrameMs: number | null;
    /** `turn.end` -> first audio ready to play. */
    endToAudioMs: number | null;
    startedOn: CascadeTurnEvent['startedOn'];
    userChars: number;
    agentChars: number;
    firstSentenceChars: number | null;
    discarded: number;
    discardedResume: number | null;
    discardedText: number | null;
    /** `turn.resume` events in the caller's turn (stt_trace, when traced). */
    sttResumes: number | null;
    speculativeTts: boolean | null;
    audioReadyBeforeConfirm: boolean | null;
    specTtsSavedMs: number | null;
    specTtsDiscarded: number | null;
    ttsReopened: number | null;
    toolCalls: number;
    cancelled: boolean;
    /** Phase 0c, with more than one language: conversation language of the reply, null otherwise. */
    language: string | null;
    /** Language estimated on the reply text. */
    replyLanguage: string | null;
    /** The conversation language changed on this turn (language_switch reason). */
    languageSwitch: string | null;
    /** The voice changed for this reply: opened in advance, reply wait (voice_switch). */
    voiceSwitch: { preopened: boolean; waitMs: number | null; connectMs: number | null } | null;
}

export interface CallTurns {
    callId: string;
    rows: TurnRow[];
    /** cascade_turn events not paired with a turn_latency (cut before any audio, for instance). */
    unpaired: number;
    /** turn_latency events without a cascade_turn: echo of the agent, backchannels over it. */
    latencyWithoutTurn: number;
    bargeInsResumed: number;
    bargeInsCancelled: number;
    usage: CallUsageEvent | null;
}

export interface TurnSplit {
    calls: CallTurns[];
    rows: TurnRow[];
    latency: Distribution;
    vadToEager: Distribution;
    eagerToEnd: Distribution;
    vadToEnd: Distribution;
    endToLlm: Distribution;
    llmTtft: Distribution;
    llmToAudio: Distribution;
    tts: Distribution;
    audioToFrame: Distribution;
    endToAudio: Distribution;
    userChars: Distribution;
    firstSentenceChars: Distribution;
    discardedPerTurn: number | null;
    ttsReopened: number;
    ttsChars: number;
    ttsCharsDiscarded: number | null;
}

/** First audio written to 3CX this long before or after the audio was ready: same turn. */
const PAIR_BEFORE_MS = 50;
const PAIR_AFTER_MS = 800;

function ofType<T extends MetricEvent['type']>(events: readonly MetricEvent[], type: T): Extract<MetricEvent, { type: T }>[] {
    return events.filter((e): e is Extract<MetricEvent, { type: T }> => e.type === type);
}

/** When the reply's first audio could be played: released at confirmation (speculative) or received. */
export function audioReadyAt(t: CascadeTurnEvent): number | null {
    return t.audioReleasedAt ?? t.ttsFirstAudioAt;
}

function diff(a: number | null | undefined, b: number | null | undefined): number | null {
    return a === null || a === undefined || b === null || b === undefined ? null : a - b;
}

function present(values: readonly (number | null)[]): number[] {
    return values.filter((v): v is number => v !== null);
}

/** Calls whose callId starts with one of the prefixes; all calls with cascade turns if none given. */
export function selectCalls(events: readonly MetricEvent[], prefixes: readonly string[], window?: { start: number; end: number }): string[] {
    const ids = new Set<string>();
    for (const t of ofType(events, 'cascade_turn')) {
        if (window !== undefined && (t.ts < window.start || t.ts > window.end)) continue;
        if (prefixes.length === 0 || prefixes.some((p) => t.callId.startsWith(p))) ids.add(t.callId);
    }
    return [...ids].sort();
}

function sttResumesIn(traces: readonly SttTraceEvent[], from: number, to: number): number | null {
    if (traces.length === 0) return null;
    return traces.filter((e) => e.kind === 'resume' && e.ts > from && e.ts <= to).length;
}

function splitCall(callId: string, events: readonly MetricEvent[]): CallTurns {
    const mine = events.filter((e) => 'callId' in e && e.callId === callId);
    const turns = ofType(mine, 'cascade_turn').sort((a, b) => a.turn - b.turn);
    const latencies = ofType(mine, 'turn_latency').filter((l: TurnLatencyEvent) => l.side === 'agent');
    const traces = ofType(mine, 'stt_trace');
    const bargeIns = ofType(mine, 'cascade_barge_in');
    const switches = ofType(mine, 'language_switch');
    const voices = ofType(mine, 'voice_switch');
    const used = new Set<TurnLatencyEvent>();
    const rows: TurnRow[] = [];
    let unpaired = 0;
    let previousEnd = Number.NEGATIVE_INFINITY;
    for (const t of turns) {
        const ready = audioReadyAt(t);
        const turnEnd = t.turnEndAt;
        let best: TurnLatencyEvent | null = null;
        if (ready !== null && turnEnd !== null) {
            for (const l of latencies) {
                if (used.has(l) || l.t0 > turnEnd) continue;
                const d = l.t1 - ready;
                if (d < -PAIR_BEFORE_MS || d > PAIR_AFTER_MS) continue;
                if (best === null || Math.abs(d) < Math.abs(best.t1 - ready)) best = l;
            }
        }
        if (best === null || turnEnd === null) {
            unpaired++;
            if (turnEnd !== null) previousEnd = turnEnd;
            continue;
        }
        used.add(best);
        const eager = t.eagerEndAt;
        rows.push({
            callId,
            turn: t.turn,
            latencyMs: best.latencyMs,
            vadToEagerMs: diff(eager, best.t0),
            eagerToEndMs: diff(turnEnd, eager),
            vadToEndMs: turnEnd - best.t0,
            endToLlmMs: diff(t.llmFirstTextAt, turnEnd),
            llmTtftMs: diff(t.llmFirstTextAt, t.llmStartAt),
            llmToAudioMs: diff(ready, t.llmFirstTextAt),
            ttsMs: diff(t.ttsFirstAudioAt, t.ttsStartAt),
            audioToFrameMs: diff(best.t1, ready),
            endToAudioMs: diff(ready, turnEnd),
            startedOn: t.startedOn,
            userChars: t.userChars,
            agentChars: t.agentChars,
            firstSentenceChars: t.firstSentenceChars ?? null,
            discarded: t.speculativeDiscarded,
            discardedResume: t.specDiscardedResume ?? null,
            discardedText: t.specDiscardedText ?? null,
            sttResumes: sttResumesIn(traces, previousEnd, turnEnd),
            speculativeTts: t.speculativeTts ?? null,
            audioReadyBeforeConfirm: t.audioReadyBeforeConfirm ?? null,
            specTtsSavedMs: t.specTtsSavedMs ?? null,
            specTtsDiscarded: t.specTtsDiscarded ?? null,
            ttsReopened: t.ttsReopened ?? null,
            toolCalls: t.toolCalls,
            cancelled: t.cancelled,
            language: t.language ?? null,
            replyLanguage: t.replyLanguage ?? null,
            languageSwitch: switches.find((x) => x.turn === t.turn)?.reason ?? null,
            voiceSwitch: ((v) => (v === undefined ? null : { preopened: v.preopened, waitMs: v.waitMs, connectMs: v.connectMs }))(voices.find((x) => x.turn === t.turn)),
        });
        previousEnd = turnEnd;
    }
    const usage = ofType(mine, 'call_usage').at(-1) ?? null;
    return {
        callId,
        rows,
        unpaired,
        latencyWithoutTurn: latencies.length - used.size,
        bargeInsResumed: bargeIns.filter((b: CascadeBargeInEvent) => b.outcome === 'resumed').length,
        bargeInsCancelled: bargeIns.filter((b) => b.outcome === 'cancelled').length,
        usage,
    };
}

export function splitTurns(events: readonly MetricEvent[], callIds: readonly string[]): TurnSplit {
    const calls = callIds.map((id) => splitCall(id, events));
    const rows = calls.flatMap((c) => c.rows);
    const col = (pick: (r: TurnRow) => number | null): Distribution => distribution(present(rows.map(pick)));
    const usages = calls.map((c) => c.usage).filter((u): u is CallUsageEvent => u !== null);
    const discardedChars = usages.map((u) => u.ttsCharsDiscarded).filter((v): v is number => v !== undefined);
    return {
        calls,
        rows,
        latency: col((r) => r.latencyMs),
        vadToEager: col((r) => r.vadToEagerMs),
        eagerToEnd: col((r) => r.eagerToEndMs),
        vadToEnd: col((r) => r.vadToEndMs),
        endToLlm: col((r) => r.endToLlmMs),
        llmTtft: col((r) => r.llmTtftMs),
        llmToAudio: col((r) => r.llmToAudioMs),
        tts: col((r) => r.ttsMs),
        audioToFrame: col((r) => r.audioToFrameMs),
        endToAudio: col((r) => r.endToAudioMs),
        userChars: col((r) => r.userChars),
        firstSentenceChars: col((r) => r.firstSentenceChars),
        discardedPerTurn: rows.length === 0 ? null : rows.reduce((s, r) => s + r.discarded, 0) / rows.length,
        ttsReopened: usages.reduce((s, u) => s + (u.ttsReopened ?? 0), 0),
        ttsChars: usages.reduce((s, u) => s + u.ttsChars, 0),
        ttsCharsDiscarded: discardedChars.length === 0 ? null : discardedChars.reduce((s, v) => s + v, 0),
    };
}

const ms = (v: number | null): string => (v === null ? '—' : String(Math.round(v)));
const dist = (d: Distribution): string => (d.n === 0 ? '—' : `${ms(d.p50)} / ${ms(d.p95)}`);
const yesNo = (v: boolean | null): string => (v === null ? '—' : v ? 'sì' : 'no');

/**
 * Phase 0c: one row per turn with the conversation language, language and voice changes, and
 * the agent-side latency; then the latency of the replies right after a voice change.
 */
export function renderLanguageTurns(split: TurnSplit, title: string): string {
    const lines: string[] = [`## ${title}: lingue`, ''];
    lines.push('| Chiamata | Turno | Lingua | Lingua stimata della risposta | Cambio di lingua | Cambio di voce (anticipata, attesa, apertura ms) | Lato agente | `turn.end` → primo audio |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const r of split.rows) {
        const v = r.voiceSwitch === null ? '—' : `${r.voiceSwitch.preopened ? 'sì' : 'no'}, ${ms(r.voiceSwitch.waitMs)}, ${ms(r.voiceSwitch.connectMs)}`;
        lines.push(`| \`${r.callId}\` | ${r.turn} | ${r.language ?? '—'} | ${r.replyLanguage ?? '—'} | ${r.languageSwitch ?? '—'} | ${v} | ${ms(r.latencyMs)} | ${ms(r.endToAudioMs)} |`);
    }
    lines.push('');
    const after = split.rows.filter((r) => r.voiceSwitch !== null);
    const others = split.rows.filter((r) => r.voiceSwitch === null);
    lines.push(`Risposte dopo un cambio di voce: ${after.length}, lato agente p50 / p95 ${dist(distribution(after.map((r) => r.latencyMs)))}; `
        + `le altre: ${others.length}, ${dist(distribution(others.map((r) => r.latencyMs)))}. `
        + `Risposte la cui lingua stimata non coincide con quella della conversazione: ${split.rows.filter((r) => r.language !== null && r.replyLanguage !== null && r.replyLanguage !== r.language).length}.`, '');
    return lines.join('\n');
}

export function renderTurnSplit(split: TurnSplit, title: string, perTurn: boolean): string {
    const lines: string[] = [`## ${title}`, ''];
    lines.push(`Turni abbinati: ${split.rows.length}. Valori in ms, p50 / p95.`, '');
    lines.push('| Tratta | p50 / p95 | n |', '| --- | --- | --- |');
    const stage = (name: string, d: Distribution): void => {
        lines.push(`| ${name} | ${dist(d)} | ${d.n} |`);
    };
    stage('Lato agente (`turn_latency`)', split.latency);
    stage('Fine parlato (VAD) → ultimo `eager_end`', split.vadToEager);
    stage('`eager_end` → `turn.end`', split.eagerToEnd);
    stage('`turn.end` → prima parola del modello', split.endToLlm);
    stage('Prima parola → primo audio pronto', split.llmToAudio);
    stage('Primo audio pronto → primo frame a 3CX', split.audioToFrame);
    stage('Fine parlato (VAD) → `turn.end`', split.vadToEnd);
    stage('Modello: richiesta → prima parola', split.llmTtft);
    stage('Sintesi: primo testo → primo audio', split.tts);
    stage('`turn.end` → primo audio pronto', split.endToAudio);
    stage('Domanda (caratteri)', split.userChars);
    stage('Prima frase della risposta (caratteri)', split.firstSentenceChars);
    lines.push('');
    const per = split.discardedPerTurn === null ? '—' : split.discardedPerTurn.toFixed(2);
    lines.push(`Risposte anticipate scartate per turno: ${per}. Connessioni della sintesi riaperte: ${split.ttsReopened}. Caratteri sintetizzati: ${split.ttsChars}, di cui scartati: ${split.ttsCharsDiscarded ?? '—'}.`, '');
    lines.push('| Chiamata | Turni | Lato agente p50 / p95 | Non abbinati | Latenze senza turno | Pause riprese / annullate |', '| --- | --- | --- | --- | --- | --- |');
    for (const c of split.calls) {
        const d = distribution(c.rows.map((r) => r.latencyMs));
        lines.push(`| \`${c.callId}\` | ${c.rows.length} | ${dist(d)} | ${c.unpaired} | ${c.latencyWithoutTurn} | ${c.bargeInsResumed} / ${c.bargeInsCancelled} |`);
    }
    lines.push('');
    if (perTurn) {
        lines.push(
            '| Chiamata | Turno | Lato agente | VAD→eager | eager→end | end→parola | parola→audio | audio→3CX | Modello | Sintesi | Domanda | 1ª frase | Scartate (resume/testo) | `resume` | Sintesi anticipata | Pronto prima | Risparmio |',
            '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        );
        for (const r of split.rows) {
            lines.push(`| \`${r.callId}\` | ${r.turn} | ${ms(r.latencyMs)} | ${ms(r.vadToEagerMs)} | ${ms(r.eagerToEndMs)} | ${ms(r.endToLlmMs)} | ${ms(r.llmToAudioMs)} | ${ms(r.audioToFrameMs)} | ${ms(r.llmTtftMs)} | ${ms(r.ttsMs)} | ${r.userChars} | ${r.firstSentenceChars ?? '—'} | ${r.discarded} (${r.discardedResume ?? '—'}/${r.discardedText ?? '—'}) | ${r.sttResumes ?? '—'} | ${yesNo(r.speculativeTts)} | ${yesNo(r.audioReadyBeforeConfirm)} | ${ms(r.specTtsSavedMs)} |`);
        }
        lines.push('');
    }
    return lines.join('\n');
}
