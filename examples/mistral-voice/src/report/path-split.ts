import type { BotRxTimingEvent, BotTurnEvent, HostInfoEvent, MetricEvent, TurnLatencyEvent } from '../metrics/events.ts';
import { distribution, runWindows } from './aggregate.ts';
import type { Distribution, RunWindow } from './aggregate.ts';

/**
 * Splits the bot-side latency of each turn into outbound path, agent and
 * return path, pairing bot and agent by call and by time:
 *
 * - outbound = agent end of speech (VAD) - bot t0 (last prompt frame sent), as asked;
 *   outboundSpeech = the same from the end of the prompt's speech (t0 minus the
 *   prompt's trailing silence), the figure to read;
 * - agent    = agent turn_latency (end of speech -> first audible frame written to 3CX);
 * - return   = bot t1 (first agent audio heard) - agent t1.
 *
 * outbound + agent + return = bot latency by construction: the sum checks the
 * pairing, not the clocks. The clocks are checked by the signs (a negative
 * outboundSpeech or return means the two processes do not share a reference) and
 * by the wall-clock offset each process reports in process_sample.
 */

export interface PathRow {
    botCallId: string;
    agentCallId: string;
    turn: number;
    prompt: string;
    outboundMs: number;
    outboundSpeechMs: number;
    agentMs: number;
    returnMs: number;
    botMs: number;
    /** outbound + agent + return - bot: 0 unless the pairing is wrong. */
    checkMs: number;
    rxLagMs: number | null;
}

export interface CallPairing {
    botCallId: string;
    agentCallId: string | null;
    /** callid: same 3CX call id on both legs; time: best overlap of the turns. */
    by: 'callid' | 'time' | 'none';
    botTurns: number;
    matched: number;
    rx: BotRxTimingEvent | null;
}

export interface PathSplit {
    run: RunWindow;
    rows: PathRow[];
    calls: CallPairing[];
    outbound: Distribution;
    outboundSpeech: Distribution;
    agent: Distribution;
    return: Distribution;
    bot: Distribution;
    /** Turns with a negative outboundSpeech or return (clock reference or pairing problem). */
    suspicious: number;
    botHost: HostInfoEvent | null;
    agentHost: HostInfoEvent | null;
    /**
     * Correction added to agent timestamps to put them on the bot's reference:
     * (agent wall - agent clock) - (bot wall - bot clock), from process_sample. Null when
     * either process did not report it (files before 2026-12-04).
     */
    clockCorrectionMs: number | null;
}

/** Window to look for the agent's end of speech around the bot's (ms). */
const OUTBOUND_MIN_MS = -300;
const RETURN_MIN_MS = -100;

function ofType<T extends MetricEvent['type']>(events: readonly MetricEvent[], type: T): Extract<MetricEvent, { type: T }>[] {
    return events.filter((e): e is Extract<MetricEvent, { type: T }> => e.type === type);
}

/** The 3CX call id the agent writes in its callId (`agent-<callid>-<participant>`). */
export function agentPbxCallId(callId: string): number | null {
    const m = /^agent-(\d+)-/.exec(callId);
    return m === null ? null : Number(m[1]);
}

function median(values: readonly number[]): number | null {
    return distribution(values).p50;
}

function lastBefore(hosts: readonly HostInfoEvent[], process: HostInfoEvent['process'], ts: number): HostInfoEvent | null {
    const own = hosts.filter((h) => h.process === process && h.ts <= ts).sort((a, b) => a.ts - b.ts);
    return own.at(-1) ?? null;
}

/** Bot turn and agent turn candidates: the agent's end of speech near the bot's, its answer before the bot heard it. */
function matchTurn(b: BotTurnEvent, agentTurns: readonly TurnLatencyEvent[], correction: number): TurnLatencyEvent | null {
    let best: TurnLatencyEvent | null = null;
    for (const a of agentTurns) {
        const t0 = a.t0 + correction;
        const t1 = a.t1 + correction;
        if (t0 - b.speechEndAt < OUTBOUND_MIN_MS || t0 > b.t1) continue;
        if (b.t1 - t1 < RETURN_MIN_MS) continue;
        if (best === null || Math.abs(t0 - b.speechEndAt) < Math.abs(best.t0 + correction - b.speechEndAt)) best = a;
    }
    return best;
}

export function splitPath(events: readonly MetricEvent[], runId: string): PathSplit | null {
    const run = runWindows(ofType(events, 'run_marker')).find((w) => w.runId === runId);
    if (run === undefined) return null;
    const inRun = (ts: number): boolean => ts >= run.start && ts <= run.end;
    const botTurns = ofType(events, 'bot_turn').filter((t) => t.runId === runId);
    const agentTurns = ofType(events, 'turn_latency').filter((t) => t.side === 'agent' && inRun(t.ts));
    const rxByCall = new Map(ofType(events, 'bot_rx_timing').filter((r) => r.runId === runId).map((r) => [r.callId, r]));
    const hosts = ofType(events, 'host_info');

    const samples = ofType(events, 'process_sample').filter((s) => inRun(s.ts) && s.wallMinusClockMs !== undefined);
    const skew = (p: 'agent' | 'bot'): number | null => median(samples.filter((s) => s.process === p).map((s) => s.wallMinusClockMs ?? 0));
    const agentSkew = skew('agent');
    const botSkew = skew('bot');
    const correction = agentSkew !== null && botSkew !== null ? agentSkew - botSkew : null;
    const corr = correction ?? 0;

    const agentByCall = new Map<string, TurnLatencyEvent[]>();
    for (const a of agentTurns) agentByCall.set(a.callId, [...(agentByCall.get(a.callId) ?? []), a]);
    const botByCall = new Map<string, BotTurnEvent[]>();
    for (const b of botTurns) botByCall.set(b.callId, [...(botByCall.get(b.callId) ?? []), b]);

    const rows: PathRow[] = [];
    const calls: CallPairing[] = [];
    const taken = new Set<string>();
    for (const [botCallId, turns] of [...botByCall.entries()].sort()) {
        const pbx = turns.find((t) => t.pbxCallId !== null)?.pbxCallId ?? null;
        let agentCallId: string | null = null;
        let by: CallPairing['by'] = 'none';
        if (pbx !== null) {
            agentCallId = [...agentByCall.keys()].find((id) => agentPbxCallId(id) === pbx) ?? null;
            if (agentCallId !== null) by = 'callid';
        }
        if (agentCallId === null) {
            // Fallback: the agent call whose turns match most of this bot call's turns.
            let bestScore = 0;
            for (const [id, list] of agentByCall) {
                if (taken.has(id)) continue;
                const score = turns.filter((b) => matchTurn(b, list, corr) !== null).length;
                if (score > bestScore) {
                    bestScore = score;
                    agentCallId = id;
                }
            }
            if (agentCallId !== null) by = 'time';
        }
        if (agentCallId !== null) taken.add(agentCallId);
        const list = agentCallId === null ? [] : (agentByCall.get(agentCallId) ?? []);
        let matched = 0;
        for (const b of turns) {
            const a = matchTurn(b, list, corr);
            if (a === null || agentCallId === null) continue;
            matched++;
            const t0a = a.t0 + corr;
            const t1a = a.t1 + corr;
            const outboundMs = t0a - b.t0;
            const agentMs = t1a - t0a;
            const returnMs = b.t1 - t1a;
            const botMs = b.t1 - b.t0;
            rows.push({
                botCallId,
                agentCallId,
                turn: b.turn,
                prompt: b.prompt,
                outboundMs: round1(outboundMs),
                outboundSpeechMs: round1(t0a - b.speechEndAt),
                agentMs: round1(agentMs),
                returnMs: round1(returnMs),
                botMs: round1(botMs),
                checkMs: round1(outboundMs + agentMs + returnMs - botMs),
                rxLagMs: b.rxLagMs,
            });
        }
        calls.push({ botCallId, agentCallId, by, botTurns: turns.length, matched, rx: rxByCall.get(botCallId) ?? null });
    }
    return {
        run,
        rows,
        calls,
        outbound: distribution(rows.map((r) => r.outboundMs)),
        outboundSpeech: distribution(rows.map((r) => r.outboundSpeechMs)),
        agent: distribution(rows.map((r) => r.agentMs)),
        return: distribution(rows.map((r) => r.returnMs)),
        bot: distribution(rows.map((r) => r.botMs)),
        suspicious: rows.filter((r) => r.outboundSpeechMs < 0 || r.returnMs < 0).length,
        botHost: lastBefore(hosts, 'bot', run.start),
        agentHost: lastBefore(hosts, 'agent', run.start),
        clockCorrectionMs: correction === null ? null : round1(correction),
    };
}

/** Runs that have bot_turn events (written by bots from 2026-12-04 on). */
export function runsWithBotTurns(events: readonly MetricEvent[]): string[] {
    const ids = new Set(ofType(events, 'bot_turn').map((t) => t.runId));
    return runWindows(ofType(events, 'run_marker')).filter((w) => ids.has(w.runId)).map((w) => w.runId);
}

function round1(v: number): number {
    return Math.round(v * 10) / 10;
}

// ---------------------------------------------------------------------------
// Markdown

const DASH = '—';

function ms(v: number | null): string {
    return v === null ? DASH : `${Math.round(v)}`;
}

function d(x: Distribution): string {
    return x.n === 0 ? DASH : `${ms(x.p50)} / ${ms(x.p95)} / ${ms(x.max)}`;
}

function hostLabel(h: HostInfoEvent | null): string {
    return h === null ? DASH : `${h.cpuModel}, ${h.cpus} CPU, ${h.totalMemMb} MB, ${h.platform}`;
}

function sameHost(a: HostInfoEvent | null, b: HostInfoEvent | null): string {
    if (a === null || b === null) return 'non noto';
    const same = a.cpuModel === b.cpuModel && a.cpus === b.cpus && a.totalMemMb === b.totalMemMb && a.platform === b.platform;
    return same ? 'sì (stessa CPU, RAM e sistema)' : 'no';
}

export function renderPathSplit(s: PathSplit): string {
    const iso = new Date(s.run.start).toISOString().replace('T', ' ').slice(0, 19);
    const lines = [
        `### Run ${s.run.runId}: ${s.run.calls} chiamate, inizio ${iso} UTC`,
        '',
        `- Host del bot: ${hostLabel(s.botHost)}`,
        `- Host dell'agente: ${hostLabel(s.agentHost)}`,
        `- Stesso host: ${sameHost(s.botHost, s.agentHost)}`,
        `- Correzione d'orologio agente → bot (da process_sample): ${s.clockCorrectionMs === null ? 'non disponibile' : `${s.clockCorrectionMs} ms`}`,
        `- Turni abbinati: ${s.rows.length}; turni con andata o ritorno negativi: ${s.suspicious}`,
        '',
        '| Tratto (ms) | p50 / p95 / max |',
        '| --- | --- |',
        `| Andata (fine parlato agente − t0 bot) | ${d(s.outbound)} |`,
        `| Andata dalla fine del parlato del prompt | ${d(s.outboundSpeech)} |`,
        `| Lato agente | ${d(s.agent)} |`,
        `| Ritorno (primo audio sentito dal bot − primo audio scritto dall'agente) | ${d(s.return)} |`,
        `| Lato bot | ${d(s.bot)} |`,
        '',
        '| Chiamata bot | Chiamata agente | Abbinata per | Turni abbinati | Andata p50 | Ritorno p50 / max | Lato bot p50 | Ritardo in ricezione p95 / max | Buchi ≥ 100 ms | Raffiche |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const c of s.calls) {
        const own = s.rows.filter((r) => r.botCallId === c.botCallId);
        const ret = distribution(own.map((r) => r.returnMs));
        const rx = c.rx === null ? `${DASH} | ${DASH} | ${DASH}` : `${ms(c.rx.lagP95Ms)} / ${ms(c.rx.lagMaxMs)} | ${c.rx.gaps} (max ${ms(c.rx.gapMaxMs)}) | ${c.rx.bursts} (max ${c.rx.burstMaxFrames} frame)`;
        lines.push(`| ${c.botCallId} | ${c.agentCallId ?? DASH} | ${c.by} | ${c.matched}/${c.botTurns} | ${ms(distribution(own.map((r) => r.outboundSpeechMs)).p50)} | ${ms(ret.p50)} / ${ms(ret.max)} | ${ms(distribution(own.map((r) => r.botMs)).p50)} | ${rx} |`);
    }
    const badCheck = s.rows.filter((r) => Math.abs(r.checkMs) > 1).length;
    lines.push('', `Controllo andata + agente + ritorno = lato bot: ${badCheck === 0 ? 'vale su tutti i turni' : `${badCheck} turni fuori`} (vale per costruzione se l'abbinamento è giusto).`, '');
    return lines.join('\n');
}

/** One row per turn, for a closer look (CSV). */
export function pathRowsCsv(s: PathSplit): string {
    const head = 'botCallId,agentCallId,turn,prompt,outboundMs,outboundSpeechMs,agentMs,returnMs,botMs,rxLagMs';
    return [head, ...s.rows.map((r) => [r.botCallId, r.agentCallId, r.turn, r.prompt, r.outboundMs, r.outboundSpeechMs, r.agentMs, r.returnMs, r.botMs, r.rxLagMs ?? ''].join(','))].join('\n');
}
