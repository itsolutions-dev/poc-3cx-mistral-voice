/**
 * Provider-neutral ports of the cascade engine. The Mistral adapters live in
 * mistral-adapters.ts; tests use in-memory fakes.
 */

/** Realtime transcription events the engine reacts to. */
export type SttEvent =
    | { kind: 'text'; text: string }
    | { kind: 'turn_start' }
    | { kind: 'eager_end' }
    | { kind: 'resume' }
    | { kind: 'turn_end'; reason: string }
    | { kind: 'done'; audioSeconds: number | null }
    | { kind: 'error'; message: string };

export interface SttStream {
    /** 16-bit little-endian mono PCM at the configured rate. */
    sendAudio(pcm: Uint8Array): Promise<void>;
    /** No more audio: the server answers with `done` and closes. */
    end(): Promise<void>;
    close(): Promise<void>;
    events(): AsyncIterable<SttEvent>;
}

/** Opens a transcription stream in `language`, or with the configured language when omitted. */
export type SttConnector = (language?: string) => Promise<SttStream>;

export type TtsEvent =
    | { kind: 'audio'; pcm: Uint8Array }
    | {
        kind: 'done';
        /**
         * The provider's `usage` of the generation. `raw`: as received on the wire; `sdk`: as parsed
         * by the SDK, which fills missing token counts with 0 (absent and 0 look the same).
         */
        usage?: { value: Record<string, unknown> | null; source: 'raw' | 'sdk' } | undefined;
    }
    | { kind: 'error'; message: string };

/**
 * One realtime speech connection. Text is appended in pieces; `flush` closes the
 * current generation (the next append starts a new one). There is no way to
 * cancel a generation: the engine closes the connection and opens another.
 */
export interface TtsStream {
    sendText(text: string): Promise<void>;
    flush(): Promise<void>;
    close(): Promise<void>;
    /** Closed by either side (a connection opened in advance may be closed before it is used). Optional. */
    isClosed?(): boolean;
    /** Raw float32 little-endian mono PCM at the configured rate. */
    events(): AsyncIterable<TtsEvent>;
}

/** Opens a speech connection with `voiceId`, or with the configured voice when omitted. */
export type TtsConnector = (voiceId?: string) => Promise<TtsStream>;

export interface LlmToolCall {
    id: string;
    name: string;
    /** JSON text as produced by the model. */
    arguments: string;
}

export type ChatMessage =
    | { role: 'system'; content: string }
    | { role: 'user'; content: string }
    | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
    | { role: 'tool'; content: string; toolCallId: string; name: string };

export interface ToolSpec {
    name: string;
    description: string;
    /** JSON Schema of the arguments. */
    parameters: Record<string, unknown>;
}

export type LlmDelta =
    | { kind: 'text'; text: string }
    | { kind: 'tool_calls'; calls: LlmToolCall[] }
    | { kind: 'usage'; promptTokens: number; completionTokens: number };

export interface LlmClient {
    /** Streams one completion; aborting `signal` ends the iteration (possibly with an AbortError). */
    stream(messages: readonly ChatMessage[], tools: readonly ToolSpec[], signal: AbortSignal): AsyncIterable<LlmDelta>;
}
