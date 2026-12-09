import { createMistralClient, settingsFromConfig } from '../bridge/mistral-session.ts';
import { sttLanguage } from '../config.ts';
import type { PocConfig } from '../config.ts';
import { CascadeEngine } from './cascade/cascade-engine.ts';
import { MistralLlmClient, cascadeModels, createSttConnector, createTtsConnector } from './cascade/mistral-adapters.ts';
import { ManagedSessionEngine } from './managed-session-engine.ts';
import type { VoiceEngine } from './voice-engine.ts';

const API_HOSTS: Record<PocConfig['mistral']['server'], string> = {
    global: 'api.mistral.ai',
    eu: 'api.eu.mistral.ai',
    us: 'api.us.mistral.ai',
};

/** Builds the engine selected by `engine` in config.yaml. */
export function createEngine(config: PocConfig, apiKey: string): VoiceEngine {
    const { server } = config.mistral;
    const mistral = createMistralClient(apiKey, server);
    if (config.engine === 'managed') {
        return new ManagedSessionEngine({ mistral, settings: settingsFromConfig(config.mistral) });
    }
    const models = cascadeModels(config);
    const { cascade } = config;
    return new CascadeEngine({
        stt: createSttConnector(apiKey, server, models.stt, cascade.stt, sttLanguage(config.mistral.stt.language)),
        tts: createTtsConnector(apiKey, server, models.tts, config.mistral.tts.voiceId, cascade.tts),
        llm: new MistralLlmClient(mistral, { model: models.llm, temperature: cascade.llm.temperature, maxTokens: cascade.llm.maxTokens }),
        defaultVoiceId: config.mistral.tts.voiceId,
        sttLanguage: sttLanguage(config.mistral.stt.language),
        settings: {
            instructions: config.mistral.instructions,
            welcomeMessage: config.mistral.welcomeMessage,
            allowInterruptions: config.mistral.allowInterruptions,
        },
        cascade,
        pricing: config.pricing,
        serverHost: API_HOSTS[server],
    });
}
