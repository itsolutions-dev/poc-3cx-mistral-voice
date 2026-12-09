import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption, oneOf } from '../cli-args.ts';
import { loadConfig, requireSecret, sttLanguage } from '../config.ts';
import type { PocConfig } from '../config.ts';
import { PocError, errorMessage } from '../errors.ts';
import { createLogger } from '../log.ts';
import type { Logger } from '../log.ts';
import { readWav } from '../loadtest/wav.ts';
import { systemClock } from '../metrics/clock.ts';
import { hostInfo } from '../metrics/host-info.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { createMistralClient, settingsFromConfig } from '../bridge/mistral-session.ts';
import { cascadeModels } from '../engine/cascade/mistral-adapters.ts';
import { checkLlm, checkStt, checkTts } from '../preflight/live.ts';
import { runProbe } from './availability.ts';
import { PROBE_LLM_MAX_TOKENS, PROBE_LLM_QUESTION, PROBE_LLM_TIMEOUT_MS, PROBE_TTS_TEXT, runCascadeProbe } from './cascade.ts';

const USAGE = `Usage: yarn probe [--engine managed|cascade] [--interval 300] [--duration 86400] [--count N] [--prompt orari.wav]

  --engine  managed: voice session (phase 0); cascade: transcription + chat + speech (phase 0b).
            Default: engine in config.yaml.
  --prompt  cascade only: WAV sent to transcription (8 kHz mono, from bot.promptsDir); default bot.turnPrompts[0]`;

type Round = (round: number) => Promise<void>;

/** Periodic availability probe of Mistral on the configured server, in its own process. */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            engine: { type: 'string' },
            interval: { type: 'string' },
            duration: { type: 'string' },
            count: { type: 'string' },
            prompt: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const intervalSec = intOption(values.interval, 'interval', 300);
    const durationSec = intOption(values.duration, 'duration', 86_400);
    const count = intOption(values.count, 'count', Number.MAX_SAFE_INTEGER);

    const config = loadConfig();
    const engine = oneOf<'managed' | 'cascade'>(values.engine, 'engine', ['managed', 'cascade'], config.engine);
    const apiKey = requireSecret('MISTRAL_API_KEY');
    const log = createLogger({ name: 'mistral-voice-probe' });
    const recorder = new JsonlRecorder(config.metrics.dir, 'probe');
    recorder.record(hostInfo('probe', systemClock));
    const round = engine === 'managed' ? managedRound(config, apiKey, recorder, log) : cascadeRound(config, apiKey, values.prompt, recorder, log);

    let stop = false;
    let wake: (() => void) | null = null;
    const onSignal = (): void => {
        stop = true;
        wake?.();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const endAt = systemClock.now() + durationSec * 1000;
    log.info({ engine, server: config.mistral.server, intervalSec, durationSec, metrics: recorder.path }, 'availability probe starting');
    for (let i = 0; i < count && !stop && systemClock.now() < endAt; i++) {
        const started = systemClock.now();
        await round(i);
        const wait = Math.max(0, started + intervalSec * 1000 - systemClock.now());
        if (i + 1 < count && !stop) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, wait);
                wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            wake = null;
        }
    }
    await recorder.close();
}

function managedRound(config: PocConfig, apiKey: string, recorder: JsonlRecorder, log: Logger): Round {
    const mistral = createMistralClient(apiKey, config.mistral.server);
    const settings = {
        ...settingsFromConfig(config.mistral),
        instructions: config.probe.instructions,
        welcomeMessage: config.probe.welcomeMessage,
    };
    return async () => {
        const result = await runProbe({
            mistral,
            server: config.mistral.server,
            settings,
            agentReadyTimeoutMs: config.probe.agentReadyTimeoutMs,
            outputSilenceDbfs: config.bridge.outputSilenceDbfs,
            clock: systemClock,
        });
        recorder.record(result);
        log.info({ ok: result.ok, stage: result.errorStage, code: result.errorCode, host: result.serverHost, readyMs: result.agentReadyMs }, 'probe');
    };
}

/**
 * Cascade round: the preflight checks with the agent's models, voice, turn detection and
 * system prompt; the chat request is capped (only its first token is measured).
 */
function cascadeRound(config: PocConfig, apiKey: string, promptArg: string | undefined, recorder: JsonlRecorder, log: Logger): Round {
    const server = config.mistral.server;
    const models = cascadeModels(config);
    const promptName = promptArg ?? config.bot?.turnPrompts[0];
    if (promptName === undefined) throw new PocError('config_invalid', 'no --prompt and no bot.turnPrompts in config.yaml');
    const prompt = readWav(resolve(process.cwd(), config.bot?.promptsDir ?? './prompts', promptName));
    const mistral = createMistralClient(apiKey, server);
    const llm = config.cascade.llm;
    const system = { role: 'system' as const, content: `${config.mistral.instructions}\n\n${llm.phoneStyle} ${llm.limits}` };
    return async (i) => {
        const events = await runCascadeProbe({
            round: i,
            server,
            models,
            clock: systemClock,
            steps: {
                stt: () => checkStt({
                    apiKey, server, model: models.stt, sampleRate: config.cascade.stt.sampleRate === 8000 ? 8000 : 16000,
                    language: sttLanguage(config.mistral.stt.language), stt: config.cascade.stt, prompt,
                    thresholdDbfs: config.vad.thresholdDbfs, trailingSilenceMs: 5_000, clock: systemClock,
                }),
                llm: () => checkLlm({
                    mistral, model: models.llm, temperature: llm.temperature, maxTokens: PROBE_LLM_MAX_TOKENS,
                    messages: [system, { role: 'user', content: PROBE_LLM_QUESTION }], tools: [], reps: 1,
                    clock: systemClock, timeoutMs: PROBE_LLM_TIMEOUT_MS,
                }),
                tts: () => checkTts({
                    apiKey, server, model: models.tts, voiceId: config.mistral.tts.voiceId,
                    streamingMode: config.cascade.tts.streamingMode, responseFormat: 'pcm', text: PROBE_TTS_TEXT, reps: 1, clock: systemClock,
                }),
            },
        });
        for (const e of events) recorder.record(e);
        log.info(Object.fromEntries(events.map((e) => [e.step, e.ok ? Math.round(e.ms ?? -1) : e.errorCode])), 'cascade probe');
    };
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
