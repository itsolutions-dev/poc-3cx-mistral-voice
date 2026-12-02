import { Mistral } from '@mistralai/mistralai';
import type { AudioInterface, VoiceAgentInitRequest } from '@mistralai/mistralai/extra/voice-agents/index.js';
import type { PocConfig } from '../config.ts';

export type MistralServer = PocConfig['mistral']['server'];

export function createMistralClient(apiKey: string, server: MistralServer): Mistral {
    return new Mistral({ apiKey, server });
}

export interface SessionSettings {
    instructions: string;
    welcomeMessage?: string | undefined;
    llmModel?: string | undefined;
    tts: { voiceId: string; model?: string | undefined };
    stt: { language: string; model?: string | undefined };
    allowInterruptions: boolean;
}

export function settingsFromConfig(cfg: PocConfig['mistral']): SessionSettings {
    return {
        instructions: cfg.instructions,
        welcomeMessage: cfg.welcomeMessage,
        llmModel: cfg.llmModel,
        tts: cfg.tts,
        stt: cfg.stt,
        allowInterruptions: cfg.allowInterruptions,
    };
}

/** Builds the `client.audio.sessions.init()` request. No tools in phase 0. */
export function buildInitRequest(settings: SessionSettings, audioInterface: AudioInterface): VoiceAgentInitRequest {
    return {
        instructions: settings.instructions,
        welcomeMessage: settings.welcomeMessage,
        llm: settings.llmModel === undefined ? undefined : { model: settings.llmModel },
        tts: settings.tts.model === undefined
            ? { voiceId: settings.tts.voiceId }
            : { voiceId: settings.tts.voiceId, model: settings.tts.model },
        stt: settings.stt.model === undefined
            ? { language: settings.stt.language }
            : { language: settings.stt.language, model: settings.stt.model },
        turn: { allowInterruptions: settings.allowInterruptions },
        audioInterface,
    };
}

/** Host of the media server the session was assigned to (data residency check). */
export function serverHost(serverUrl: string): string {
    try {
        return new URL(serverUrl).host;
    } catch {
        return 'invalid-url';
    }
}
