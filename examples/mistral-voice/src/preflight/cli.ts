import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { createMistralClient } from '../bridge/mistral-session.ts';
import { loadConfig, optionalSecret, requireSecret, sttLanguage } from '../config.ts';
import type { PocConfig } from '../config.ts';
import { cascadeModels } from '../engine/cascade/mistral-adapters.ts';
import { estimateLanguage } from '../engine/cascade/language.ts';
import type { ToolSpec } from '../engine/cascade/ports.ts';
import { PocError, errorMessage } from '../errors.ts';
import { readWav } from '../loadtest/wav.ts';
import { systemClock } from '../metrics/clock.ts';
import type { PreflightCheckEvent } from '../metrics/events.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { nearestRate, summarize, wordSimilarity } from './checks.ts';
import { MULTILINGUAL_PROMPTS } from './prompts.ts';
import { checkLlm, checkStt, checkTts, restSpeechWav, wavDetails } from './live.ts';
import type { CheckResult, Server } from './live.ts';

const USAGE = 'Usage: yarn preflight [--servers eu,global] [--rates 16000,8000] [--prompt orari.wav | --prompts a.wav,b.wav] '
    + '[--languages it,auto] [--stt-reps 1] [--chunk-ms 20] [--reps 3] [--voice <id>] [--only stt,tts,llm,tts_switch]';

/**
 * Checks the cascade endpoints without the PBX, at minimal cost: realtime
 * transcription (16 and 8 kHz, turn events), realtime speech (voice, PCM rate,
 * time to first audio), streamed chat completions (time to first token), on each
 * server. Results go to results/preflight-*.jsonl.
 *
 * Keys: MISTRAL_API_KEY (a user's key). MISTRAL_SA_API_KEY, optional: a
 * service-account key, checked on the same endpoints when given.
 */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            servers: { type: 'string' },
            rates: { type: 'string' },
            prompt: { type: 'string' },
            prompts: { type: 'string' },
            languages: { type: 'string' },
            'stt-reps': { type: 'string' },
            'chunk-ms': { type: 'string' },
            reps: { type: 'string' },
            voice: { type: 'string' },
            only: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const servers = parseList(values.servers ?? 'eu,global', ['eu', 'global', 'us'] as const, 'servers');
    const rates = parseList(values.rates ?? '16000,8000', ['16000', '8000'] as const, 'rates').map((r) => Number(r) as 8000 | 16000);
    const reps = intOption(values.reps, 'reps', 3);
    const only = new Set(parseList(values.only ?? 'stt,tts,llm', ['stt', 'tts', 'llm', 'tts_switch'] as const, 'only'));
    const config = loadConfig();
    const promptNames = (values.prompts ?? values.prompt ?? config.bot?.turnPrompts[0] ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '');
    if (promptNames.length === 0) throw new PocError('config_invalid', 'no --prompt and no bot.turnPrompts in config.yaml');
    const prompts = promptNames.map((name) => ({ name, samples: readWav(resolve(process.cwd(), config.bot?.promptsDir ?? './prompts', name)) }));
    // auto = language omitted (the model detects it).
    const languages = (values.languages ?? config.mistral.stt.language).split(',').map((l) => l.trim()).filter((l) => l !== '');
    switchVoice = values.voice ?? config.cascade.tts.voices['en'] ?? config.mistral.tts.voiceId;
    const stt: SttMatrix = { prompts, languages, reps: intOption(values['stt-reps'], 'stt-reps', 1), chunkMs: intOption(values['chunk-ms'], 'chunk-ms', 20), rows: [] };

    const keys: { key: PreflightCheckEvent['key']; apiKey: string | undefined }[] = [
        { key: 'user', apiKey: requireSecret('MISTRAL_API_KEY') },
        { key: 'service_account', apiKey: optionalSecret('MISTRAL_SA_API_KEY') },
    ];
    const recorder = new JsonlRecorder(config.metrics.dir, 'preflight');
    const models = cascadeModels(config);
    const record = (check: PreflightCheckEvent['check'], server: string, key: PreflightCheckEvent['key'], model: string, r: CheckResult, skipped = false): void => {
        const event: PreflightCheckEvent = { type: 'preflight_check', ts: systemClock.now(), check, server, key, model, ok: r.ok, details: r.details };
        if (skipped) event.skipped = true;
        if (r.errorStage !== undefined) event.errorStage = r.errorStage;
        if (r.errorMessage !== undefined) event.errorMessage = r.errorMessage;
        recorder.record(event);
        const status = skipped ? 'SKIP' : r.ok ? 'ok  ' : 'FAIL';
        console.log(`${status} ${check.padEnd(8)} ${server.padEnd(6)} ${key.padEnd(15)} ${r.errorMessage ?? ''}`);
        console.log(`     ${JSON.stringify(r.details)}`);
    };

    console.log(`preflight: only=${[...only].join(',')} servers=${servers.join(',')} rates=${rates.join(',')} prompts=${promptNames.join(',')} languages=${languages.join(',')} sttReps=${stt.reps} chunkMs=${stt.chunkMs} reps=${reps} -> ${recorder.path}`);
    for (const { key, apiKey } of keys) {
        if (apiKey === undefined) {
            record('stt', '-', key, models.stt, { ok: false, details: { reason: 'MISTRAL_SA_API_KEY not set' } }, true);
            continue;
        }
        for (const server of servers) await checkServer(config, apiKey, key, server, rates, stt, reps, only, record);
    }
    if (stt.rows.length > 0) printSttSummary(stt.rows);
    await recorder.close();
    console.log(`written ${recorder.path}`);
}

type Recorder = (check: PreflightCheckEvent['check'], server: string, key: PreflightCheckEvent['key'], model: string, r: CheckResult) => void;

interface SttMatrix {
    prompts: { name: string; samples: Int16Array }[];
    /** ISO codes or `auto`. */
    languages: string[];
    reps: number;
    chunkMs: number;
    rows: Record<string, number | string | boolean | null>[];
}

async function checkServer(config: PocConfig, apiKey: string, key: PreflightCheckEvent['key'], server: Server, rates: (8000 | 16000)[], stt: SttMatrix, reps: number, only: ReadonlySet<string>, record: Recorder): Promise<void> {
    const models = cascadeModels(config);
    const clock = systemClock;

    // 1. Realtime transcription: each prompt, language setting and rate; transcripts compared in memory only.
    for (const prompt of only.has('stt') ? stt.prompts : []) {
        const spec = MULTILINGUAL_PROMPTS.find((p) => p.file === prompt.name);
        for (let rep = 1; rep <= stt.reps; rep++) {
            const texts = new Map<string, string>();
            for (const language of stt.languages) {
                for (const sampleRate of rates) {
                    const r = await checkStt({
                        apiKey, server, model: models.stt, sampleRate, language: sttLanguage(language), stt: config.cascade.stt,
                        prompt: prompt.samples, thresholdDbfs: config.vad.thresholdDbfs, trailingSilenceMs: 5_000, clock, chunkMs: stt.chunkMs,
                    });
                    const est = estimateLanguage(r.text, ['it', 'en']);
                    Object.assign(r.details, { prompt: prompt.name, rep, estimatedLanguage: est.language, estimatedWords: est.words });
                    if (spec !== undefined) Object.assign(r.details, { expectedLanguage: spec.language, wordSimilarityToReference: wordSimilarity(spec.text, r.text) });
                    if (r.ok) texts.set(`${language}/${sampleRate}`, r.text);
                    const rateRef = texts.get(`${language}/${rates[0] ?? 16000}`);
                    if (sampleRate !== rates[0] && rateRef !== undefined && r.ok) r.details[`wordSimilarityTo${rates[0]}`] = wordSimilarity(rateRef, r.text);
                    const itRef = texts.get(`it/${sampleRate}`);
                    if (language !== 'it' && itRef !== undefined && r.ok) r.details['wordSimilarityToFixedIt'] = wordSimilarity(itRef, r.text);
                    record('stt', server, key, models.stt, r);
                    stt.rows.push({ server, ok: r.ok, ...r.details });
                }
            }
        }
    }

    // 2. Realtime speech: PCM as the engine uses it, then WAV (realtime and REST) for the rate.
    if (only.has('tts')) await checkSpeech(config, apiKey, key, server, reps, record);
    // 2b. Voice change: first audio on a connection opened when needed vs one opened in advance.
    if (only.has('tts_switch')) await checkVoiceSwitch(config, apiKey, key, server, reps, record);
    // 3. Chat completions, streamed: time to first token; then one request with the fake tool.
    if (only.has('llm')) await checkChat(config, apiKey, key, server, reps, record);
}

async function checkSpeech(config: PocConfig, apiKey: string, key: PreflightCheckEvent['key'], server: Server, reps: number, record: Recorder): Promise<void> {
    const models = cascadeModels(config);
    const clock = systemClock;
    const text = config.mistral.welcomeMessage ?? 'Buongiorno, come posso aiutarla?';
    const voiceId = config.mistral.tts.voiceId;
    const base = { apiKey, server, model: models.tts, voiceId, streamingMode: config.cascade.tts.streamingMode, text, clock };
    const pcm = await checkTts({ ...base, responseFormat: 'pcm', reps });
    const wav = await checkTts({ ...base, responseFormat: 'wav', reps: 1 });
    const wavRate = typeof wav.details['wavSampleRate'] === 'number' ? wav.details['wavSampleRate'] : null;
    const wavMs = typeof wav.details['wavDurationMs'] === 'number' ? wav.details['wavDurationMs'] : null;
    let restMs: number | null = null;
    try {
        const rest = wavDetails(await restSpeechWav(createMistralClient(apiKey, server), models.tts, voiceId, text));
        for (const [k, v] of Object.entries(rest)) wav.details[`rest_${k}`] = v;
        restMs = typeof rest['wavDurationMs'] === 'number' ? rest['wavDurationMs'] : null;
    } catch (err) {
        wav.details['rest_error'] = errorMessage(err).slice(0, 200);
    }
    // Same text, different generations: the durations differ a little, so the estimate is approximate.
    const samples = typeof pcm.details['pcmFloat32Samples'] === 'number' ? pcm.details['pcmFloat32Samples'] : null;
    for (const [label, ms] of [['realtimeWav', wavMs], ['restWav', restMs]] as const) {
        if (samples !== null && ms !== null && ms > 0) {
            const estimate = Math.round(samples / (ms / 1000));
            pcm.details[`pcmRateFrom_${label}`] = estimate;
            pcm.details[`pcmNearestRateFrom_${label}`] = nearestRate(estimate);
        }
    }
    pcm.details['wavHeaderRate'] = wavRate;
    record('tts', server, key, models.tts, pcm);
    record('tts_wav', server, key, models.tts, wav);

}

/** Voice of the tts_switch check (--voice, else cascade.tts.voices.en, else the configured voice). */
let switchVoice = '';
/** Idle time of the connection opened in advance: about one caller turn. */
const PREOPEN_IDLE_MS = 2000;

/**
 * What a voice change costs the reply: a connection opened when the reply needs it (connect +
 * first generation) against one opened PREOPEN_IDLE_MS earlier (first generation only), on
 * a short English sentence. Alternated, `reps` times each.
 */
async function checkVoiceSwitch(config: PocConfig, apiKey: string, key: PreflightCheckEvent['key'], server: Server, reps: number, record: Recorder): Promise<void> {
    const models = cascadeModels(config);
    const base = { apiKey, server, model: models.tts, voiceId: switchVoice, streamingMode: config.cascade.tts.streamingMode, text: 'Certainly, our offices are open from nine to six.', clock: systemClock, responseFormat: 'pcm' as const, reps: 1 };
    for (let rep = 1; rep <= reps; rep++) {
        for (const idleBeforeMs of [0, PREOPEN_IDLE_MS]) {
            const r = await checkTts({ ...base, idleBeforeMs });
            const connect = typeof r.details['connectMs'] === 'number' ? r.details['connectMs'] : null;
            const first = typeof r.details['firstAudioMsFirstGen'] === 'number' ? r.details['firstAudioMsFirstGen'] : null;
            // What the reply waits for, from the moment it has text for the new voice.
            r.details['replyWaitMs'] = first === null ? null : idleBeforeMs > 0 ? first : Math.round(((connect ?? 0) + first) * 10) / 10;
            Object.assign(r.details, { rep, preopened: idleBeforeMs > 0, voice: switchVoice });
            record('tts_switch', server, key, models.tts, r);
        }
    }
}

async function checkChat(config: PocConfig, apiKey: string, key: PreflightCheckEvent['key'], server: Server, reps: number, record: Recorder): Promise<void> {
    const models = cascadeModels(config);
    const clock = systemClock;
    const mistral = createMistralClient(apiKey, server);
    const system = { role: 'system' as const, content: `${config.mistral.instructions}\n\n${config.cascade.llm.phoneStyle}` };
    const llmBase = { mistral, model: models.llm, temperature: config.cascade.llm.temperature, maxTokens: config.cascade.llm.maxTokens, clock };
    record('llm', server, key, models.llm, await checkLlm({ ...llmBase, messages: [system, { role: 'user', content: 'Buongiorno, a che ora aprite domani?' }], tools: [], reps }));
    const fake = config.cascade.fakeTool;
    const tool: ToolSpec = {
        name: fake.name,
        description: fake.description,
        parameters: { type: 'object', properties: { richiesta: { type: 'string', description: 'Cosa chiede il cliente' } }, required: [] },
    };
    record('llm_tool', server, key, models.llm, await checkLlm({ ...llmBase, messages: [system, { role: 'user', content: 'Mi dice gli orari e l\'indirizzo della filiale?' }], tools: [tool], reps: 1 }));
}

/** One line per prompt, language setting and rate: what docs/poc-0c-report.md tabulates. */
function printSttSummary(rows: SttMatrix['rows']): void {
    const groups = new Map<string, SttMatrix['rows']>();
    for (const r of rows) {
        const k = `${String(r['prompt'])}|${String(r['language'])}|${String(r['sampleRate'])}|${String(r['server'])}`;
        groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    const nums = (g: SttMatrix['rows'], f: string): number[] => g.map((r) => r[f]).filter((v): v is number => typeof v === 'number');
    const p50 = (g: SttMatrix['rows'], f: string): string => String(summarize(nums(g, f)).p50 ?? '-');
    const range = (g: SttMatrix['rows'], f: string): string => {
        const s = summarize(nums(g, f));
        return s.n === 0 ? '-' : `${s.min}–${s.max}`;
    };
    const mean = (g: SttMatrix['rows'], f: string): string => {
        const v = nums(g, f);
        return v.length === 0 ? '-' : (v.reduce((a, b) => a + b, 0) / v.length).toFixed(2);
    };
    console.log('\n| Prompt | Language | Rate | Server | ok | Similarity to text | Similarity to fixed it | Estimated language | First eager_end | Last eager_end | turn.end | turn.resume (mean) |');
    console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const [k, g] of groups) {
        const [prompt, language, rate, server] = k.split('|');
        const langs = new Map<string, number>();
        for (const r of g) langs.set(String(r['estimatedLanguage'] ?? '?'), (langs.get(String(r['estimatedLanguage'] ?? '?')) ?? 0) + 1);
        const est = [...langs].map(([l, n]) => `${l} ${n}/${g.length}`).join(', ');
        console.log(`| ${prompt} | ${language} | ${rate} | ${server} | ${g.filter((r) => r['ok'] === true).length}/${g.length} | ${mean(g, 'wordSimilarityToReference')} | ${mean(g, 'wordSimilarityToFixedIt')} | ${est} `
            + `| ${p50(g, 'speechEndToEagerEndMs')} (${range(g, 'speechEndToEagerEndMs')}) | ${p50(g, 'speechEndToLastEagerEndMs')} (${range(g, 'speechEndToLastEagerEndMs')}) `
            + `| ${p50(g, 'speechEndToTurnEndMs')} (${range(g, 'speechEndToTurnEndMs')}) | ${mean(g, 'resumes')} |`);
    }
}

function parseList<T extends string>(value: string, allowed: readonly T[], name: string): T[] {
    const items = value.split(',').map((s) => s.trim()).filter((s) => s !== '');
    for (const item of items) {
        if (!(allowed as readonly string[]).includes(item)) throw new PocError('config_invalid', `--${name}: "${item}" is not one of ${allowed.join(', ')}`);
    }
    return items as T[];
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
