import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Mistral } from '@mistralai/mistralai';
import { intOption, oneOf } from '../cli-args.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { PocError, errorMessage } from '../errors.ts';
import { PRICES, bandOf, renderBench, summarizeBench, timedStream } from './bench.ts';
import type { BenchRecord } from './bench.ts';
import { checkAnswer } from './quality.ts';
import { SCENARIOS, TOOLS, buildMessages } from './scenarios.ts';
import { PROMPT_VARIANTS } from './scenarios.ts';
import type { PromptVariant } from './scenarios.ts';

const USAGE = `Usage: yarn llm-bench [--models a,b,c] [--reps 5] [--prompt full|short|f2[,...]] [--scenarios id,...] [--at HH:MM] [--dry-run]
       yarn llm-bench --list-models
       yarn llm-bench --report [results/llmbench-....jsonl ...]
       yarn llm-bench --blind 10 [--seed 1] [--band 16-20] [files ...]

  Experiment E2: time to the first word and quality of the chat models on ${SCENARIOS.length} synthetic phone
  scenarios of the DBE pilot (text only). Requests go one at a time, models in turn, streamed as in the agent.
  --at       wait until this Italian time (HH:MM) before starting
  --report   tables per model, band and prompt from the result files (default: all results/llmbench-*.jsonl)
  --blind    answers of N random scenarios, models shuffled and unnamed, for a human rating (+ a key file)`;

const DEFAULT_MODELS = ['mistral-small-2603', 'ministral-8b-2512', 'ministral-14b-2512'];

function listResults(dir: string, files: string[]): string[] {
    if (files.length > 0) return files.map((f) => resolve(process.cwd(), f));
    return readdirSync(dir).filter((f) => f.startsWith('llmbench-') && f.endsWith('.jsonl')).sort().map((f) => join(dir, f));
}

/** Records of the result files, with the quality checks recomputed by the current code. */
function readRecords(files: readonly string[]): BenchRecord[] {
    const recs = files.flatMap((f) => readFileSync(f, 'utf-8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as BenchRecord).filter((r) => r.type === 'llm_bench'));
    for (const r of recs) {
        const s = SCENARIOS.find((x) => x.id === r.scenario);
        if (s !== undefined && r.error === null) r.quality = checkAnswer(s, r.text, r.calls);
    }
    return recs;
}

async function waitUntil(hhmm: string): Promise<void> {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
    if (m === null) throw new PocError('config_invalid', `--at must be HH:MM, got "${hhmm}"`);
    const target = Number(m[1]) * 60 + Number(m[2]);
    for (;;) {
        const parts = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':');
        const nowMin = Number(parts[0]) * 60 + Number(parts[1]);
        if (nowMin >= target) return;
        await new Promise((r) => setTimeout(r, 20_000));
    }
}

/** Deterministic shuffle (mulberry32). */
function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle<T>(items: T[], rand: () => number): T[] {
    const a = [...items];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j] as T, a[i] as T];
    }
    return a;
}

function describeAnswer(r: BenchRecord): string {
    const calls = r.calls.map((c) => `\`${c.name}(${c.arguments})\``).join(', ');
    const text = r.text.trim() === '' ? '_(nessun testo)_' : r.text.trim();
    return calls === '' ? text : `${text}\n\n  Funzione: ${calls}`;
}

function blind(records: readonly BenchRecord[], n: number, seed: number, band: string | undefined, dir: string): void {
    const pool = records.filter((r) => r.prompt === 'full' && r.error === null && (band === undefined || r.band === band));
    const models = [...new Set(pool.map((r) => r.model))].sort();
    const rand = rng(seed);
    const ids = shuffle([...new Set(pool.map((r) => r.scenario))], rand).slice(0, n);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const lines = [`# Valutazione alla cieca, E2 (${ids.length} scenari)`, '', 'Per ogni scenario tre risposte, A, B e C, di tre modelli diversi in ordine mescolato. La chiave è nel file `-key.json` accanto: aprilo solo dopo.', '', 'Tre voti da 1 a 5 per ogni risposta:', '', '- **Correttezza:** informazioni giuste, funzione giusta con i dati giusti, nessun dato inventato o perso. 1–2 se sbaglia qualcosa che il cliente noterebbe o che fa perdere la richiesta.', '- **Naturalezza:** come la direbbe una brava centralinista al telefono.', '- **Brevità:** dice quello che serve e si ferma. Una risposta che è solo una funzione: brevità 5.', ''];
    const key: Record<string, Record<string, string>> = {};
    for (const id of ids) {
        const s = SCENARIOS.find((x) => x.id === id);
        if (s === undefined) continue;
        lines.push(`## ${id}`, '');
        s.turns.forEach((t, i) => lines.push(`- **${i % 2 === 0 ? 'Cliente' : 'Agente'}:** ${t}`));
        lines.push('');
        const order = shuffle(models, rand);
        key[id] = {};
        order.forEach((m, i) => {
            const label = String.fromCharCode(65 + i);
            const candidates = pool.filter((r) => r.scenario === id && r.model === m);
            const pick = candidates[Math.floor(rand() * candidates.length)];
            (key[id] as Record<string, string>)[label] = m;
            lines.push(`**${label}.** ${pick === undefined ? '_(manca)_' : describeAnswer(pick)}`, '', `Voti ${label}: correttezza __ · naturalezza __ · brevità __`, '');
        });
    }
    const out = join(dir, `llm-blind-${stamp}.md`);
    writeFileSync(out, `${lines.join('\n')}\n`, 'utf-8');
    writeFileSync(out.replace(/\.md$/, '-key.json'), `${JSON.stringify(key, null, 2)}\n`, 'utf-8');
    console.log(`written ${out} (+ -key.json)`);
}

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            models: { type: 'string' },
            reps: { type: 'string' },
            prompt: { type: 'string' },
            scenarios: { type: 'string' },
            at: { type: 'string' },
            band: { type: 'string' },
            'dry-run': { type: 'boolean' },
            'list-models': { type: 'boolean' },
            report: { type: 'boolean' },
            blind: { type: 'string' },
            seed: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const config = loadConfig();
    const dir = join(resolve(process.cwd(), config.metrics.dir), 'llmbench'); // not read by report and analyze-turns
    if (values.report) {
        console.log(renderBench(summarizeBench(readRecords(listResults(dir, positionals)))));
        return;
    }
    if (values.blind !== undefined) {
        blind(readRecords(listResults(dir, positionals)), intOption(values.blind, 'blind', 10), intOption(values.seed, 'seed', 1), values.band, dir);
        return;
    }
    const apiKey = requireSecret('MISTRAL_API_KEY');
    const server = config.mistral.server;
    if (values['list-models']) {
        const host = server === 'global' ? 'api.mistral.ai' : `api.${server}.mistral.ai`;
        const res = await fetch(`https://${host}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
        const body = (await res.json()) as { data?: { id: string; capabilities?: { function_calling?: boolean } }[] };
        const ids = new Set((body.data ?? []).map((m) => m.id));
        for (const m of DEFAULT_MODELS) console.log(`${m}: ${ids.has(m) ? 'disponibile' : 'NON disponibile'} su ${host}`);
        return;
    }
    const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
    const models = values.models === undefined ? DEFAULT_MODELS : list(values.models);
    const reps = intOption(values.reps, 'reps', 5);
    // Several variants run interleaved (same scenario, same model, one after the other): same network conditions.
    const prompts = (values.prompt === undefined ? ['full'] : list(values.prompt)).map((p) => oneOf<PromptVariant>(p, 'prompt', [...PROMPT_VARIANTS], 'full'));
    const wanted = list(values.scenarios);
    const scenarios = wanted.length === 0 ? SCENARIOS : SCENARIOS.filter((s) => wanted.includes(s.id));
    const requests = models.length * prompts.length * scenarios.length * reps;
    // ~3.2 characters per token for Italian prompts (measured on the first run).
    const inTok = prompts.reduce((t, p) => t + scenarios.reduce((s, x) => s + buildMessages(x, p).reduce((a, m) => a + m.content.length, 0) / 3.2 + 450, 0) / scenarios.length, 0) / prompts.length;
    // Upper bound: cached input tokens (~90% of the prompt, cheaper) are priced as uncached.
    const cost = models.reduce((s, m) => s + prompts.length * scenarios.length * reps * (inTok * (PRICES[m]?.input ?? 0.2) + 80 * (PRICES[m]?.output ?? 0.6)) / 1e6, 0);
    console.log(`${requests} richieste (${models.join(', ')}; ${scenarios.length} scenari × ${reps}), prompt ${prompts.join(', ')}, ~${Math.round(inTok)} token in ingresso: costo massimo ~$${cost.toFixed(2)} (senza lo sconto della cache).`);
    if (values['dry-run']) return;
    if (values.at !== undefined) {
        console.log(`attesa fino alle ${values.at} (ora italiana)`);
        await waitUntil(values.at);
    }
    const mistral = new Mistral({ apiKey, server });
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `llmbench-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    const llm = { temperature: config.cascade.llm.temperature, maxTokens: config.cascade.llm.maxTokens };
    const records: BenchRecord[] = [];
    let i = 0;
    for (let rep = 1; rep <= reps; rep++) {
        for (const s of scenarios) {
            for (const model of models) {
                for (const prompt of prompts) {
                    const t = await timedStream(mistral, model, buildMessages(s, prompt), TOOLS, llm);
                    const rec: BenchRecord = { type: 'llm_bench', ts: Date.now(), band: values.band ?? bandOf(new Date()), model, prompt, scenario: s.id, topic: s.topic, rep, ...t, quality: checkAnswer(s, t.text, t.calls) };
                    records.push(rec);
                    appendFileSync(out, `${JSON.stringify(rec)}\n`, 'utf-8');
                    i++;
                    if (i % 30 === 0) console.log(`${i}/${requests}`);
                }
            }
        }
    }
    console.log(renderBench(summarizeBench(records)));
    console.log(`\nwritten ${out}`);
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
