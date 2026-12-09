import type { Mistral } from '@mistralai/mistralai';
import type { ChatCompletionStreamRequest } from '@mistralai/mistralai/models/components/index.js';
import { ToolCallAccumulator } from '../engine/cascade/mistral-adapters.ts';
import type { ChatMessage, LlmToolCall, ToolSpec } from '../engine/cascade/ports.ts';
import { firstSentenceLength } from '../engine/cascade/text.ts';
import { errorMessage } from '../errors.ts';
import { percentile } from '../metrics/stats.ts';
import type { QualityResult } from './quality.ts';
import type { PromptVariant } from './scenarios.ts';

/**
 * One streamed chat request as the agent makes it (temperature 0.3, max 300 tokens, tools,
 * tool choice auto), timed from the call to the first word or the first function-call
 * fragment, and to the end of the stream.
 */

export interface Timed {
    ttftMs: number | null;
    firstKind: 'text' | 'tool' | null;
    totalMs: number;
    text: string;
    calls: LlmToolCall[];
    promptTokens: number | null;
    completionTokens: number | null;
    cachedTokens: number | null;
    firstSentenceChars: number | null;
    error: string | null;
}

export interface LlmOptions {
    temperature: number;
    maxTokens: number;
}

function toSdk(m: ChatMessage): ChatCompletionStreamRequest['messages'][number] {
    if (m.role === 'tool') return { role: 'tool', content: m.content, toolCallId: m.toolCallId, name: m.name };
    if (m.role === 'assistant') return { role: 'assistant', content: m.content };
    return { role: m.role, content: m.content };
}

export async function timedStream(mistral: Mistral, model: string, messages: readonly ChatMessage[], tools: readonly ToolSpec[], opts: LlmOptions, now: () => number = () => performance.now()): Promise<Timed> {
    const start = now();
    const out: Timed = { ttftMs: null, firstKind: null, totalMs: 0, text: '', calls: [], promptTokens: null, completionTokens: null, cachedTokens: null, firstSentenceChars: null, error: null };
    try {
        const request: ChatCompletionStreamRequest = {
            model,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens,
            messages: messages.map(toSdk),
            tools: tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
            toolChoice: 'auto',
        };
        const events = await mistral.chat.stream(request);
        const pending = new ToolCallAccumulator();
        for await (const event of events) {
            const chunk = event.data;
            for (const choice of chunk.choices) {
                const content = choice.delta.content;
                if (typeof content === 'string' && content !== '') {
                    if (out.ttftMs === null) {
                        out.ttftMs = now() - start;
                        out.firstKind = 'text';
                    }
                    out.text += content;
                }
                for (const call of choice.delta.toolCalls ?? []) {
                    if (out.ttftMs === null) {
                        out.ttftMs = now() - start;
                        out.firstKind = 'tool';
                    }
                    pending.add(call);
                }
            }
            if (chunk.usage !== undefined) {
                out.promptTokens = chunk.usage.promptTokens ?? null;
                out.completionTokens = chunk.usage.completionTokens ?? null;
                out.cachedTokens = chunk.usage.promptTokensDetails?.cachedTokens ?? null;
            }
        }
        out.calls = pending.take();
    } catch (err) {
        out.error = errorMessage(err).slice(0, 300);
    }
    out.totalMs = now() - start;
    out.firstSentenceChars = out.text.trim() === '' ? null : firstSentenceLength(out.text);
    return out;
}

/** USD per million tokens. Small 4: prices given by the user (addendum § 4.3); Ministral 3: mistral.ai/pricing, 2026-12-05. */
export const PRICES: Record<string, { input: number; output: number; cached: number | null }> = {
    'mistral-small-2603': { input: 0.15, output: 0.6, cached: null },
    'ministral-8b-2512': { input: 0.15, output: 0.15, cached: 0.015 },
    'ministral-14b-2512': { input: 0.2, output: 0.2, cached: 0.02 },
};

/** One request as recorded (synthetic scenario texts may be kept, in results/ only). */
export interface BenchRecord extends Timed {
    type: 'llm_bench';
    ts: number;
    band: string;
    model: string;
    prompt: PromptVariant;
    scenario: string;
    topic: string;
    rep: number;
    quality: QualityResult;
}

/** Italian time bands of the brief. */
export function bandOf(date: Date): string {
    const h = Number(new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', hour12: false }).format(date));
    if (h >= 7 && h < 12) return 'mattina';
    if (h >= 16 && h < 20) return '16-20';
    if (h >= 21 && h < 23) return '21-23';
    return `altro-${h}`;
}

export interface ModelSummary {
    model: string;
    band: string;
    prompt: string;
    n: number;
    errors: number;
    ttft: { p50: number | null; p95: number | null };
    /** Answers that start with words (what the caller waits for) and answers that start with a function call. */
    ttftText: { p50: number | null; p95: number | null; n: number };
    ttftTool: { p50: number | null; n: number };
    total: { p50: number | null; p95: number | null };
    under500: number;
    /** Share of passed checks among the applicable ones, per criterion. */
    quality: Record<keyof Omit<QualityResult, 'notes'>, { pass: number; of: number }>;
    promptTokens: number | null;
    completionTokens: number | null;
    cachedTokens: number | null;
    firstSentence: { p50: number | null };
    /** USD per 1000 turns (one request per turn, mean tokens). */
    costPer1000: number | null;
}

const CRITERIA = ['tool', 'noInvented', 'saysUnknown', 'asks', 'italian', 'firstSentenceUnder150', 'noHelpOffer'] as const;

export function summarizeBench(records: readonly BenchRecord[]): ModelSummary[] {
    const keys = [...new Set(records.map((r) => `${r.model}|${r.band}|${r.prompt}`))];
    return keys.map((k) => {
        const [model = '', band = '', prompt = ''] = k.split('|');
        const mine = records.filter((r) => r.model === model && r.band === band && r.prompt === prompt);
        const ok = mine.filter((r) => r.error === null);
        const ttfts = ok.map((r) => r.ttftMs).filter((v): v is number => v !== null);
        const totals = ok.map((r) => r.totalMs);
        const textFirst = ok.filter((r) => r.firstKind === 'text').map((r) => r.ttftMs).filter((v): v is number => v !== null);
        const toolFirst = ok.filter((r) => r.firstKind === 'tool').map((r) => r.ttftMs).filter((v): v is number => v !== null);
        const meanOf = (pick: (r: BenchRecord) => number | null): number | null => {
            const v = ok.map(pick).filter((x): x is number => x !== null);
            return v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;
        };
        const quality = Object.fromEntries(CRITERIA.map((c) => {
            const vals = ok.map((r) => r.quality[c]).filter((v): v is boolean => v !== null);
            return [c, { pass: vals.filter((v) => v).length, of: vals.length }];
        })) as ModelSummary['quality'];
        const pt = meanOf((r) => r.promptTokens);
        const ct = meanOf((r) => r.completionTokens);
        const cached = meanOf((r) => r.cachedTokens);
        const price = PRICES[model];
        const costPer1000 = price === undefined || pt === null || ct === null ? null
            : (1000 * ((pt - (cached ?? 0)) * price.input + (cached ?? 0) * (price.cached ?? price.input) + ct * price.output)) / 1e6;
        return {
            model, band, prompt, n: mine.length, errors: mine.length - ok.length,
            ttft: { p50: percentile(ttfts, 50), p95: percentile(ttfts, 95) },
            ttftText: { p50: percentile(textFirst, 50), p95: percentile(textFirst, 95), n: textFirst.length },
            ttftTool: { p50: percentile(toolFirst, 50), n: toolFirst.length },
            total: { p50: percentile(totals, 50), p95: percentile(totals, 95) },
            under500: ttfts.filter((v) => v < 500).length,
            quality, promptTokens: pt, completionTokens: ct, cachedTokens: cached,
            firstSentence: { p50: percentile(ok.map((r) => r.firstSentenceChars).filter((v): v is number => v !== null), 50) },
            costPer1000,
        };
    });
}

const r0 = (v: number | null): string => (v === null ? '—' : String(Math.round(v)));
const q = (x: { pass: number; of: number }): string => (x.of === 0 ? '—' : `${Math.round((100 * x.pass) / x.of)}% (${x.pass}/${x.of})`);

export function renderBench(summary: readonly ModelSummary[]): string {
    const lines = [
        '| Modello | Fascia | Prompt | Richieste (errori) | Prima parola p50 / p95 | < 500 ms | Risposte a voce: prima parola p50 / p95 (n) | Funzioni: primo frammento p50 (n) | Totale p50 / p95 | Funzione giusta | Niente inventato | Dice di non sapere | Chiede il dato | Italiano | 1ª frase < 150 | Niente offerte | Token in / out (cache) | 1ª frase p50 | $ per 1000 turni |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const s of summary) {
        lines.push(`| \`${s.model}\` | ${s.band} | ${s.prompt} | ${s.n} (${s.errors}) | ${r0(s.ttft.p50)} / ${r0(s.ttft.p95)} | ${s.n - s.errors === 0 ? '—' : `${Math.round((100 * s.under500) / (s.n - s.errors))}%`} | ${r0(s.ttftText.p50)} / ${r0(s.ttftText.p95)} (${s.ttftText.n}) | ${r0(s.ttftTool.p50)} (${s.ttftTool.n}) | ${r0(s.total.p50)} / ${r0(s.total.p95)} | ${q(s.quality.tool)} | ${q(s.quality.noInvented)} | ${q(s.quality.saysUnknown)} | ${q(s.quality.asks)} | ${q(s.quality.italian)} | ${q(s.quality.firstSentenceUnder150)} | ${q(s.quality.noHelpOffer)} | ${r0(s.promptTokens)} / ${r0(s.completionTokens)} (${s.cachedTokens === null ? '—' : r0(s.cachedTokens)}) | ${r0(s.firstSentence.p50)} | ${s.costPer1000 === null ? '—' : `$${s.costPer1000.toFixed(3)}`} |`);
    }
    return lines.join('\n');
}
