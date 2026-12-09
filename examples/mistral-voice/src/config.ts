import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { PocError } from './errors.ts';

/**
 * Configuration: non-secret settings come from YAML, secrets only from
 * environment variables (never from the file).
 */

const appSchema = z.object({
    // YAML parses numeric client IDs as numbers; the SDK compares DNs with ===.
    appId: z.union([z.string(), z.number()]).transform(String),
});

const vadSchema = z.object({
    thresholdDbfs: z.number().max(0).default(-45),
    minSpeechMs: z.number().int().positive().default(100),
    hangoverMs: z.number().int().positive().default(300),
});

export const configSchema = z.object({
    pbxBase: z.url(),
    agent: appSchema,
    mistral: z.object({
        // SDK server keys: global = api.mistral.ai, eu = api.eu.mistral.ai, us = api.us.mistral.ai.
        server: z.enum(['global', 'eu', 'us']).default('eu'),
        instructions: z.string().min(1),
        welcomeMessage: z.string().optional(),
        llmModel: z.string().optional(),
        tts: z.object({
            voiceId: z.string().min(1),
            model: z.string().optional(),
        }),
        stt: z.object({
            language: z.string().default('it'),
            model: z.string().optional(),
        }).prefault({}),
        allowInterruptions: z.boolean().default(true),
    }),
    bridge: z.object({
        maxConcurrentCalls: z.number().int().positive().default(25),
        /** Writer buffer cap; above it the buffer is cleared before writing (counted as overflow). */
        maxOutputBufferMs: z.number().int().positive().default(500),
        /**
         * Agent frames below this RMS level count as silence. The Mistral mixer does not send
         * all-zero frames while the agent is silent but low-level noise, so "non-zero" is not "speaking".
         */
        outputSilenceDbfs: z.number().max(0).default(-45),
        /** Drop silent agent frames (after `agentSilenceGapMs` of silence): the 3CX writer generates its own silence. */
        dropSilentFrames: z.boolean().default(true),
        /** After a detected interruption, drop agent audio for this long unless the agent starts speaking again. 0 disables. */
        postInterruptMuteMs: z.number().int().min(0).default(0),
        /** >0: on a barge-in heard by the local VAD, clear the 3CX buffer and mute the agent for up to this long. */
        localBargeInMuteMs: z.number().int().min(0).default(0),
        /** Caller audio kept while Mistral is not consuming it yet (before the agent joins). Older audio is dropped. */
        maxInputBacklogMs: z.number().int().positive().default(200),
        /** How long after a barge-in we wait for the agent to go silent before giving up on the trial. */
        interruptionWindowMs: z.number().int().positive().default(3000),
        /** Agent output gap that counts as "agent went silent" for the interruption measurement. */
        agentSilenceGapMs: z.number().int().positive().default(400),
    }).prefault({}),
    vad: vadSchema.prefault({}),
    metrics: z.object({
        dir: z.string().default('./results'),
        sampleIntervalMs: z.number().int().positive().default(1000),
    }).prefault({}),
    bot: z.object({
        appId: z.union([z.string(), z.number()]).transform(String),
        /** Number dialled by the bot; defaults to the agent appId. */
        agentDestination: z.union([z.string(), z.number()]).transform(String).optional(),
        promptsDir: z.string().default('./prompts'),
        turnPrompts: z.array(z.string().min(1)).min(1),
        longAnswerPrompt: z.string().min(1),
        bargeInPrompt: z.string().min(1),
        answerTimeoutMs: z.number().int().positive().default(15_000),
        welcomeTimeoutMs: z.number().int().positive().default(15_000),
        /** Agent silence that marks the end of an agent turn. */
        agentEndSilenceMs: z.number().int().positive().default(900),
        maxAgentTurnMs: z.number().int().positive().default(60_000),
        bargeInDelayMinMs: z.number().int().positive().default(1500),
        bargeInDelayMaxMs: z.number().int().positive().default(3000),
        callSetupTimeoutMs: z.number().int().positive().default(20_000),
    }).optional(),
    probe: z.object({
        instructions: z.string().default('Sei un assistente di test. Rispondi brevemente.'),
        /** Spoken at join: its first audio frame proves the whole pipeline (LLM-free TTS path) works. */
        welcomeMessage: z.string().min(1).default('Pronto.'),
        agentReadyTimeoutMs: z.number().int().positive().default(15_000),
    }).prefault({}),
});

export type PocConfig = z.infer<typeof configSchema>;
export type BotConfig = NonNullable<PocConfig['bot']>;

export function parseConfig(raw: unknown): PocConfig {
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
        throw new PocError('config_invalid', `Invalid configuration: ${issues}`);
    }
    return parsed.data;
}

/** Reads `POC_CONFIG` or `./config.yaml` relative to the working directory. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): PocConfig {
    const path = resolve(process.cwd(), env['POC_CONFIG'] ?? 'config.yaml');
    let text: string;
    try {
        text = readFileSync(path, 'utf-8');
    } catch (err) {
        throw new PocError('config_invalid', `Cannot read configuration file ${path}`, { cause: err });
    }
    return parseConfig(load(text));
}

export type SecretName = 'MISTRAL_API_KEY' | 'TCX_AGENT_APP_SECRET' | 'TCX_BOT_APP_SECRET' | 'TCX_XAPI_APP_SECRET';

export function requireSecret(name: SecretName, env: NodeJS.ProcessEnv = process.env): string {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
        throw new PocError('config_missing_secret', `Environment variable ${name} is not set`);
    }
    return value;
}
