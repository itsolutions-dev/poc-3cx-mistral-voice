import type { Mistral } from '@mistralai/mistralai';
import type { ChatCompletionStreamRequest, ToolCall } from '@mistralai/mistralai/models/components/index.js';
import { RealtimeSpeech, RealtimeTranscription, audioBytes } from '@mistralai/mistralai/extra/realtime/index.js';
import type { RealtimeConnection, RealtimeEvent, RealtimeSpeechConnection, RealtimeSpeechEvent } from '@mistralai/mistralai/extra/realtime/index.js';
import type { CascadeConfig, PocConfig } from '../../config.ts';
import type { ChatMessage, LlmClient, LlmDelta, LlmToolCall, SttConnector, SttEvent, SttStream, ToolSpec, TtsConnector, TtsEvent, TtsStream } from './ports.ts';

type Server = PocConfig['mistral']['server'];

export interface CascadeModels {
    stt: string;
    llm: string;
    tts: string;
}

/** Model names after the fallbacks to the managed-session settings. */
export function cascadeModels(config: PocConfig): CascadeModels {
    return {
        stt: config.cascade.stt.model,
        llm: config.cascade.llm.model ?? config.mistral.llmModel ?? 'mistral-small-latest',
        tts: config.cascade.tts.model ?? config.mistral.tts.model ?? 'voxtral-mini-tts-3',
    };
}

export function createSttConnector(apiKey: string, server: Server, model: string, cfg: CascadeConfig['stt'], language: string): SttConnector {
    const client = new RealtimeTranscription({ apiKey, server });
    const turnDetection = Object.fromEntries(Object.entries(cfg.turnDetection).filter(([, v]) => v !== undefined));
    return async () => {
        const connection = await client.connect(model, {
            audioFormat: { encoding: 'pcm_s16le', sampleRate: cfg.sampleRate },
            language,
            targetStreamingDelayMs: cfg.targetStreamingDelayMs,
            turnDetection,
        });
        return new MistralSttStream(connection);
    };
}

class MistralSttStream implements SttStream {
    private readonly connection: RealtimeConnection;

    constructor(connection: RealtimeConnection) {
        this.connection = connection;
    }

    sendAudio(pcm: Uint8Array): Promise<void> {
        return this.connection.sendAudio(pcm);
    }

    end(): Promise<void> {
        return this.connection.endAudio();
    }

    close(): Promise<void> {
        return this.connection.close();
    }

    async *events(): AsyncIterable<SttEvent> {
        for await (const event of this.connection.events()) {
            const mapped = mapSttEvent(event);
            if (mapped !== null) yield mapped;
        }
    }
}

/** Exported for tests. Events the engine does not use (session, language, segments) map to null. */
export function mapSttEvent(event: RealtimeEvent): SttEvent | null {
    const error = eventError(event);
    if (error !== null) return { kind: 'error', message: error };
    if ('raw' in event) return null; // unknown event type without an error
    switch (event.type) {
        case 'transcription.text.delta':
            return { kind: 'text', text: event.text };
        case 'turn.start':
            return { kind: 'turn_start' };
        case 'turn.eager_end':
            return { kind: 'eager_end' };
        case 'turn.resume':
            return { kind: 'resume' };
        case 'turn.end':
            return { kind: 'turn_end', reason: String(event.endReason) };
        case 'transcription.done':
            return { kind: 'done', audioSeconds: event.usage.promptAudioSeconds ?? null };
        default:
            return null;
    }
}

export function createTtsConnector(apiKey: string, server: Server, model: string, voiceId: string, cfg: CascadeConfig['tts']): TtsConnector {
    const client = new RealtimeSpeech({ apiKey, server });
    return async () => {
        const connection = await client.connect(model, {
            voiceId,
            responseFormat: 'pcm',
            streamingMode: cfg.streamingMode,
        });
        return new MistralTtsStream(connection);
    };
}

class MistralTtsStream implements TtsStream {
    private readonly connection: RealtimeSpeechConnection;

    constructor(connection: RealtimeSpeechConnection) {
        this.connection = connection;
    }

    sendText(text: string): Promise<void> {
        return this.connection.sendText(text);
    }

    flush(): Promise<void> {
        return this.connection.flush();
    }

    close(): Promise<void> {
        return this.connection.close();
    }

    async *events(): AsyncIterable<TtsEvent> {
        for await (const event of this.connection.events()) {
            const mapped = mapTtsEvent(event);
            if (mapped !== null) yield mapped;
        }
    }
}

/** Exported for tests. */
export function mapTtsEvent(event: RealtimeSpeechEvent): TtsEvent | null {
    const error = eventError(event);
    if (error !== null) return { kind: 'error', message: error };
    if ('raw' in event) return null; // unknown event type without an error
    switch (event.type) {
        case 'speech.audio.delta':
            return { kind: 'audio', pcm: audioBytes(event) };
        case 'speech.audio.done':
            return { kind: 'done' };
        default:
            return null;
    }
}

/**
 * Error text of a server `error` event ({ error: { message } }) or of an unknown
 * event that carries a parse or socket Error; null for any other event.
 */
function eventError(event: RealtimeEvent | RealtimeSpeechEvent): string | null {
    const error: unknown = (event as { error?: unknown }).error;
    if (error instanceof Error) return error.message;
    if (event.type === 'error' && typeof error === 'object' && error !== null) {
        const message: unknown = (error as { message?: unknown }).message;
        return typeof message === 'string' ? message : JSON.stringify(message);
    }
    return null;
}

export interface MistralLlmOptions {
    model: string;
    temperature: number;
    maxTokens: number;
}

export class MistralLlmClient implements LlmClient {
    private readonly mistral: Mistral;
    private readonly opts: MistralLlmOptions;

    constructor(mistral: Mistral, opts: MistralLlmOptions) {
        this.mistral = mistral;
        this.opts = opts;
    }

    async *stream(messages: readonly ChatMessage[], tools: readonly ToolSpec[], signal: AbortSignal): AsyncIterable<LlmDelta> {
        const request: ChatCompletionStreamRequest = {
            model: this.opts.model,
            temperature: this.opts.temperature,
            maxTokens: this.opts.maxTokens,
            messages: messages.map(toSdkMessage),
            ...(tools.length > 0
                ? { tools: tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } })), toolChoice: 'auto' as const }
                : {}),
        };
        const events = await this.mistral.chat.stream(request, { signal });
        const pending = new ToolCallAccumulator();
        for await (const event of events) {
            const chunk = event.data;
            for (const choice of chunk.choices) {
                const content = choice.delta.content;
                if (typeof content === 'string' && content !== '') yield { kind: 'text', text: content };
                for (const call of choice.delta.toolCalls ?? []) pending.add(call);
            }
            if (chunk.usage !== undefined) {
                yield { kind: 'usage', promptTokens: chunk.usage.promptTokens ?? 0, completionTokens: chunk.usage.completionTokens ?? 0 };
            }
        }
        const calls = pending.take();
        if (calls.length > 0) yield { kind: 'tool_calls', calls };
    }
}

/** Tool calls may arrive split over several chunks (same index); arguments may be an object or JSON text. */
export class ToolCallAccumulator {
    private readonly byIndex = new Map<number, { id: string; name: string; args: string }>();

    add(call: ToolCall): void {
        const index = call.index ?? this.byIndex.size;
        const current = this.byIndex.get(index) ?? { id: '', name: '', args: '' };
        if (call.id !== undefined && call.id !== '') current.id = call.id;
        if (call.function.name !== '') current.name = call.function.name;
        const args = call.function.arguments;
        current.args += typeof args === 'string' ? args : JSON.stringify(args);
        this.byIndex.set(index, current);
    }

    take(): LlmToolCall[] {
        const calls = [...this.byIndex.entries()]
            .sort(([a], [b]) => a - b)
            .map(([i, c]) => ({ id: c.id === '' ? `call_${i}` : c.id, name: c.name, arguments: c.args === '' ? '{}' : c.args }));
        this.byIndex.clear();
        return calls;
    }
}

function toSdkMessage(m: ChatMessage): ChatCompletionStreamRequest['messages'][number] {
    switch (m.role) {
        case 'system':
            return { role: 'system', content: m.content };
        case 'user':
            return { role: 'user', content: m.content };
        case 'assistant':
            return m.toolCalls === undefined || m.toolCalls.length === 0
                ? { role: 'assistant', content: m.content }
                : {
                    role: 'assistant',
                    content: m.content,
                    toolCalls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
                };
        case 'tool':
            return { role: 'tool', content: m.content, toolCallId: m.toolCallId, name: m.name };
    }
}
