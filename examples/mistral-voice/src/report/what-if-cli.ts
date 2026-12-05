import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../errors.ts';
import type { MetricEvent } from '../metrics/events.ts';
import { parseJsonl } from './aggregate.ts';
import { selectCalls, splitTurns } from './turn-split.ts';
import { simulate } from './what-if.ts';
import type { WhatIf } from './what-if.ts';

const USAGE = `Usage: yarn what-if --call <prefix>[,...] [--eager=-150] [--end=-100] [--llm=-250] [--settle 50] [--in ./results]

  Agent side of recorded cascade turns recomputed with the eager end, the turn end and the model's
  first word moved by the given ms, with and without speculative synthesis (addendum 2 § 2.5).
  Write negative shifts as --eager=-150.`;

function num(v: string | undefined, name: string, fallback: number): number {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${v}"`);
    return n;
}

function main(): void {
    const { values } = parseArgs({ options: { call: { type: 'string' }, eager: { type: 'string' }, end: { type: 'string' }, llm: { type: 'string' }, settle: { type: 'string' }, in: { type: 'string' }, help: { type: 'boolean' } } });
    if (values.help || values.call === undefined) {
        console.log(USAGE);
        return;
    }
    const dir = resolve(process.cwd(), values.in ?? './results');
    const events: MetricEvent[] = [];
    for (const f of readdirSync(dir).filter((x) => x.startsWith('agent-') && x.endsWith('.jsonl'))) events.push(...parseJsonl(readFileSync(join(dir, f), 'utf-8'), () => undefined));
    const prefixes = values.call.split(',').map((s) => s.trim()).filter((s) => s !== '');
    const rows = splitTurns(events, selectCalls(events, prefixes)).rows;
    const base: WhatIf = { eagerShiftMs: 0, endShiftMs: 0, llmShiftMs: 0, speculativeTts: false, settleMs: num(values.settle, 'settle', 50) };
    const shifted: WhatIf = { ...base, eagerShiftMs: num(values.eager, 'eager', 0), endShiftMs: num(values.end, 'end', 0), llmShiftMs: num(values.llm, 'llm', 0) };
    const scenarios: [string, WhatIf][] = [
        ['Oggi (ricalcolato)', base],
        ['Oggi + sintesi speculativa', { ...base, speculativeTts: true }],
        ['Solo turno', { ...base, eagerShiftMs: shifted.eagerShiftMs, endShiftMs: shifted.endShiftMs }],
        ['Solo modello', { ...base, llmShiftMs: shifted.llmShiftMs }],
        ['Solo modello + sintesi speculativa', { ...base, llmShiftMs: shifted.llmShiftMs, speculativeTts: true }],
        ['Turno + modello', shifted],
        ['Turno + modello + sintesi speculativa', { ...shifted, speculativeTts: true }],
    ];
    console.log(`Turni: ${rows.length}. Spostamenti: eager ${shifted.eagerShiftMs} ms, turn.end ${shifted.endShiftMs} ms, prima parola ${shifted.llmShiftMs} ms.\n`);
    console.log('| Scenario [D] | Lato agente p50 | p95 |\n| --- | --- | --- |');
    const live = rows.map((r) => r.latencyMs);
    const sorted = [...live].sort((a, b) => a - b);
    const p = (q: number): number => sorted[Math.max(1, Math.ceil((q / 100) * sorted.length)) - 1] ?? 0;
    console.log(`| Misurato | ${Math.round(p(50))} | ${Math.round(p(95))} |`);
    for (const [name, w] of scenarios) {
        const s = simulate(rows, w);
        console.log(`| ${name} | ${s.p50 === null ? '—' : Math.round(s.p50)} | ${s.p95 === null ? '—' : Math.round(s.p95)} |`);
    }
}

try {
    main();
} catch (err) {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
}
