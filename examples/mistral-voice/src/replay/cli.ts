import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { createSttConnector } from '../engine/cascade/mistral-adapters.ts';
import { PocError, errorMessage } from '../errors.ts';
import type { MetricEvent } from '../metrics/events.ts';
import { percentile } from '../metrics/stats.ts';
import { parseAnyWav } from '../recording/analyze.ts';
import { parseJsonl } from '../report/aggregate.ts';
import { CALLS, fullGrid, parseConfigName } from './configs.ts';
import type { ReplayConfig } from './configs.ts';
import { alignAndPair, liveTurns } from './live-compare.ts';
import type { ReplayPoint } from './live-compare.ts';
import { replayStream, splitByWindow } from './runner.ts';
import { DEFAULT_WINDOW_OPTIONS, concatWindows, questionWindows } from './segments.ts';
import type { QuestionWindow } from './segments.ts';
import { STALL_MS, divergence, measureSegment, summarize, transcript } from './turn-metrics.ts';
import type { ConfigSummary, Divergence, SegmentRow, SpeechSpan, TimedEvent } from './turn-metrics.ts';

const USAGE = `Usage: yarn replay-turns [--calls L1,L2,...] [--configs 160-def,80-pronta,...|all] [--parallel 4]
                         [--reference 480-prud] [--dry-run] [--compare-live] [--from results/replay-....jsonl]

  Replays the caller channel of the 3CX recordings (recordings/, recordings/OLD) to realtime transcription
  at real speed, one connection per call and configuration, and measures turn taking (experiment E1).
  --calls       ${Object.keys(CALLS).join(',')} (default: all)
  --configs     <delay>-<def|pronta|prud>; all = the 12 of the grid (default 160-def)
  --reference   configuration whose transcript is the reference of the divergence (default: the slowest run)
  --dry-run     cut the segments and print audio length and cost, without connecting
  --compare-live  pair the replay of 160-def with the live turns of the same calls (results/*.jsonl)
  --from        recompute the tables from a previous run (no connection)
  --price       transcription price per minute, USD (default 0.008)
Transcripts stay in memory: files get only times, lengths and word-edit counts.`;

const SETTLES = [0, 50, 100] as const;

interface CallAudio {
    label: string;
    file: string;
    agentPrefix: string;
    windows: QuestionWindow[];
    samples: Int16Array;
    offsetsMs: number[];
}

function findRecording(dir: string, n: number): string {
    for (const sub of ['recordings', join('recordings', 'OLD')]) {
        const d = join(dir, sub);
        if (!existsSync(d)) continue;
        const hit = readdirSync(d).find((f) => f.endsWith('.wav') && f.includes(`(${n})`));
        if (hit !== undefined) return join(d, hit);
    }
    throw new PocError('config_invalid', `recording (${n}) not found in recordings/ or recordings/OLD`);
}

function loadCall(label: string, cwd: string, vad: typeof DEFAULT_WINDOW_OPTIONS.vad): CallAudio {
    const n = CALLS[label];
    if (n === undefined) throw new PocError('config_invalid', `unknown call ${label}`);
    const file = findRecording(cwd, n);
    const buf = readFileSync(file);
    const caller = parseAnyWav(buf, basename(file), 0);
    const agent = parseAnyWav(buf, basename(file), 1);
    if (caller.sampleRate !== 8000) throw new PocError('wav_invalid', `${label}: expected 8 kHz, got ${caller.sampleRate}`);
    const windows = questionWindows(caller, agent, { ...DEFAULT_WINDOW_OPTIONS, vad });
    const { samples, offsetsMs } = concatWindows(windows, caller.sampleRate);
    return { label, file, agentPrefix: `agent-${n + 1}-`, windows, samples, offsetsMs };
}

async function pool<T>(items: readonly T[], n: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const lanes = Array.from({ length: Math.min(n, items.length) }, async () => {
        while (next < items.length) {
            const item = items[next++] as T;
            await work(item);
        }
    });
    await Promise.all(lanes);
}

const r0 = (v: number | null): string => (v === null ? '—' : String(Math.round(v)));
const pp = (d: { p50: number | null; p95: number | null }): string => `${r0(d.p50)} / ${r0(d.p95)}`;
const pct = (a: number, b: number): string => (b === 0 ? '—' : `${a} (${((100 * a) / b).toFixed(0)}%)`);

function renderTables(summary: ConfigSummary[], price: number, reference: string): string {
    const main = summary.filter((s) => s.settleMs === 50);
    const lines = [
        `Valori in ms dalla fine del parlato (VAD dell'agente), p50 / p95. Attesa a fine turno 50 ms. Divergenza: parole diverse rispetto a \`${reference}\` (WER).`,
        '',
        '| Configurazione | Segmenti (con risposta) | Tratta 1: fine parlato → ultimo `eager_end` | Tratta 1 senza blocchi (blocchi) | → primo `eager_end` | → `turn.end` | `turn.resume` per turno (turni con resume) | Tagli prematuri | Parole dopo la conferma | Divergenza | Audio | Costo |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        ...main.map((s) => `| \`${s.config}\` | ${s.segments} (${s.answered}) | ${pp(s.lastEager)} | ${pp(s.lastEagerNoStall)} (${s.stalls}) | ${pp(s.firstEager)} | ${pp(s.turnEnd)} | ${s.resumesPerTurn === null ? '—' : s.resumesPerTurn.toFixed(2)} (${s.turnsWithResume}) | ${pct(s.prematureSegments, s.segments)} | ${pct(s.lateTextSegments, s.segments)} | ${s.wer === null ? '—' : `${(100 * s.wer).toFixed(1)}%`} | ${(s.audioS / 60).toFixed(1)} min | $${((s.audioS / 60) * price).toFixed(3)} |`),
        '',
        'Attesa a fine turno simulata (0 / 50 / 100 ms): tagli prematuri, segmenti con parole arrivate dopo la conferma, fine parlato → conferma p50.',
        '',
        '| Configurazione | Tagli 0 | Tagli 50 | Tagli 100 | Parole dopo 0 | Parole dopo 50 | Parole dopo 100 | Conferma p50 0 / 50 / 100 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    const configs = [...new Set(summary.map((s) => s.config))];
    for (const c of configs) {
        const by = (ms: number): ConfigSummary | undefined => summary.find((s) => s.config === c && s.settleMs === ms);
        const cell = (ms: number, pick: (s: ConfigSummary) => string): string => {
            const s = by(ms);
            return s === undefined ? '—' : pick(s);
        };
        lines.push(`| \`${c}\` | ${SETTLES.map((ms) => cell(ms, (s) => pct(s.prematureSegments, s.segments))).join(' | ')} | ${SETTLES.map((ms) => cell(ms, (s) => pct(s.lateTextSegments, s.segments))).join(' | ')} | ${SETTLES.map((ms) => cell(ms, (s) => r0(s.confirm.p50))).join(' / ')} |`);
    }
    return lines.join('\n');
}

interface Collected {
    windows: Map<string, { startS: number; speechEndMs: number; callerSpeech: SpeechSpan[]; durS: number }>;
    events: Map<string, TimedEvent[]>;
    wer: Map<string, Divergence>;
}

const key = (config: string, call: string, seg: number): string => `${config}|${call}|${seg}`;

function rowsOf(c: Collected, configs: readonly string[], calls: readonly string[]): SegmentRow[] {
    const rows: SegmentRow[] = [];
    for (const config of configs) {
        for (const call of calls) {
            for (let seg = 0; ; seg++) {
                const w = c.windows.get(`${call}|${seg}`);
                if (w === undefined) break;
                const ev = c.events.get(key(config, call, seg));
                if (ev === undefined) continue;
                for (const settleMs of SETTLES) {
                    rows.push({ config, call, seg, settleMs, measure: measureSegment(ev, { speechEndMs: w.speechEndMs, callerSpeech: w.callerSpeech, settleMs }), div: c.wer.get(key(config, call, seg)) ?? null, audioS: settleMs === 50 ? w.durS : 0 });
                }
            }
        }
    }
    // Audio counted once per segment (on the 50 ms row); copy it to the others for the per-row cost.
    for (const r of rows) if (r.settleMs !== 50) r.audioS = rows.find((x) => x.settleMs === 50 && x.config === r.config && x.call === r.call && x.seg === r.seg)?.audioS ?? 0;
    return rows;
}

function compareLive(c: Collected, calls: CallAudioLite[], cwd: string, config: string, perTurn = false): string {
    const detail: string[] = [];
    const dir = join(cwd, 'results');
    const events: MetricEvent[] = [];
    for (const f of readdirSync(dir).filter((x) => x.startsWith('agent-') && x.endsWith('.jsonl'))) events.push(...parseJsonl(readFileSync(join(dir, f), 'utf-8'), () => undefined));
    const lines = [
        `## Validazione: \`${config}\` rigiocata contro le stesse chiamate dal vivo`,
        '',
        'Coppie: fine del parlato del replay (VAD dell\'agente sulla registrazione) abbinata a `turn_latency.t0` dal vivo, con lo scarto d\'orologio che abbina più turni. Valori in ms.',
        '',
        '| Chiamata | Turni dal vivo | Abbinati | Scarto residuo p50 / max | Tratta 1 dal vivo p50 / p95 | Tratta 1 replay p50 / p95 | Differenza per turno p50 (replay − vivo) | `turn.resume` vivo / replay | Turni con resume vivo / replay | → `turn.end` vivo / replay p50 | Blocchi vivo / replay |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    const all: { lv: number[]; rv: number[]; d: number[]; lr: number; rr: number; lw: number; rw: number; le: number[]; re: number[]; n: number; ls: number; rs: number } = { lv: [], rv: [], d: [], lr: 0, rr: 0, lw: 0, rw: 0, le: [], re: [], n: 0, ls: 0, rs: 0 };
    for (const call of calls) {
        const id = [...new Set(events.filter((e): e is Extract<MetricEvent, { type: 'cascade_turn' }> => e.type === 'cascade_turn' && e.callId.startsWith(call.agentPrefix)).map((e) => e.callId))][0];
        if (id === undefined) {
            lines.push(`| ${call.label} | nessun cascade_turn per \`${call.agentPrefix}\` | | | | | | | | |`);
            continue;
        }
        const live = liveTurns(events, id);
        const points: ReplayPoint[] = [];
        for (let seg = 0; seg < call.windows; seg++) {
            const w = c.windows.get(`${call.label}|${seg}`);
            const ev = c.events.get(key(config, call.label, seg));
            if (w === undefined || ev === undefined) continue;
            const m = measureSegment(ev, { speechEndMs: w.speechEndMs, callerSpeech: w.callerSpeech, settleMs: 50 });
            if (!m.answered) continue;
            points.push({ seg, speechEndRecMs: w.startS * 1000 + w.speechEndMs, lastEagerMs: m.lastEagerMs, turnEndMs: m.turnEndMs, resumes: m.resumes, lastWordMs: m.lastWordMs });
        }
        const { pairs } = alignAndPair(live, points);
        const lv = pairs.map((p) => p.live.vadToEagerMs).filter((v): v is number => v !== null);
        const rv = pairs.map((p) => p.replay.lastEagerMs).filter((v): v is number => v !== null);
        const d = pairs.filter((p) => p.live.vadToEagerMs !== null && p.replay.lastEagerMs !== null).map((p) => (p.replay.lastEagerMs ?? 0) - (p.live.vadToEagerMs ?? 0));
        const lr = pairs.reduce((s, p) => s + (p.live.resumes ?? 0), 0);
        const rr = pairs.reduce((s, p) => s + p.replay.resumes, 0);
        const lw = pairs.filter((p) => (p.live.resumes ?? 0) > 0).length;
        const rw = pairs.filter((p) => p.replay.resumes > 0).length;
        const le = pairs.map((p) => p.live.vadToEndMs);
        const re = pairs.map((p) => p.replay.turnEndMs).filter((v): v is number => v !== null);
        const res = pairs.map((p) => Math.abs(p.residualMs));
        const ls = pairs.filter((p) => (p.live.lastWordMs ?? 0) > STALL_MS).length;
        const rs = pairs.filter((p) => (p.replay.lastWordMs ?? 0) > STALL_MS).length;
        if (perTurn) for (const p of pairs) detail.push(`| ${call.label} | ${p.seg} | ${p.turn} | ${r0(p.residualMs)} | ${r0(p.live.vadToEagerMs)} | ${r0(p.replay.lastEagerMs)} | ${p.live.resumes ?? '—'} | ${p.replay.resumes} | ${r0(p.live.vadToEndMs)} | ${r0(p.replay.turnEndMs)} | ${r0(p.live.lastWordMs)} | ${r0(p.replay.lastWordMs)} |`);
        lines.push(`| ${call.label} (\`${id}\`) | ${live.length} | ${pairs.length} | ${r0(percentile(res, 50))} / ${r0(res.length === 0 ? null : Math.max(...res))} | ${r0(percentile(lv, 50))} / ${r0(percentile(lv, 95))} | ${r0(percentile(rv, 50))} / ${r0(percentile(rv, 95))} | ${r0(percentile(d, 50))} | ${lr} / ${rr} | ${lw} / ${rw} | ${r0(percentile(le, 50))} / ${r0(percentile(re, 50))} | ${ls} / ${rs} |`);
        all.ls += ls; all.rs += rs;
        all.lv.push(...lv); all.rv.push(...rv); all.d.push(...d); all.lr += lr; all.rr += rr; all.lw += lw; all.rw += rw; all.le.push(...le); all.re.push(...re); all.n += pairs.length;
    }
    if (perTurn) lines.push('', '| Chiamata | Segmento | Turno dal vivo | Scarto | Tratta 1 vivo | Tratta 1 replay | resume vivo | resume replay | → `turn.end` vivo | → `turn.end` replay | Ultime parole vivo | Ultime parole replay |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...detail, '');
    lines.push(`| **Tutte** | | ${all.n} | | ${r0(percentile(all.lv, 50))} / ${r0(percentile(all.lv, 95))} | ${r0(percentile(all.rv, 50))} / ${r0(percentile(all.rv, 95))} | ${r0(percentile(all.d, 50))} | ${all.lr} / ${all.rr} | ${all.lw} / ${all.rw} | ${r0(percentile(all.le, 50))} / ${r0(percentile(all.re, 50))} | ${all.ls} / ${all.rs} |`);
    return lines.join('\n');
}

interface CallAudioLite {
    label: string;
    agentPrefix: string;
    windows: number;
}

function readPrevious(file: string): { c: Collected; configs: string[]; calls: CallAudioLite[]; reference: string | null } {
    const c: Collected = { windows: new Map(), events: new Map(), wer: new Map() };
    const configs = new Set<string>();
    const calls = new Map<string, CallAudioLite>();
    let reference: string | null = null;
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
        if (line.trim() === '') continue;
        const e = JSON.parse(line) as Record<string, unknown> & { type: string };
        if (e.type === 'replay_run') reference = (e['reference'] as string | null) ?? null;
        if (e.type === 'replay_window') {
            const call = e['call'] as string;
            const seg = e['seg'] as number;
            c.windows.set(`${call}|${seg}`, { startS: e['startS'] as number, speechEndMs: e['speechEndMs'] as number, callerSpeech: e['callerSpeech'] as SpeechSpan[], durS: (e['endS'] as number) - (e['startS'] as number) });
            const lite = calls.get(call) ?? { label: call, agentPrefix: e['agentPrefix'] as string, windows: 0 };
            lite.windows = Math.max(lite.windows, seg + 1);
            calls.set(call, lite);
        }
        if (e.type === 'replay_event') {
            const k = key(e['config'] as string, e['call'] as string, e['seg'] as number);
            configs.add(e['config'] as string);
            const list = c.events.get(k) ?? [];
            list.push({ at: e['at'] as number, kind: e['kind'] as TimedEvent['kind'], chars: e['chars'] as number, words: e['words'] as boolean | undefined });
            c.events.set(k, list);
        }
        if (e.type === 'replay_segment_done') {
            const k = key(e['config'] as string, e['call'] as string, e['seg'] as number);
            configs.add(e['config'] as string);
            if (!c.events.has(k)) c.events.set(k, []);
        }
        if (e.type === 'replay_wer') c.wer.set(key(e['config'] as string, e['call'] as string, e['seg'] as number), { edits: e['edits'] as number, refWords: e['refWords'] as number });
    }
    return { c, configs: [...configs], calls: [...calls.values()], reference };
}

async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            calls: { type: 'string' },
            configs: { type: 'string' },
            parallel: { type: 'string' },
            reference: { type: 'string' },
            'dry-run': { type: 'boolean' },
            'compare-live': { type: 'boolean' },
            turns: { type: 'boolean' },
            from: { type: 'string' },
            price: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const cwd = process.cwd();
    const price = values.price === undefined ? 0.008 : Number(values.price);

    if (values.from !== undefined) {
        const prev = readPrevious(resolve(cwd, values.from));
        const reference = values.reference ?? prev.reference ?? '—';
        console.log(renderTables(summarize(rowsOf(prev.c, prev.configs, prev.calls.map((x) => x.label))), price, reference));
        if (values['compare-live']) console.log(`\n${compareLive(prev.c, prev.calls, cwd, '160-def', values.turns === true)}`);
        return;
    }

    const config = loadConfig();
    const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
    const callLabels = values.calls === undefined ? Object.keys(CALLS) : list(values.calls);
    const configNames = values.configs === 'all' ? fullGrid() : values.configs === undefined ? ['160-def'] : list(values.configs);
    const configs: ReplayConfig[] = configNames.map(parseConfigName);
    const parallel = intOption(values.parallel, 'parallel', 4);
    const reference = values.reference ?? [...configs].sort((a, b) => b.delayMs - a.delayMs || (b.thresholds === 'prud' ? 1 : 0) - (a.thresholds === 'prud' ? 1 : 0))[0]?.name ?? '';
    const calls = callLabels.map((l) => loadCall(l, cwd, config.vad));
    const audioS = calls.reduce((s, c) => s + c.samples.length / 8000, 0);
    console.log(`Segmenti: ${calls.map((c) => `${c.label} ${c.windows.length}`).join(', ')} = ${calls.reduce((s, c) => s + c.windows.length, 0)}; audio ${(audioS / 60).toFixed(1)} min per configurazione.`);
    console.log(`Configurazioni: ${configNames.join(', ')} (${configs.length}); riferimento della divergenza: ${reference}.`);
    console.log(`Audio totale ${((audioS * configs.length) / 60).toFixed(1)} min, costo stimato $${(((audioS * configs.length) / 60) * price).toFixed(2)} (a $${price}/min); ${parallel} flussi, circa ${Math.ceil((audioS * configs.length) / parallel / 60)} min.`);
    if (values['dry-run']) return;

    const apiKey = requireSecret('MISTRAL_API_KEY');
    const dir = join(resolve(cwd, config.metrics.dir), 'replay'); // not read by report and analyze-turns
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `replay-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    const write = (o: Record<string, unknown>): void => appendFileSync(out, `${JSON.stringify(o)}\n`, 'utf-8');
    write({ type: 'replay_run', ts: Date.now(), configs: configNames, calls: callLabels, reference, server: config.mistral.server, model: config.cascade.stt.model, sampleRate: config.cascade.stt.sampleRate, settles: SETTLES });
    const c: Collected = { windows: new Map(), events: new Map(), wer: new Map() };
    for (const call of calls) {
        call.windows.forEach((w, seg) => {
            c.windows.set(`${call.label}|${seg}`, { startS: w.startS, speechEndMs: w.speechEndMs, callerSpeech: w.callerSpeech, durS: w.endS - w.startS });
            write({ type: 'replay_window', call: call.label, agentPrefix: call.agentPrefix, seg, startS: w.startS, endS: w.endS, turnStartS: w.turnStartS, turnEndS: w.turnEndS, clipped: w.clipped, speechEndMs: w.speechEndMs, callerSpeech: w.callerSpeech });
        });
    }
    const texts = new Map<string, string>(); // memory only
    // Configurations alternate in time: each one meets the same network and service conditions.
    const jobs = calls.flatMap((call) => configs.map((cfg) => ({ cfg, call })));
    let doneJobs = 0;
    await pool(jobs, parallel, async ({ cfg, call }) => {
        const connector = createSttConnector(apiKey, config.mistral.server, config.cascade.stt.model,
            { ...config.cascade.stt, targetStreamingDelayMs: cfg.delayMs, turnDetection: { ...cfg.turnDetection } }, config.mistral.stt.language);
        for (let attempt = 1; attempt <= 2; attempt++) {
            let result;
            try {
                result = await replayStream(connector, call.samples, config.cascade.stt.sampleRate / 8000);
            } catch (err) {
                result = { events: [], connectMs: 0, maxLateMs: 0, audioSeconds: null, error: `connect: ${errorMessage(err).slice(0, 300)}` };
            }
            write({ type: 'replay_job', ts: Date.now(), config: cfg.name, call: call.label, attempt, connectMs: Math.round(result.connectMs), maxLateMs: Math.round(result.maxLateMs), audioSeconds: result.audioSeconds, sentSeconds: call.samples.length / 8000, events: result.events.length, error: result.error });
            if (result.error !== null && attempt === 1) continue;
            const perWindow = splitByWindow(result.events, call.offsetsMs);
            perWindow.forEach((evs, seg) => {
                c.events.set(key(cfg.name, call.label, seg), evs);
                texts.set(key(cfg.name, call.label, seg), transcript(evs));
                for (const e of evs) write({ type: 'replay_event', config: cfg.name, call: call.label, seg, at: Math.round(e.at * 10) / 10, kind: e.kind, chars: e.chars, ...(e.kind === 'text' ? { words: e.words } : {}) });
                write({ type: 'replay_segment_done', config: cfg.name, call: call.label, seg });
            });
            break;
        }
        doneJobs++;
        console.log(`[${doneJobs}/${jobs.length}] ${cfg.name} ${call.label}`);
    });
    for (const cfg of configs) {
        if (cfg.name === reference) continue;
        for (const call of calls) {
            for (let seg = 0; seg < call.windows.length; seg++) {
                const ref = texts.get(key(reference, call.label, seg));
                const hyp = texts.get(key(cfg.name, call.label, seg));
                if (ref === undefined || hyp === undefined) continue;
                const d = divergence(ref, hyp);
                c.wer.set(key(cfg.name, call.label, seg), d);
                write({ type: 'replay_wer', config: cfg.name, call: call.label, seg, edits: d.edits, refWords: d.refWords });
            }
        }
    }
    texts.clear();
    const tables = renderTables(summarize(rowsOf(c, configNames, callLabels)), price, reference);
    console.log(`\n${tables}`);
    const lite = calls.map((x) => ({ label: x.label, agentPrefix: x.agentPrefix, windows: x.windows.length }));
    const live = values['compare-live'] && configNames.includes('160-def') ? `\n\n${compareLive(c, lite, cwd, '160-def')}` : '';
    if (live !== '') console.log(live);
    writeFileSync(out.replace(/\.jsonl$/, '.md'), `${tables}${live}\n`, 'utf-8');
    console.log(`\nwritten ${out}`);
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
