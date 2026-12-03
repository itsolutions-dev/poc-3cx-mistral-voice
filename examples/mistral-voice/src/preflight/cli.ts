import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { createMistralClient } from '../bridge/mistral-session.ts';
import { loadConfig, optionalSecret, requireSecret } from '../config.ts';
import type { PocConfig } from '../config.ts';
import { cascadeModels } from '../engine/cascade/mistral-adapters.ts';
import type { ToolSpec } from '../engine/cascade/ports.ts';
import { PocError, errorMessage } from '../errors.ts';
import { readWav } from '../loadtest/wav.ts';
import { systemClock } from '../metrics/clock.ts';
import type { PreflightCheckEvent } from '../metrics/events.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { nearestRate, wordSimilarity } from './checks.ts';
import { checkLlm, checkStt, checkTts, restSpeechWav, wavDetails } from './live.ts';
import type { CheckResult, Server } from './live.ts';

const USAGE = 'Usage: yarn preflight [--servers eu,global] [--rates 16000,8000] [--prompt orari.wav] [--reps 3] [--only stt,tts,llm]';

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
            reps: { type: 'string' },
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
    const only = new Set(parseList(values.only ?? 'stt,tts,llm', ['stt', 'tts', 'llm'] as const, 'only'));
    const config = loadConfig();
    const promptName = values.prompt ?? config.bot?.turnPrompts[0];
    if (promptName === undefined) throw new PocError('config_invalid', 'no --prompt and no bot.turnPrompts in config.yaml');
    const prompt = readWav(resolve(process.cwd(), config.bot?.promptsDir ?? './prompts', promptName));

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

    console.log(`preflight: only=${[...only].join(',')} servers=${servers.join(',')} rates=${rates.join(',')} prompt=${promptName} reps=${reps} -> ${recorder.path}`);
    for (const { key, apiKey } of keys) {
        if (apiKey === undefined) {
            record('stt', '-', key, models.stt, { ok: false, details: { reason: 'MISTRAL_SA_API_KEY not set' } }, true);
            continue;
        }
        for (const server of servers) await checkServer(config, apiKey, key, server, rates, prompt, reps, only, record);
    }
    await recorder.close();
    console.log(`written ${recorder.path}`);
}

type Recorder = (check: PreflightCheckEvent['check'], server: string, key: PreflightCheckEvent['key'], model: string, r: CheckResult) => void;

async function checkServer(config: PocConfig, apiKey: string, key: PreflightCheckEvent['key'], server: Server, rates: (8000 | 16000)[], prompt: Int16Array, reps: number, only: ReadonlySet<string>, record: Recorder): Promise<void> {
    const models = cascadeModels(config);
    const clock = systemClock;

    // 1. Realtime transcription at each rate; transcripts compared in memory only.
    const texts = new Map<number, string>();
    for (const sampleRate of only.has('stt') ? rates : []) {
        const r = await checkStt({
            apiKey, server, model: models.stt, sampleRate, language: config.mistral.stt.language, stt: config.cascade.stt,
            prompt, thresholdDbfs: config.vad.thresholdDbfs, trailingSilenceMs: 5_000, clock,
        });
        if (r.ok) texts.set(sampleRate, r.text);
        const reference = texts.get(rates[0] ?? 16000);
        if (sampleRate !== rates[0] && reference !== undefined && r.ok) r.details[`wordSimilarityTo${rates[0]}`] = wordSimilarity(reference, r.text);
        record('stt', server, key, models.stt, r);
    }

    // 2. Realtime speech: PCM as the engine uses it, then WAV (realtime and REST) for the rate.
    if (only.has('tts')) await checkSpeech(config, apiKey, key, server, reps, record);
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
