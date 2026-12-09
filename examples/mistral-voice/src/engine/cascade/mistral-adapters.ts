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

/** Chat model of the cascade when neither cascade.llm.model nor mistral.llmModel is set (F2 config A). */
export const CASCADE_LLM_MODEL = 'mistral-small-2603';

/** Model names after the fallbacks to the managed-session settings. */
export function cascadeModels(config: PocConfig): CascadeModels {
    return {
        stt: config.cascade.stt.model,
        llm: config.cascade.llm.model ?? config.mistral.llmModel ?? CASCADE_LLM_MODEL,
        tts: config.cascade.tts.model ?? config.mistral.tts.model ?? 'voxtral-mini-tts-3',
    };
}

/**
 * Session options of the realtime transcription, all sent before the first audio (contextBias
 * included, on every connection: first, reconnection after a failure, reopening in a new language).
 * `language` undefined: omitted, the model detects the language of the audio. Exported for tests.
 */
export function sttSessionOptions(cfg: CascadeConfig['stt'], language: string | undefined) {
    const turnDetection = Object.fromEntries(Object.entries(cfg.turnDetection).filter(([, v]) => v !== undefined));
    return {
        audioFormat: { encoding: 'pcm_s16le' as const, sampleRate: cfg.sampleRate },
        ...(language === undefined ? {} : { language }),
        targetStreamingDelayMs: cfg.targetStreamingDelayMs,
        turnDetection,
        ...(cfg.contextBias.length > 0 ? { contextBias: cfg.contextBias } : {}),
    };
}

/** `language` undefined: omitted, the model detects the language. `override`: language of this connection. */
export function createSttConnector(apiKey: string, server: Server, model: string, cfg: CascadeConfig['stt'], language: string | undefined): SttConnector {
    const client = new RealtimeTranscription({ apiKey, server });
    return async (override?: string) => new MistralSttStream(await client.connect(model, sttSessionOptions(cfg, override ?? language)));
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
    return async (voice?: string) => {
        const connection = await client.connect(model, {
            voiceId: voice ?? voiceId,
            responseFormat: 'pcm',
            streamingMode: cfg.streamingMode,
        });
        return new MistralTtsStream(connection);
    };
}

class MistralTtsStream implements TtsStream {
    private readonly connection: RealtimeSpeechConnection;
    /** Raw `usage` of each `speech.audio.done` received, in order; null when the wire is not readable. */
    private readonly rawUsages: (Record<string, unknown> | null)[] | null;

    constructor(connection: RealtimeSpeechConnection) {
        this.connection = connection;
        this.rawUsages = watchRawSpeechUsage(connection);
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

    isClosed(): boolean {
        return this.connection.isClosed;
    }

    async *events(): AsyncIterable<TtsEvent> {
        for await (const event of this.connection.events()) {
            // The wire listener runs when the message arrives, before the parsed event is read here.
            const raw = event.type === 'speech.audio.done' && this.rawUsages !== null ? this.rawUsages.shift() : undefined;
            const mapped = mapTtsEvent(event, raw);
            if (mapped !== null) yield mapped;
        }
    }
}

interface MessageSource {
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

/**
 * Reads the `usage` of `speech.audio.done` as Mistral sends it. The SDK parses it with defaults
 * (missing token counts become 0), so the parsed event cannot tell which fields are filled. A
 * second listener on the connection's WebSocket (a private field of the SDK class, read without
 * changing it) sees the same messages. Returns null if the WebSocket is not reachable.
 */
function watchRawSpeechUsage(connection: RealtimeSpeechConnection): (Record<string, unknown> | null)[] | null {
    const ws = (connection as unknown as { websocket?: Partial<MessageSource> }).websocket;
    if (ws === undefined || typeof ws.addEventListener !== 'function') return null;
    const usages: (Record<string, unknown> | null)[] = [];
    ws.addEventListener('message', (event) => {
        const usage = rawDoneUsage(event.data);
        if (usage !== undefined) usages.push(usage);
    });
    return usages;
}

/** The `usage` of a raw `speech.audio.done` message (null if it has none); undefined for other messages. */
export function rawDoneUsage(data: unknown): Record<string, unknown> | null | undefined {
    let text: string;
    if (typeof data === 'string') text = data;
    else if (Array.isArray(data)) text = Buffer.concat(data.filter((d): d is Buffer => Buffer.isBuffer(d))).toString('utf8');
    else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) text = Buffer.from(data as ArrayBuffer).toString('utf8');
    else return undefined;
    // Audio deltas are large: skip anything that is not a done message without parsing it.
    if (!text.includes('speech.audio.done')) return undefined;
    try {
        const msg = JSON.parse(text) as { type?: unknown; usage?: unknown };
        if (msg.type !== 'speech.audio.done') return undefined;
        return typeof msg.usage === 'object' && msg.usage !== null && !Array.isArray(msg.usage) ? safeUsage(msg.usage as Record<string, unknown>) : null;
    } catch {
        return undefined;
    }
}

/** Usage counters only: numbers, booleans, null, short strings, nested objects of those. Never text. */
function safeUsage(obj: Record<string, unknown>, depth = 0): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v === null || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
        else if (typeof v === 'string') out[k] = v.length <= 40 ? v : `<string ${v.length} chars>`;
        else if (typeof v === 'object' && !Array.isArray(v) && depth < 2) out[k] = safeUsage(v as Record<string, unknown>, depth + 1);
        else out[k] = `<${Array.isArray(v) ? 'array' : typeof v}>`;
    }
    return out;
}

/** Exported for tests. `rawUsage`: the done message's usage read from the wire, when available. */
export function mapTtsEvent(event: RealtimeSpeechEvent, rawUsage?: Record<string, unknown> | null): TtsEvent | null {
    const error = eventError(event);
    if (error !== null) return { kind: 'error', message: error };
    if ('raw' in event) return null; // unknown event type without an error
    switch (event.type) {
        case 'speech.audio.delta':
            return { kind: 'audio', pcm: audioBytes(event) };
        case 'speech.audio.done':
            return rawUsage !== undefined
                ? { kind: 'done', usage: { value: rawUsage, source: 'raw' } }
                : { kind: 'done', usage: { value: safeUsage(event.usage as Record<string, unknown>), source: 'sdk' } };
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
