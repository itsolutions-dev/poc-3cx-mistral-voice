import { describe, expect, it } from 'vitest';
import { Float32Carry, TCX_FRAME_SAMPLES, float32LeToInt16, rmsDbfs } from '../src/audio/pcm.ts';
import { IntegerDownsampler, IntegerUpsampler, Upsampler6x, createUpsampler } from '../src/audio/resampler.ts';
import { AgentCallMeter } from '../src/bridge/agent-call-meter.ts';
import { TcxAudioInterface } from '../src/bridge/tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from '../src/bridge/tcx-audio-interface.ts';
import { parseConfig } from '../src/config.ts';
import type { CascadeConfig } from '../src/config.ts';
import { CascadeEngine, missingMessageFields } from '../src/engine/cascade/cascade-engine.ts';
import { farewellsFor, phraseFor } from '../src/engine/cascade/phrases.ts';
import { withoutItalianRule } from '../src/engine/cascade/prompt.ts';
import { ToolCallAccumulator, mapSttEvent, mapTtsEvent, cascadeModels, rawDoneUsage, sttSessionOptions } from '../src/engine/cascade/mistral-adapters.ts';
import { firstSentenceLength } from '../src/engine/cascade/text.ts';
import type { ChatMessage, LlmClient, LlmDelta, SttEvent, SttStream, ToolSpec, TtsEvent, TtsStream } from '../src/engine/cascade/ports.ts';
import { SpeechOutput } from '../src/engine/cascade/speech-output.ts';
import type { EngineCall } from '../src/engine/voice-engine.ts';
import { systemClock } from '../src/metrics/clock.ts';
import { MemoryRecorder } from '../src/metrics/recorder.ts';
import { createLogger } from '../src/log.ts';

function sine(length: number, period: number, amplitude: number): Int16Array {
    return Int16Array.from({ length }, (_, i) => Math.round(Math.sin((2 * Math.PI * i) / period) * amplitude));
}

describe('integer-ratio resamplers', () => {
    it('keep the ratio-6 behaviour of phase 0', () => {
        const input = sine(800, 20, 8000);
        expect(new IntegerUpsampler(6).process(input)).toEqual(new Upsampler6x().process(input));
    });

    it.each([2, 3])('upsample x%i and back without losing a 400 Hz tone', (ratio) => {
        const input = sine(1600, 20, 8000); // 400 Hz at 8 kHz
        const up = new IntegerUpsampler(ratio).process(input);
        const back = new IntegerDownsampler(ratio).process(up);
        expect(up).toHaveLength(input.length * ratio);
        expect(back).toHaveLength(input.length);
        // Same level once the filters have settled (skip the start-up transient).
        expect(rmsDbfs(back.subarray(400))).toBeCloseTo(rmsDbfs(input.subarray(400)), 0);
    });

    it('ratio 1 passes samples through as a copy', () => {
        const input = sine(160, 20, 1000);
        const out = createUpsampler(1).process(input);
        expect(out).toEqual(input);
        expect(out).not.toBe(input);
    });
});

describe('float32 PCM', () => {
    it('converts to 16-bit and joins samples split across chunks', () => {
        const f = new Float32Array([0, 0.5, -1, 1]);
        const bytes = new Uint8Array(f.buffer);
        expect(Array.from(float32LeToInt16(bytes))).toEqual([0, 16384, -32767, 32767]);
        const carry = new Float32Carry();
        const a = carry.push(bytes.subarray(0, 6));
        const b = carry.push(bytes.subarray(6));
        expect([...a, ...b]).toEqual([0, 16384, -32767, 32767]);
    });
});

describe('SpeechOutput', () => {
    function pacer() {
        let now = 0;
        const frames: Uint8Array[] = [];
        const out = new SpeechOutput({ frameSamples: 480, emit: (f) => frames.push(f), now: () => now });
        return { out, frames, setNow: (t: number) => { now = t; } };
    }

    it('emits one 20 ms frame per 20 ms, silence when nothing is queued', () => {
        const { out, frames, setNow } = pacer();
        out.enqueue(sine(480 * 2 + 100, 60, 8000)); // 2 full frames + a partial one
        out.endUtterance();
        expect(out.queuedMs).toBe(60);
        out.tick(); // t=0
        setNow(45);
        out.tick(); // t=20, t=40
        setNow(60);
        out.tick(); // t=60: queue empty -> silence
        expect(frames).toHaveLength(4);
        expect(frames.every((f) => f.byteLength === 960)).toBe(true);
        expect(frames[3]?.every((b) => b === 0)).toBe(true);
    });

    it('drops queued audio on clear and does not burst after a long stall', () => {
        const { out, frames, setNow } = pacer();
        out.enqueue(sine(480 * 10, 60, 8000));
        out.clear();
        expect(out.queuedMs).toBe(0);
        setNow(1000);
        out.tick();
        expect(frames).toHaveLength(1);
    });

    it('emits silence while paused and resumes with the frames it kept', () => {
        const { out, frames, setNow } = pacer();
        out.enqueue(sine(480 * 3, 60, 8000));
        out.tick(); // t=0: first frame
        out.pause();
        setNow(40);
        out.tick(); // t=20, t=40: silence, queue kept
        expect(out.paused).toBe(true);
        expect(out.queuedMs).toBe(40);
        out.resume();
        setNow(80);
        out.tick(); // t=60, t=80: the two kept frames
        expect(frames.map((f) => f.some((b) => b !== 0))).toEqual([true, false, false, true, true]);
        expect(out.queuedMs).toBe(0);
    });
});

describe('Mistral event mapping', () => {
    it('maps transcription and turn events', () => {
        expect(mapSttEvent({ type: 'transcription.text.delta', text: 'ciao' })).toEqual({ kind: 'text', text: 'ciao' });
        expect(mapSttEvent({ type: 'turn.eager_end', timeS: 1 })).toEqual({ kind: 'eager_end' });
        expect(mapSttEvent({ type: 'turn.end', timeS: 2, endReason: 'threshold' })).toEqual({ kind: 'turn_end', reason: 'threshold' });
        expect(mapSttEvent({ type: 'error', error: { message: 'boom', code: 1 } } as never)).toEqual({ kind: 'error', message: 'boom' });
        expect(mapSttEvent({ type: 'session.updated', raw: {} })).toBeNull();
        expect(mapSttEvent({ type: 'unknown', raw: {}, error: new Error('socket') })).toEqual({ kind: 'error', message: 'socket' });
    });

    it('maps speech events', () => {
        const pcm = new Uint8Array([1, 2, 3, 4]);
        const ev = mapTtsEvent({ type: 'speech.audio.delta', audioData: Buffer.from(pcm).toString('base64') });
        expect(ev).toEqual({ kind: 'audio', pcm });
        // Without the wire usage: the SDK's parsed object (its defaults fill missing token counts).
        expect(mapTtsEvent({ type: 'speech.audio.done', usage: { promptTokens: 0 } })).toEqual({ kind: 'done', usage: { value: { promptTokens: 0 }, source: 'sdk' } });
        expect(mapTtsEvent({ type: 'speech.audio.done', usage: {} }, { characters: 12 })).toEqual({ kind: 'done', usage: { value: { characters: 12 }, source: 'raw' } });
    });

    it('reads the usage of speech.audio.done from the raw message, counters only', () => {
        const done = JSON.stringify({ type: 'speech.audio.done', usage: { prompt_tokens: 9, prompt_audio_seconds: null, details: { chars: 32 }, note: 'x'.repeat(80), list: [1] } });
        expect(rawDoneUsage(done)).toEqual({ prompt_tokens: 9, prompt_audio_seconds: null, details: { chars: 32 }, note: '<string 80 chars>', list: '<array>' });
        expect(rawDoneUsage(Buffer.from(done))).toEqual(rawDoneUsage(done));
        expect(rawDoneUsage(JSON.stringify({ type: 'speech.audio.done' }))).toBeNull();
        expect(rawDoneUsage(JSON.stringify({ type: 'speech.audio.delta', audio_data: 'AAAA' }))).toBeUndefined();
        expect(rawDoneUsage('not json speech.audio.done')).toBeUndefined();
    });

    it('joins tool calls split over chunks', () => {
        const acc = new ToolCallAccumulator();
        acc.add({ index: 0, id: 'a1', function: { name: 'f', arguments: '{"x":' } });
        acc.add({ index: 0, function: { name: '', arguments: '1}' } });
        acc.add({ index: 1, id: 'b1', function: { name: 'g', arguments: { y: 2 } } });
        expect(acc.take()).toEqual([
            { id: 'a1', name: 'f', arguments: '{"x":1}' },
            { id: 'b1', name: 'g', arguments: '{"y":2}' },
        ]);
    });
});

/* ------------------------------------------------------------------ */
/* CascadeEngine with in-memory providers                              */
/* ------------------------------------------------------------------ */

class AsyncQueue<T> implements AsyncIterable<T> {
    private readonly items: T[] = [];
    private waiting: ((r: IteratorResult<T>) => void) | null = null;
    private closed = false;

    push(item: T): void {
        if (this.waiting !== null) {
            const w = this.waiting;
            this.waiting = null;
            w({ value: item, done: false });
        } else this.items.push(item);
    }

    close(): void {
        this.closed = true;
        const w = this.waiting;
        this.waiting = null;
        w?.({ value: undefined, done: true });
    }

    [Symbol.asyncIterator](): AsyncIterator<T> {
        return {
            next: () => {
                const item = this.items.shift();
                if (item !== undefined) return Promise.resolve({ value: item, done: false });
                if (this.closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => {
                    this.waiting = resolve;
                });
            },
        };
    }
}

class FakeStt implements SttStream {
    readonly queue = new AsyncQueue<SttEvent>();
    audioBytes = 0;
    closed = false;
    /** true: sendAudio fails, as on a connection the server closed. */
    failSend = false;
    sendAudio(pcm: Uint8Array): Promise<void> {
        if (this.failSend) return Promise.reject(new Error('Connection is closed'));
        this.audioBytes += pcm.byteLength;
        return Promise.resolve();
    }
    end(): Promise<void> {
        // Mistral reports whole seconds (preflight 2026-12-03: 4 s for 4.1-4.7 s sent).
        this.queue.push({ kind: 'done', audioSeconds: 1 });
        return Promise.resolve();
    }
    close(): Promise<void> {
        this.closed = true;
        this.queue.close();
        return Promise.resolve();
    }
    events(): AsyncIterable<SttEvent> {
        return this.queue;
    }
}

/** Speaks every flushed generation as `audioMs` of a loud tone (float32, 24 kHz). */
class FakeTts implements TtsStream {
    readonly queue = new AsyncQueue<TtsEvent>();
    readonly texts: string[] = [];
    readonly generations: string[] = [];
    closed = false;
    /** Voice asked to the connector (undefined = the configured one). */
    voice: string | undefined;
    private current = '';
    private readonly audioMs: number;
    /** true: `done` is sent only by `release()`, as for a generation still in progress. */
    private readonly holdDone: boolean;
    constructor(audioMs: number, holdDone = false) {
        this.audioMs = audioMs;
        this.holdDone = holdDone;
    }
    release(): void {
        this.queue.push({ kind: 'done' });
    }
    sendText(text: string): Promise<void> {
        this.texts.push(text);
        this.current += text;
        // First audio after the first words, as the realtime endpoint does.
        if (this.current === text) this.queue.push({ kind: 'audio', pcm: tone(20) });
        return Promise.resolve();
    }
    flush(): Promise<void> {
        this.generations.push(this.current);
        this.current = '';
        this.queue.push({ kind: 'audio', pcm: tone(this.audioMs) });
        if (!this.holdDone) this.queue.push({ kind: 'done' });
        return Promise.resolve();
    }
    close(): Promise<void> {
        this.closed = true;
        this.queue.close();
        return Promise.resolve();
    }
    isClosed(): boolean {
        return this.closed;
    }
    events(): AsyncIterable<TtsEvent> {
        return this.queue;
    }
}

function tone(ms: number): Uint8Array {
    const n = (24_000 * ms) / 1000;
    const f = Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * i) / 60));
    return new Uint8Array(f.buffer);
}

/** Answers each request with the next scripted list of deltas. */
class FakeLlm implements LlmClient {
    readonly requests: ChatMessage[][] = [];
    readonly toolNames: string[][] = [];
    private readonly script: LlmDelta[][];
    private readonly delayMs: number;
    constructor(script: LlmDelta[][], delayMs = 5) {
        this.script = script;
        this.delayMs = delayMs;
    }
    async *stream(messages: readonly ChatMessage[], tools: readonly ToolSpec[], signal: AbortSignal): AsyncIterable<LlmDelta> {
        this.requests.push([...messages]);
        this.toolNames.push(tools.map((t) => t.name));
        const deltas = this.script[this.requests.length - 1] ?? [{ kind: 'text', text: 'Va bene.' }];
        for (const d of deltas) {
            await new Promise((r) => setTimeout(r, this.delayMs));
            if (signal.aborted) return;
            yield d;
        }
    }
}

class FakeSink implements PcmSink {
    bytes = 0;
    /** Writes carrying speech (silent frames inside the hangover are written too). */
    loudWrites = 0;
    clears = 0;
    bufferedBytes = 0;
    write(chunk: Buffer): void {
        this.bytes += chunk.length;
        const samples = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.length / 2);
        if (rmsDbfs(samples) > -45) this.loudWrites++;
    }
    clear(): void {
        this.clears++;
    }
}

function cascadeConfig(overrides: Record<string, unknown> = {}): CascadeConfig {
    const config = parseConfig({
        pbxBase: 'https://pbx.example.com',
        agent: { appId: 'aiagent' },
        engine: 'cascade',
        mistral: { instructions: 'Sei un assistente.', tts: { voiceId: 'v' } },
        cascade: { endSettleMs: 0, ...overrides },
    });
    return config.cascade;
}

/** A 3CX caller whose audio is pushed by the test (`speak`), silent otherwise. */
function scriptedCaller() {
    const chunks: Uint8Array[] = [];
    let wake: (() => void) | null = null;
    let ended = false;
    const source: PcmSource = {
        [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<Uint8Array>> => {
                while (chunks.length === 0 && !ended) {
                    await new Promise<void>((r) => {
                        wake = r;
                    });
                }
                const chunk = chunks.shift();
                return chunk === undefined ? { value: undefined, done: true } : { value: chunk, done: false };
            },
        }),
        destroy: () => {
            ended = true;
            wake?.();
        },
    };
    /** Loud caller speech, `ms` long, delivered at once. */
    const speak = (ms: number): void => {
        const frame = Int16Array.from({ length: TCX_FRAME_SAMPLES }, (_, i) => (i % 2 === 0 ? 8000 : -8000));
        for (let t = 0; t < ms; t += 20) chunks.push(new Uint8Array(frame.slice().buffer));
        wake?.();
    };
    return { source, speak };
}

function setup(opts: {
    llm: FakeLlm; cascade?: CascadeConfig; ttsAudioMs?: number; holdDone?: boolean; welcome?: string; sttFails?: boolean; wallClock?: () => Date;
    /** Transcription connection attempts after the first that fail (1-based: 1 = the first reconnection). */
    sttReconnectFails?: (attempt: number) => boolean;
    ttsConnectMs?: number; sttLanguage?: string;
    /** Delay of every transcription connection after the first. */
    sttConnectMs?: number;
    instructions?: string;
}) {
    const recorder = new MemoryRecorder();
    const stt = new FakeStt();
    const sttConnections: FakeStt[] = [stt];
    let sttAttempts = 0;
    const caller = scriptedCaller();
    const ttsConnections: FakeTts[] = [];
    /** Language asked for each transcription connection (the first one is opened without). */
    const sttLanguages: (string | undefined)[] = [undefined];
    const sink = new FakeSink();
    const engine = new CascadeEngine({
        stt: (language?: string) => {
            const attempt = sttAttempts++;
            if (attempt === 0) return opts.sttFails === true ? Promise.reject(new Error('401')) : Promise.resolve(stt);
            if (opts.sttReconnectFails?.(attempt) === true) return Promise.reject(new Error('the streaming transcription engine is unavailable'));
            const next = new FakeStt();
            sttConnections.push(next);
            sttLanguages.push(language);
            if (opts.sttConnectMs !== undefined) return new Promise<FakeStt>((r) => setTimeout(() => r(next), opts.sttConnectMs));
            return Promise.resolve(next);
        },
        sttLanguage: opts.sttLanguage,
        tts: async (voice?: string) => {
            // Only the first connection holds `done`: replacements behave normally.
            const t = new FakeTts(opts.ttsAudioMs ?? 100, opts.holdDone === true && ttsConnections.length === 0);
            t.voice = voice;
            ttsConnections.push(t);
            if (opts.ttsConnectMs !== undefined && ttsConnections.length > 1) await new Promise((r) => setTimeout(r, opts.ttsConnectMs));
            return t;
        },
        defaultVoiceId: 'v',
        llm: opts.llm,
        settings: { instructions: opts.instructions ?? 'Sei un assistente.', welcomeMessage: opts.welcome, allowInterruptions: true },
        cascade: opts.cascade ?? cascadeConfig(),
        serverHost: 'api.mistral.ai',
        wallClock: opts.wallClock,
    });
    const meter = new AgentCallMeter({
        callId: 'c1',
        vad: { thresholdDbfs: -45, minSpeechMs: 100, hangoverMs: 300, frameMs: 20 },
        agentSilenceGapMs: 400,
        interruptionWindowMs: 3000,
        recorder,
    });
    const audio = new TcxAudioInterface({
        openInput: () => Promise.resolve(caller.source),
        sink,
        meter,
        clock: systemClock,
        dropSilentFrames: true,
        outputSilenceDbfs: -45,
        silenceHangoverMs: 400,
        maxOutputBufferMs: 500,
        postInterruptMuteMs: 0,
        localBargeInMuteMs: 2000,
        maxInputBacklogMs: 200,
        inputRatio: engine.inputRatio,
        outputRatio: engine.outputRatio,
    });
    const hangup = new AbortController();
    const call: EngineCall = { callId: 'c1', audio, meter, recorder, clock: systemClock, log: createLogger({ name: 'test', level: 'silent' }), callerGone: hangup.signal };
    const done = engine.run(call);
    return {
        recorder, stt, sttConnections, sttLanguages, ttsConnections, sink, done, hangup, speak: caller.speak,
        tts: () => ttsConnections.at(-1) as FakeTts,
        /** Every generation of every speech connection, in order. */
        spoken: () => ttsConnections.flatMap((c) => c.generations),
    };
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > timeoutMs) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 5));
    }
}

function say(stt: FakeStt, ...events: SttEvent[]): void {
    for (const e of events) stt.queue.push(e);
}

describe('CascadeEngine', () => {
    it('speaks the welcome, answers a turn and records session, turn and usage', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Siamo aperti ' }, { kind: 'text', text: 'dalle 9.' }, { kind: 'usage', promptTokens: 40, completionTokens: 6 }]]);
        const t = setup({ llm, welcome: 'Buongiorno.' });
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts().generations[0]).toBe('Buongiorno.');

        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali ' }, { kind: 'text', text: 'orari?' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 2);
        // Numbers in words for the synthesis (cascade.tts.spokenNumbers); the history keeps the digits.
        expect(t.tts().generations[1]).toBe('Siamo aperti dalle nove.');
        expect(llm.requests[0]?.at(-1)).toEqual({ role: 'user', content: 'Quali orari?' });
        expect(llm.requests[0]?.[0]?.content).toContain('non puoi passare la chiamata');
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        await waitFor(() => t.sink.bytes > 0);

        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
        const turn = t.recorder.ofType('cascade_turn')[0];
        expect(turn).toMatchObject({ turn: 1, startedOn: 'eager_end', speculativeDiscarded: 0, cancelled: false, userChars: 12, agentChars: 21 });
        expect(turn?.ttsFirstAudioAt).not.toBeNull();
        expect(t.recorder.ofType('session_ready')[0]).toMatchObject({ engine: 'cascade', serverHost: 'api.mistral.ai' });
        const usage = t.recorder.ofType('call_usage')[0];
        expect(usage).toMatchObject({ sttUsageAudioSeconds: 1, llmRequests: 1, llmPromptTokens: 40, llmCompletionTokens: 6, ttsChars: 35 });
        // Audio sent is measured from the bytes (16-bit at 16 kHz), not from the provider's whole seconds.
        expect(usage?.sttAudioMs).not.toBe(1000);
        expect(usage?.sttAudioMs).toBeCloseTo((t.stt.audioBytes / 2 / 16_000) * 1000, 1);
        expect(t.tts().closed).toBe(true);
        // One tts_usage per generation: characters sent and audio received (the fake sends no usage).
        const ttsUsage = t.recorder.ofType('tts_usage');
        expect(ttsUsage.map((u) => [u.charsSent, u.usageSource, u.speculative])).toEqual([[11, 'none', false], [24, 'none', false]]);
        expect(ttsUsage[1]?.audioMs).toBeCloseTo(120, 0); // 20 ms on the first words + 100 ms at the flush
    });

    it('keeps a valid history: welcome in the system prompt, user and assistant alternating', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Dalle 9.' }], [{ kind: 'text', text: 'In via Roma.' }]]);
        const t = setup({ llm, welcome: 'Buongiorno.' });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Indirizzo?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 2);
        const roles = llm.requests[1]?.map((m) => m.role);
        expect(roles).toEqual(['system', 'user', 'assistant', 'user']);
        expect(llm.requests[1]?.[0]?.content).toContain('Buongiorno.');
        // The synthesis got "Dalle nove.", the history keeps what the model wrote.
        expect(llm.requests[1]?.[2]).toEqual({ role: 'assistant', content: 'Dalle 9.' });
        t.hangup.abort();
        await t.done;
    });

    it('discards the speculative answer when the caller goes on after an eager end', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prima.' }], [{ kind: 'text', text: 'Seconda.' }]], 30);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari' }, { kind: 'eager_end' });
        await waitFor(() => llm.requests.length === 1);
        say(t.stt, { kind: 'resume' }, { kind: 'text', text: ' il sabato?' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts().generations[0]).toBe('Seconda.');
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'Quali orari il sabato?' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ speculativeDiscarded: 1, startedOn: 'eager_end' });
        t.hangup.abort();
        await t.done;
    });

    it('restarts the speculative answer as soon as words arrive after the eager end', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prima.' }], [{ kind: 'text', text: 'Giusta.' }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari' }, { kind: 'eager_end' }, { kind: 'text', text: ' di Cremona?' });
        await waitFor(() => llm.requests.length === 2); // before turn.end
        say(t.stt, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts().generations[0]).toBe('Giusta.');
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'Orari di Cremona?' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ turn: 1, startedOn: 'eager_end', speculativeDiscarded: 1, specDiscardedText: 1, specDiscardedResume: 0 });
        t.hangup.abort();
        await t.done;
    });

    it('on a barge-in during synthesis stops the reply, clears 3CX and replaces the speech connection', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000, holdDone: true });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.bytes > 0);
        const first = t.tts();
        say(t.stt, { kind: 'turn_start' });
        await waitFor(() => t.sink.clears >= 1); // paused at once...
        expect(t.ttsConnections).toHaveLength(1); // ...but not cancelled before the words confirm it
        say(t.stt, { kind: 'text', text: 'Solo gli orari.' });
        await waitFor(() => t.ttsConnections.length === 2);
        expect(first.closed).toBe(true);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ cancelled: true });
        expect(t.recorder.ofType('cascade_barge_in')[0]).toMatchObject({ source: 'stt', audible: true, outcome: 'cancelled', words: 3 });
        // The next turn is answered on the new connection.
        say(t.stt, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts()).not.toBe(first);
        t.hangup.abort();
        await t.done;
    });

    it('on a barge-in after synthesis only drops the queued audio (no new connection needed)', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.bytes > 0 && t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' });
        await waitFor(() => t.sink.clears >= 1);
        expect(t.ttsConnections).toHaveLength(1);
        const loud = t.sink.loudWrites;
        await new Promise((r) => setTimeout(r, 100));
        // Nothing more played; at most one frame carries the 3 ms tail of the resampling filter.
        expect(t.sink.loudWrites).toBeLessThanOrEqual(loud + 1);
        t.hangup.abort();
        await t.done;
    });

    it('keeps the speculative answer when only punctuation arrives after the eager end', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Dalle 9.' }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari' }, { kind: 'eager_end' });
        await waitFor(() => llm.requests.length === 1);
        say(t.stt, { kind: 'text', text: '?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.requests).toHaveLength(1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ startedOn: 'eager_end', speculativeDiscarded: 0 });
        t.hangup.abort();
        await t.done;
    });

    it('pauses for a voice without words over the agent and resumes where it stopped', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5 && t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' });
        await waitFor(() => t.sink.clears >= 1);
        const loud = t.sink.loudWrites;
        await new Promise((r) => setTimeout(r, 100));
        expect(t.sink.loudWrites).toBeLessThanOrEqual(loud + 1); // paused
        say(t.stt, { kind: 'text', text: 'Sì.' }, { kind: 'turn_end', reason: 'threshold' }); // one word: not an interruption
        await waitFor(() => t.sink.loudWrites > loud + 3); // resumed
        expect(llm.requests).toHaveLength(1); // the "sì" is not answered
        expect(t.ttsConnections).toHaveLength(1);
        expect(t.recorder.ofType('cascade_barge_in')[0]).toMatchObject({ source: 'stt', outcome: 'resumed', words: 1 });
        t.hangup.abort();
        await t.done;
    });

    it('takes words that arrive just after an empty turn end as the interruption (short sentences)', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }], [{ kind: 'text', text: 'Glielo ripeto.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000, holdDone: true });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5);
        // Voxtral ends the turn before the words of a short sentence arrive.
        say(t.stt, { kind: 'turn_start' }, { kind: 'turn_end', reason: 'threshold' });
        await new Promise((r) => setTimeout(r, 50));
        say(t.stt, { kind: 'text', text: 'Non ho ' }, { kind: 'text', text: 'capito.' });
        await waitFor(() => llm.requests.length === 2); // answered without another turn.end
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'Non ho capito.' });
        expect(t.recorder.ofType('cascade_barge_in')[0]).toMatchObject({ source: 'stt', outcome: 'cancelled', words: 2 });
        await waitFor(() => t.tts().generations.includes('Glielo ripeto.'));
        t.hangup.abort();
        await t.done;
    });

    it('resumes when a turn ends with no words at all', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5 && t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_barge_in').length === 1);
        const event = t.recorder.ofType('cascade_barge_in')[0];
        expect(event).toMatchObject({ outcome: 'resumed', words: 0 });
        expect(event?.decidedMs).toBeGreaterThanOrEqual(500); // waited for late words first
        expect(llm.requests).toHaveLength(1);
        t.hangup.abort();
        await t.done;
    });

    it('drops one late word after an empty turn end and resumes', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }], [{ kind: 'text', text: 'Il sabato no.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5 && t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' }, { kind: 'turn_end', reason: 'threshold' }, { kind: 'text', text: 'Sì.' });
        await waitFor(() => t.recorder.ofType('cascade_barge_in').length === 1);
        expect(t.recorder.ofType('cascade_barge_in')[0]).toMatchObject({ outcome: 'resumed', words: 1 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'E il sabato?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 2);
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'E il sabato?' });
        t.hangup.abort();
        await t.done;
    });

    it('does not keep the agent paused while a turn stays open without words', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 5000, cascade: cascadeConfig({ bargeIn: { resumeAfterMs: 100 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5);
        say(t.stt, { kind: 'turn_start' }); // background chatter: the turn never ends, no words
        await waitFor(() => t.recorder.ofType('cascade_barge_in').length === 1, 4000);
        const event = t.recorder.ofType('cascade_barge_in')[0];
        expect(event).toMatchObject({ outcome: 'resumed', words: 0, sttTurn: true });
        expect(event?.decidedMs).toBeLessThan(2600);
        t.hangup.abort();
        await t.done;
    });

    it('records the transcription events without text when traceStt is on', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Dalle 9.' }]]);
        const t = setup({ llm, cascade: cascadeConfig({ traceStt: true }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('stt_trace').length === 3);
        expect(t.recorder.ofType('stt_trace').map((e) => [e.kind, e.chars])).toEqual([['turn_start', 0], ['text', 6], ['turn_end', 0]]);
        expect(JSON.stringify(t.recorder.events)).not.toContain('Orari');
        t.hangup.abort();
        await t.done;
    });

    it('writes the current date and time in the system prompt', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Oggi è giovedì.' }]]);
        const t = setup({ llm, wallClock: () => new Date('2026-12-03T17:45:00Z') });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Che giorno è?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 1);
        const system = llm.requests[0]?.[0]?.content ?? '';
        expect(system).toContain('giovedì 3 dicembre 2026');
        expect(system).toContain('18:45'); // Europe/Rome
        expect(system).not.toContain('la filiale è'); // no opening hours configured
        expect(system).toContain('rispondi con un breve saluto e chiama la funzione nella stessa risposta.');
        expect(system).toContain('non chiamare termina_chiamata, rispondi «Prego. Posso esserle utile in altro?».');
        t.hangup.abort();
        await t.done;
    });

    it('writes the opening state when the opening hours are configured', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'No, siamo chiusi.' }]]);
        const cascade = cascadeConfig({ llm: { openingHours: { weekly: { sat: ['09:00-12:30'], mon: ['09:00-13:00'] } } }, endCall: { enabled: false } });
        // Saturday 5 December, 13:15 in Rome.
        const t = setup({ llm, cascade, wallClock: () => new Date('2026-12-05T12:15:00Z') });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Siete aperti adesso?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 1);
        const system = llm.requests[0]?.[0]?.content ?? '';
        expect(system).toContain('Adesso la filiale è chiusa: oggi ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.');
        expect(system).toContain('Orari settimanali: lunedì dalle 9:00 alle 13:00; da martedì a venerdì chiusa; sabato dalle 9:00 alle 12:30; domenica chiusa.');
        expect(system).not.toContain('termina_chiamata');
        t.hangup.abort();
        await t.done;
    });

    it('writes the weekly hours, the holidays and the catalog of brands in the system prompt', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Sì.' }]]);
        const cascade = cascadeConfig({
            llm: {
                openingHours: { weekly: { mon: ['09:00-13:00'], tue: ['09:00-13:00'] }, holidays: 'it', subject: 'la sede' },
                catalog: [{ category: 'Firewall', brands: ['Fortinet'] }, { category: 'Centralini telefonici', brands: ['3CX', 'Yealink'] }],
            },
        });
        // Monday 7 December 2026, 10:00 in Rome: Tuesday 8 is the Immacolata.
        const t = setup({ llm, cascade, wallClock: () => new Date('2026-12-07T09:00:00Z') });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Domani siete aperti?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 1);
        const system = llm.requests[0]?.[0]?.content ?? '';
        expect(system).toContain('Orari settimanali: lunedì e martedì dalle 9:00 alle 13:00; da mercoledì a domenica chiusa. Chiusa nelle festività nazionali.');
        expect(system).toContain('Adesso la sede è aperta, fino alle 13:00.');
        expect(system).toContain('- martedì 8 dicembre (domani): CHIUSA tutto il giorno (per la festività: Immacolata Concezione), riapre lunedì 14 dicembre alle 9:00\n- mercoledì 9 dicembre: CHIUSA tutto il giorno, riapre lunedì 14 dicembre alle 9:00\n');
        expect(system).toContain('- lunedì 14 dicembre: APERTA dalle 9:00 alle 13:00\n');
        expect(system).toContain('- Firewall: Fortinet\n- Centralini telefonici: 3CX, Yealink');
        expect(system).toContain('Ogni marchio vale solo per la sua categoria');
        t.hangup.abort();
        await t.done;
    });

    it('hangs up also when the model writes the end-call name with trailing characters', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Buona giornata a lei.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata{}', arguments: '{}' }] }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'A posto così.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('agent_hangup');
        expect(llm.requests).toHaveLength(1);
    });

    it('hangs up after the goodbye when the model calls the end-call function', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Grazie a lei, arrivederci.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Grazie, è tutto.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('agent_hangup');
        expect(t.tts().generations).toEqual(['Grazie a lei, arrivederci.']);
        expect(t.sink.loudWrites).toBeGreaterThan(0); // played before the drop
        expect(llm.requests).toHaveLength(1); // no round after the function
        expect(llm.toolNames[0]).toContain('termina_chiamata');
        // "è tutto" is a farewell: the usual short wait.
        expect(t.recorder.ofType('cascade_end_call')).toMatchObject([{ reason: 'agent_hangup', farewell: true, waitMs: 800, outcome: 'hung_up' }]);
    });

    it('waits longer after a goodbye to a plain thanks and keeps the call open when the caller goes on', async () => {
        const llm = new FakeLlm([
            [{ kind: 'text', text: 'Prego, buona giornata.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }],
            [{ kind: 'text', text: 'Certo, mi dica.' }],
        ]);
        const t = setup({ llm, cascade: cascadeConfig({ endCall: { afterSpeechMs: 0, unconfirmedWaitMs: 1500 } }) });
        let ended = false;
        void t.done.then(() => {
            ended = true;
        });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Ah, ok, grazie.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        // F2 call 7 bis: the caller goes on just after the goodbye ("Un'ultima cosa").
        await new Promise((r) => setTimeout(r, 300));
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: "Un'ultima cosa: avete un'email?" }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.includes('Certo, mi dica.'));
        // The model knows the call is still open.
        expect(llm.requests[1]?.find((m) => m.role === 'tool')?.content).toContain('la chiamata resta aperta');
        await new Promise((r) => setTimeout(r, 1700));
        expect(ended).toBe(false);
        expect(t.recorder.ofType('cascade_end_call')).toMatchObject([{ farewell: false, waitMs: 1500, outcome: 'kept_open' }]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('hangs up after the longer wait when the caller says nothing more', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prego.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }]]);
        const t = setup({ llm, cascade: cascadeConfig({ endCall: { afterSpeechMs: 0, unconfirmedWaitMs: 300 } }) });
        const started = Date.now();
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Grazie.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('agent_hangup');
        expect(Date.now() - started).toBeGreaterThanOrEqual(300);
        expect(t.recorder.ofType('cascade_end_call')).toMatchObject([{ farewell: false, waitMs: 300, outcome: 'hung_up' }]);
    });

    it('hangs up after a silence when the caller took leave and the model forgot the function', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Buona giornata.' }]]);
        const t = setup({ llm, cascade: cascadeConfig({ endCall: { farewellSilenceMs: 300 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Va bene, a posto così. Buona giornata.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('farewell_silence');
        expect(t.tts().generations).toEqual(['Buona giornata.']);
        expect(t.recorder.ofType('cascade_end_call')).toMatchObject([{ reason: 'farewell_silence', farewell: true, outcome: 'hung_up' }]);
    });

    it('does not hang up for a silence after a plain thanks', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prego. Posso esserle utile in altro?' }]]);
        const t = setup({ llm, cascade: cascadeConfig({ endCall: { farewellSilenceMs: 200 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Ah, ok, grazie.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        await new Promise((r) => setTimeout(r, 600));
        expect(t.recorder.ofType('cascade_end_call')).toEqual([]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('waits for a caller still talking when the wait ends, then answers their turn', async () => {
        const llm = new FakeLlm([
            [{ kind: 'text', text: 'Arrivederci.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }],
            [{ kind: 'text', text: 'Sì, mi dica.' }],
        ]);
        const t = setup({ llm, cascade: cascadeConfig({ endCall: { afterSpeechMs: 100 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Va bene, arrivederci.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        // The caller starts again before the drop; the words come later than the wait.
        say(t.stt, { kind: 'turn_start' });
        await new Promise((r) => setTimeout(r, 400));
        say(t.stt, { kind: 'text', text: 'Ah, aspetti, un dubbio.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.includes('Sì, mi dica.'));
        expect(t.recorder.ofType('cascade_end_call')).toMatchObject([{ farewell: true, outcome: 'kept_open' }]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('says a goodbye when the model hangs up without a word', async () => {
        const llm = new FakeLlm([[{ kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Può chiudere.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('agent_hangup');
        expect(t.tts().generations).toEqual(['Arrivederci.']);
    });

    it('keeps the call open when the caller interrupts the goodbye', async () => {
        const llm = new FakeLlm([
            [{ kind: 'text', text: 'Arrivederci e buona giornata.' }, { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] }],
            [{ kind: 'text', text: 'Mi dica.' }],
        ]);
        const t = setup({ llm, ttsAudioMs: 3000 });
        let ended = false;
        void t.done.then(() => {
            ended = true;
        });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Grazie, è tutto.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5);
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Aspetti, ho un dubbio.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.ttsConnections.some((c) => c.generations.includes('Mi dica.')));
        await new Promise((r) => setTimeout(r, 1000));
        expect(ended).toBe(false);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('asks whether the caller is still there after a silence, then says goodbye and hangs up', async () => {
        const llm = new FakeLlm([]);
        const t = setup({ llm, welcome: 'Buongiorno.', cascade: cascadeConfig({ idle: { promptAfterMs: 300, hangupAfterMs: 300 }, endCall: { afterSpeechMs: 0 } }) });
        expect(await t.done).toBe('idle_hangup');
        expect(t.tts().generations).toEqual(['Buongiorno.', 'È ancora in linea?', 'Non la sento più, chiudo la chiamata. Arrivederci.']);
        expect(llm.requests).toHaveLength(0);
    });

    it('answers the caller instead of hanging up when they speak after the question', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Bene, mi dica.' }]]);
        const t = setup({ llm, welcome: 'Buongiorno.', cascade: cascadeConfig({ idle: { promptAfterMs: 300, hangupAfterMs: 600 } }) });
        await waitFor(() => t.tts().generations.length === 2);
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Sì, ci sono.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.includes('Bene, mi dica.'));
        // No earlier turn: the question is not in the history (it must not open with the assistant).
        expect(llm.requests[0]?.slice(1)).toEqual([{ role: 'user', content: 'Sì, ci sono.' }]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('answers a one-word turn said over the last second of the reply', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Vuole altro?' }], [{ kind: 'text', text: 'Allora a presto.' }]]);
        const t = setup({ llm, ttsAudioMs: 600 });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5 && t.recorder.ofType('cascade_turn').length === 1);
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'No.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => llm.requests.length === 2);
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'No.' });
        t.hangup.abort();
        await t.done;
    });

    it('resumes after resumeAfterMs when only the local VAD heard a voice', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Una risposta molto lunga.' }]]);
        const t = setup({ llm, ttsAudioMs: 3000, cascade: cascadeConfig({ bargeIn: { resumeAfterMs: 150 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Mi spieghi tutto?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 5);
        t.speak(200);
        await waitFor(() => t.sink.clears >= 1);
        const loud = t.sink.loudWrites;
        await waitFor(() => t.recorder.ofType('cascade_barge_in').length === 1);
        expect(t.recorder.ofType('cascade_barge_in')[0]).toMatchObject({ source: 'local', audible: true, outcome: 'resumed', words: 0 });
        await waitFor(() => t.sink.loudWrites > loud + 3);
        t.hangup.abort();
        await t.done;
    });

    it('does not lose an answer not heard yet when a turn with no words starts', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Apriamo ' }, { kind: 'text', text: 'alle 9.' }]], 40);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'turn_end', reason: 'threshold' });
        say(t.stt, { kind: 'turn_start' }, { kind: 'turn_end', reason: 'threshold' }); // noise, no words
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts().generations[0]).toBe('Apriamo alle nove.');
        expect(llm.requests).toHaveLength(1);
        t.hangup.abort();
        await t.done;
    });

    it('takes one word as a new turn when the caller has not heard the answer yet', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Apriamo ' }, { kind: 'text', text: 'alle 9.' }], [{ kind: 'text', text: 'Il sabato no.' }]], 40);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari' }, { kind: 'turn_end', reason: 'threshold' });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: ' sabato?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 1);
        expect(t.tts().generations[0]).toBe('Il sabato no.');
        expect(JSON.stringify(llm.requests[1])).toContain('sabato?');
        t.hangup.abort();
        await t.done;
    });

    it('runs a tool once the turn is confirmed, with a filler, and answers with its result', async () => {
        const llm = new FakeLlm([
            [{ kind: 'tool_calls', calls: [{ id: 't1', name: 'cerca_informazioni_filiale', arguments: '{}' }] }],
            [{ kind: 'text', text: 'Apriamo alle 9.' }],
        ]);
        const cascade = cascadeConfig({ fakeTool: { enabled: true, delayMs: 50, fillerText: 'Un attimo.' } });
        const t = setup({ llm, cascade });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.tts().generations[0]).toBe('Un attimo. Apriamo alle nove.');
        const second = llm.requests[1] ?? [];
        expect(second.at(-1)).toMatchObject({ role: 'tool', toolCallId: 't1', name: 'cerca_informazioni_filiale' });
        const turn = t.recorder.ofType('cascade_turn')[0];
        expect(turn?.toolCalls).toBe(1);
        expect(turn?.toolMs).toBeGreaterThanOrEqual(40);
        t.hangup.abort();
        await t.done;
    });

    it('speaks a long reply as several generations, each closed at a sentence end (cascade.tts.chunkChars)', async () => {
        const llm = new FakeLlm([[
            { kind: 'text', text: 'Facciamo assistenza ' }, { kind: 'text', text: 'su computer e reti.' },
            { kind: 'text', text: ' Installiamo centralini. Curiamo la sicurezza ' }, { kind: 'text', text: 'informatica.' },
            { kind: 'text', text: ' Su cosa vuole sapere di più?' },
        ]]);
        const t = setup({ llm, cascade: cascadeConfig({ tts: { chunkChars: 30 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Che servizi offrite?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.tts().generations).toEqual([
            'Facciamo assistenza su computer e reti.',
            'Installiamo centralini. Curiamo la sicurezza informatica.',
            'Su cosa vuole sapere di più?',
        ]);
        expect(t.ttsConnections).toHaveLength(1);
        // One tts_usage per generation, with its own characters; one turn, after the last.
        expect(t.recorder.ofType('tts_usage').map((u) => u.charsSent)).toEqual([39, 57, 28]);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ cancelled: false, agentChars: 126 });
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('closes a generation at a sentence end that ends a streamed piece', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Siamo in via Roma, a Cremona.' }, { kind: 'text', text: ' Il parcheggio è in piazza.' }]]);
        const t = setup({ llm, cascade: cascadeConfig({ tts: { chunkChars: 20 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Dove siete?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.tts().generations).toEqual(['Siamo in via Roma, a Cremona.', 'Il parcheggio è in piazza.']);
        t.hangup.abort();
        await t.done;
    });

    it('hangs up only after the last generation of a long goodbye', async () => {
        const llm = new FakeLlm([[
            { kind: 'text', text: 'Grazie a lei per la chiamata. Le auguro una buona giornata. Arrivederci.' },
            { kind: 'tool_calls', calls: [{ id: 'e1', name: 'termina_chiamata', arguments: '{}' }] },
        ]]);
        const t = setup({ llm, cascade: cascadeConfig({ tts: { chunkChars: 20 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'È tutto, arrivederci.' }, { kind: 'turn_end', reason: 'threshold' });
        expect(await t.done).toBe('agent_hangup');
        expect(t.tts().generations).toEqual(['Grazie a lei per la chiamata.', 'Le auguro una buona giornata.', 'Arrivederci.']);
        expect(t.recorder.ofType('tts_usage')).toHaveLength(3);
    });

    it('reconnects the transcription after an error and asks the caller to repeat the turn it cut', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Apriamo alle 9.' }]]);
        const t = setup({ llm, welcome: 'Buongiorno.' });
        await waitFor(() => t.tts().generations.length === 1);
        // F2 call 7: an error event, then the connection is gone.
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Vorrei sapere' }, { kind: 'error', message: 'the streaming transcription engine is unavailable' });
        await waitFor(() => t.recorder.ofType('stt_recovery').length === 1);
        expect(t.stt.closed).toBe(true);
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'recovered', attempts: 1, apologized: false, turnLost: true });
        expect(t.recorder.ofType('call_error').map((e) => [e.code, e.fatal])).toEqual([['stt_error', false], ['stt_lost', false]]);
        await waitFor(() => t.tts().generations.length === 2);
        expect(t.tts().generations[1]).toBe('Mi scusi, non ho sentito bene. Può ripetere, per favore?');
        // The new connection is heard; the cut words are not answered.
        const next = t.sttConnections[1] as FakeStt;
        t.speak(100);
        await waitFor(() => next.audioBytes > 0);
        say(next, { kind: 'turn_start' }, { kind: 'text', text: 'A che ora aprite?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.tts().generations.length === 3);
        expect(llm.requests[0]?.filter((m) => m.role === 'user')).toEqual([{ role: 'user', content: 'A che ora aprite?' }]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('reconnects without a word when the caller was silent and the connection fails on send', async () => {
        const t = setup({ llm: new FakeLlm([]) });
        t.stt.failSend = true;
        t.speak(60);
        await waitFor(() => t.recorder.ofType('stt_recovery').length === 1);
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'recovered', turnLost: false, apologized: false });
        await new Promise((r) => setTimeout(r, 200));
        expect(t.spoken()).toEqual([]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('apologizes while the transcription stays down, then says it is back', async () => {
        const t = setup({ llm: new FakeLlm([]), sttReconnectFails: (n) => n <= 2, cascade: cascadeConfig({ sttRecovery: { apologyAfterMs: 100 } }) });
        say(t.stt, { kind: 'error', message: 'the streaming transcription engine is unavailable' });
        await waitFor(() => t.recorder.ofType('stt_recovery').length === 1, 4000);
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'recovered', attempts: 3, apologized: true });
        await waitFor(() => t.spoken().length === 2);
        expect(t.spoken()).toEqual(['Mi scusi, ho un piccolo problema tecnico. Un attimo, per favore.', "Eccomi, mi scusi per l'attesa. Può ripetere, per favore?"]);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('says goodbye and hangs up when the transcription does not come back', async () => {
        const cascade = cascadeConfig({ sttRecovery: { apologyAfterMs: 100, giveUpMs: 800 }, endCall: { afterSpeechMs: 0 } });
        const t = setup({ llm: new FakeLlm([]), sttReconnectFails: () => true, cascade });
        say(t.stt, { kind: 'error', message: 'the streaming transcription engine is unavailable' });
        expect(await t.done).toBe('stt_failed');
        expect(t.spoken()[0]).toBe('Mi scusi, ho un piccolo problema tecnico. Un attimo, per favore.');
        expect(t.spoken()[1]).toContain('La preghiamo di richiamare tra qualche minuto.');
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'gave_up', apologized: true });
        expect(t.recorder.ofType('call_error').filter((e) => e.fatal).map((e) => e.code)).toEqual(['stt_failed']);
    });

    it('ends the call at once on a lost transcription when sttRecovery.giveUpMs is 0', async () => {
        const t = setup({ llm: new FakeLlm([]), cascade: cascadeConfig({ sttRecovery: { giveUpMs: 0 } }) });
        say(t.stt, { kind: 'error', message: 'gone' });
        expect(await t.done).toBe('stt_failed');
        expect(t.sttConnections).toHaveLength(1);
    });

    it('ends with init_failed when transcription cannot connect, closing the speech connection', async () => {
        const t = setup({ llm: new FakeLlm([]), sttFails: true });
        expect(await t.done).toBe('init_failed');
        expect(t.recorder.ofType('call_error')[0]).toMatchObject({ stage: 'init', fatal: true });
        expect(t.tts().closed).toBe(true);
    });
});

describe('CascadeEngine speculative synthesis (cascade.speculativeTts)', () => {
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const speculative = (): CascadeConfig => cascadeConfig({ speculativeTts: true });

    it('is off by default: nothing is synthesized before the turn is confirmed', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Dalle 9.' }]]);
        const t = setup({ llm });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari?' }, { kind: 'eager_end' });
        await waitFor(() => llm.requests.length === 1);
        await sleep(40);
        expect(t.tts().texts).toEqual([]);
        say(t.stt, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ speculativeTts: false, audioReadyBeforeConfirm: false, specTtsSavedMs: 0, audioReleasedAt: null });
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ specTtsGenerations: 0, specTtsDiscarded: 0, ttsCharsDiscarded: 0, ttsReopened: 0 });
    });

    it('holds the audio synthesized on the eager end and plays it as soon as the turn is confirmed', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Dalle 9. ' }, { kind: 'text', text: 'Fino alle 18.' }]]);
        const t = setup({ llm, cascade: speculative() });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari?' }, { kind: 'eager_end' });
        await waitFor(() => t.tts().generations.length === 1); // synthesized and closed before the turn end
        await sleep(30);
        expect(t.sink.loudWrites).toBe(0); // ...but not played
        say(t.stt, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.sink.loudWrites > 0 && t.recorder.ofType('cascade_turn').length === 1);
        const turn = t.recorder.ofType('cascade_turn')[0];
        expect(turn).toMatchObject({ turn: 1, speculativeTts: true, audioReadyBeforeConfirm: true, specTtsDiscarded: 0, ttsReopened: 0, firstSentenceChars: 8, cancelled: false });
        expect(turn?.ttsStartAt).toBeLessThan(turn?.turnEndAt ?? 0);
        expect(turn?.audioReleasedAt).toBeGreaterThanOrEqual(turn?.turnEndAt ?? Infinity);
        expect(turn?.specTtsSavedMs).toBeGreaterThan(0);
        expect(t.ttsConnections).toHaveLength(1);
        expect(t.recorder.ofType('tts_usage').map((u) => [u.charsSent, u.speculative])).toEqual([[31, true]]); // 'Dalle nove. Fino alle diciotto.'
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ specTtsGenerations: 1, specTtsDiscarded: 0, ttsCharsDiscarded: 0, ttsReopened: 0, ttsChars: 31 });
    });

    it('discards the audio with the answer on turn.resume and reopens the connection of a generation in progress', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prima.' }], [{ kind: 'text', text: 'Seconda.' }]], 30);
        const t = setup({ llm, cascade: speculative(), holdDone: true });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari' }, { kind: 'eager_end' });
        await waitFor(() => t.tts().texts.length === 1); // speculative synthesis on the first connection
        const first = t.tts();
        say(t.stt, { kind: 'resume' }, { kind: 'text', text: ' il sabato?' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.ttsConnections.length === 2);
        expect(first.closed).toBe(true);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.tts().generations).toEqual(['Seconda.']);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ speculativeDiscarded: 1, specDiscardedResume: 1, specTtsDiscarded: 1, ttsReopened: 1, speculativeTts: false }); // confirmed before its first word
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ specTtsGenerations: 1, specTtsDiscarded: 1, ttsCharsDiscarded: 6, ttsReopened: 1, ttsChars: 14 });
    });

    it('answers the longer text when words change after the eager end; a finished generation needs no new connection', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prima.' }], [{ kind: 'text', text: 'Giusta.' }]]);
        const t = setup({ llm, cascade: speculative() });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari' }, { kind: 'eager_end' });
        await waitFor(() => t.tts().generations.length === 1);
        await sleep(20); // its `done` has arrived
        say(t.stt, { kind: 'text', text: ' di Cremona?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1 && t.sink.loudWrites > 0);
        expect(t.ttsConnections).toHaveLength(1);
        expect(t.tts().generations).toEqual(['Prima.', 'Giusta.']);
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'Orari di Cremona?' });
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ specDiscardedText: 1, specTtsDiscarded: 1, ttsReopened: 0, agentChars: 7 });
        // Only the right answer is in the history.
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ specTtsDiscarded: 1, ttsCharsDiscarded: 6 });
    });

    it('never plays held audio when the caller goes on talking, then answers the whole turn', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prima.' }], [{ kind: 'text', text: 'Seconda.' }], [{ kind: 'text', text: 'Terza.' }]]);
        const t = setup({ llm, cascade: speculative() });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Quali orari' }, { kind: 'eager_end' });
        await waitFor(() => t.tts().generations.length === 1);
        await sleep(20);
        say(t.stt, { kind: 'resume' });
        await sleep(60);
        expect(t.sink.loudWrites).toBe(0);
        say(t.stt, { kind: 'text', text: ' il sabato?' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1 && t.sink.loudWrites > 0);
        expect(llm.requests).toHaveLength(2);
        expect(t.tts().generations).toEqual(['Prima.', 'Seconda.']);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ specDiscardedResume: 1, specTtsDiscarded: 1, ttsReopened: 0 });
        // The next turn works as usual on the same connection.
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Grazie.' }, { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 2);
        expect(t.tts().generations.at(-1)).toBe('Terza.');
        t.hangup.abort();
        await t.done;
    });

    it('runs functions only after the confirmation even when the text before them was synthesized', async () => {
        const llm = new FakeLlm([
            [{ kind: 'text', text: 'Controllo. ' }, { kind: 'tool_calls', calls: [{ id: 'c1', name: 'cerca_informazioni_filiale', arguments: '{}' }] }],
            [{ kind: 'text', text: 'Dalle 9.' }],
        ]);
        const t = setup({ llm, cascade: cascadeConfig({ speculativeTts: true, fakeTool: { enabled: true, delayMs: 0 } }) });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Orari?' }, { kind: 'eager_end' });
        await waitFor(() => t.tts().texts.length === 1);
        await sleep(40);
        expect(llm.requests).toHaveLength(1); // the tool has not run
        say(t.stt, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.requests).toHaveLength(2);
        expect(t.tts().generations).toEqual(['Controllo. Dalle nove.']);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ toolCalls: 1, speculativeTts: true });
        t.hangup.abort();
        await t.done;
    });
});

describe('CascadeEngine languages (phase 0c)', () => {
    const multi = (overrides: Record<string, unknown> = {}): CascadeConfig => cascadeConfig({
        languages: { enabled: ['it', 'en'] },
        tts: { voices: { en: 'v-en' } },
        ...overrides,
    });
    const english = (stt: FakeStt): void => say(stt,
        { kind: 'turn_start' }, { kind: 'text', text: 'Hello, could you tell me ' }, { kind: 'text', text: 'your opening hours, please?' },
        { kind: 'eager_end' }, { kind: 'turn_end', reason: 'threshold' });

    it('with one language changes nothing: no language line, no language events, configured voice', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Siamo aperti dalle 9.' }]]);
        const t = setup({ llm });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.requests[0]?.[0]?.content).not.toContain('Lingua della conversazione');
        expect(t.ttsConnections.map((c) => c.voice)).toEqual([undefined]);
        expect(t.recorder.ofType('language_detected')).toHaveLength(0);
        expect(t.recorder.ofType('cascade_turn')[0]?.language).toBeUndefined();
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]?.voiceSwitches).toBeUndefined();
    });

    it('answers an English turn in English with the English voice, after an Italian welcome', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const t = setup({ llm, welcome: 'Buongiorno.', cascade: multi() });
        await waitFor(() => t.ttsConnections[0]?.generations.length === 1);
        expect(t.ttsConnections[0]?.generations[0]).toBe('Buongiorno.');
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        const system = llm.requests[0]?.[0]?.content ?? '';
        expect(system).toContain('Lingua della conversazione: inglese (en). Rispondi in inglese.');
        expect(system).toContain('Gli argomenti delle funzioni scrivili sempre in italiano');
        const en = t.ttsConnections.find((c) => c.voice === 'v-en');
        expect(en?.generations).toEqual(['We are open from nine.']);
        expect(t.ttsConnections[0]?.closed).toBe(true);
        expect(t.recorder.ofType('language_switch')[0]).toMatchObject({ turn: 1, from: 'it', to: 'en', reason: 'long_turn' });
        expect(t.recorder.ofType('language_detected')[0]).toMatchObject({ turn: 1, language: 'en', conversationLanguage: 'en' });
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ language: 'en', replyLanguage: 'en', voiceSwitched: true });
        await waitFor(() => t.recorder.ofType('voice_switch').length === 1);
        // Opened on the eager end, before the reply had text.
        expect(t.recorder.ofType('voice_switch')[0]).toMatchObject({ turn: 1, fromLanguage: 'it', toLanguage: 'en', preopened: true });
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ voiceSwitches: 1, ttsPreopened: 1 });
    });

    it('without preopenVoice opens the new voice when the reply needs it, and measures the wait', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const t = setup({ llm, cascade: multi({ languages: { enabled: ['it', 'en'], preopenVoice: false } }), ttsConnectMs: 60 });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('voice_switch').length === 1);
        const sw = t.recorder.ofType('voice_switch')[0];
        expect(sw).toMatchObject({ preopened: false });
        expect(sw?.waitMs).toBeGreaterThanOrEqual(50);
        expect(sw?.confirmToFirstAudioMs).toBeGreaterThanOrEqual(50);
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ voiceSwitches: 1, ttsPreopened: 0 });
    });

    it('keeps Italian, and the Italian voice, for English words in an Italian sentence', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Certo, gliela mandiamo.' }]]);
        const t = setup({ llm, cascade: multi() });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: "Mi mandate una email con la password dell'home banking?" }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.requests[0]?.[0]?.content).toContain('Lingua della conversazione: italiano (it).');
        expect(t.ttsConnections).toHaveLength(1);
        expect(t.recorder.ofType('language_switch')).toHaveLength(0);
        expect(t.recorder.ofType('language_detected')[0]).toMatchObject({ language: 'it', conversationLanguage: 'it', candidate: null });
        t.hangup.abort();
        await t.done;
    });

    it('opens the English voice in advance after one short English turn, and uses it on the second', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Prego.' }], [{ kind: 'text', text: 'Sure.' }]]);
        const t = setup({ llm, cascade: multi() });
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Thank you.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.recorder.ofType('language_detected')[0]).toMatchObject({ language: 'en', conversationLanguage: 'it', candidate: 'en' });
        expect(t.ttsConnections[0]?.generations).toEqual(['Prego.']); // still Italian
        await waitFor(() => t.ttsConnections.length === 2);
        expect(t.ttsConnections.map((c) => c.voice)).toEqual([undefined, 'v-en']); // opened in advance
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Yes, please.' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('voice_switch').length === 1);
        expect(t.recorder.ofType('language_switch')[0]).toMatchObject({ turn: 2, reason: 'consecutive' });
        expect(t.recorder.ofType('voice_switch')[0]).toMatchObject({ turn: 2, preopened: true });
        expect(t.recorder.ofType('voice_switch')[0]?.waitMs).toBeLessThan(5);
        expect(t.ttsConnections[1]?.generations).toEqual(['Sure.']);
        expect(t.ttsConnections).toHaveLength(2);
        t.hangup.abort();
        await t.done;
    });

    it('says the fixed phrases in the conversation language: configured, else built-in', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const cascade = multi({ idle: { promptAfterMs: 150, hangupAfterMs: 150 }, phrases: { en: { idlePrompt: 'Hello, still there?' } } });
        const t = setup({ llm, cascade, ttsAudioMs: 20 });
        english(t.stt);
        expect(await t.done).toBe('idle_hangup');
        const en = t.ttsConnections.find((c) => c.voice === 'v-en');
        // The configured idle question, then the built-in English goodbye, with the English voice.
        expect(en?.generations).toEqual(['We are open from nine.', 'Hello, still there?', "I can't hear you anymore, so I'll end the call. Goodbye."]);
        expect(t.tts()).toBe(en);
    });

    it('falls back to the Italian phrase, marked Italian (so spoken with the Italian voice), without a translation', () => {
        const cascade = cascadeConfig({ languages: { enabled: ['it', 'en', 'fr'] }, phrases: { fr: { goodbye: 'Au revoir.' } } });
        expect(phraseFor(cascade, 'goodbye', 'fr')).toEqual({ text: 'Au revoir.', language: 'fr' });
        expect(phraseFor(cascade, 'idleGoodbye', 'fr')).toEqual({ text: 'Non la sento più, chiudo la chiamata. Arrivederci.', language: 'it' });
        expect(phraseFor(cascade, 'sttApology', 'fr')).toEqual({ text: 'Mi scusi, ho un piccolo problema tecnico. Un attimo, per favore.', language: 'it' });
        expect(phraseFor(cascade, 'thanksReply', 'en')).toEqual({ text: "You're welcome. Is there anything else I can help you with?", language: 'en' });
        expect(phraseFor(cascade, 'thanksReply', 'it')).toEqual({ text: 'Prego. Posso esserle utile in altro?', language: 'it' });
    });

    it('records take_message with the language and length of each argument, never the text', async () => {
        const args = JSON.stringify({ nome: 'John Smith', telefono: '333 1234567', fascia_oraria: 'this afternoon', messaggio: 'Il cliente chiede di essere richiamato per un preventivo.' });
        const llm = new FakeLlm([
            [{ kind: 'tool_calls', calls: [{ id: 't1', name: 'take_message', arguments: args }] }],
            [{ kind: 'text', text: 'I have taken your message.' }],
        ]);
        const t = setup({ llm, cascade: multi({ takeMessage: { enabled: true } }) });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.toolNames[0]).toContain('take_message');
        expect(llm.requests[1]?.at(-1)).toMatchObject({ role: 'tool', content: '{"esito":"messaggio registrato"}' });
        const fc = t.recorder.ofType('function_call')[0];
        expect(fc).toMatchObject({ name: 'take_message', argsValid: true, conversationLanguage: 'en' });
        expect(fc?.args['messaggio']).toEqual({ chars: 57, language: 'it' });
        expect(fc?.args['telefono']?.language).toBeNull();
        expect(JSON.stringify(fc)).not.toContain('preventivo');
        t.hangup.abort();
        await t.done;
    });

    it('with a fixed transcription language reopens it in the new language and moves the audio once the caller is silent', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }], [{ kind: 'text', text: 'On Saturday too.' }]]);
        const t = setup({ llm, cascade: multi(), sttLanguage: 'it' });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('stt_switch').length === 1);
        expect(t.sttLanguages.slice(1)).toEqual(['en']);
        expect(t.recorder.ofType('stt_switch')[0]).toMatchObject({ turn: 1, from: 'it', to: 'en' });
        const en = t.sttConnections[1] as FakeStt;
        // The old stream is ended; caller audio now goes to the new one and its turns are answered.
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        t.speak(200);
        await waitFor(() => en.audioBytes > 0);
        say(en, { kind: 'turn_start' }, { kind: 'text', text: 'And are you open on Saturday?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 2);
        expect(llm.requests[1]?.at(-1)).toEqual({ role: 'user', content: 'And are you open on Saturday?' });
        // Events still coming from the replaced stream are ignored.
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Ciao.' }, { kind: 'turn_end', reason: 'threshold' });
        await new Promise((r) => setTimeout(r, 50));
        expect(t.recorder.ofType('cascade_turn')).toHaveLength(2);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ sttReopened: 1 });
    });

    /* ---- prototype integration: 0b + F2 + 0c together ---- */

    it('reopens a lost transcription in English during an English conversation, and apologizes in English', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        // Attempt 1 = the English stream of the switch; 2 and 3 (reconnections) fail, 4 succeeds.
        const t = setup({ llm, cascade: multi({ sttRecovery: { apologyAfterMs: 100 } }), sttLanguage: 'it', sttReconnectFails: (n) => n === 2 || n === 3 });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('stt_switch').length === 1);
        const en = t.sttConnections[1] as FakeStt;
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1 && t.spoken().length === 1);
        say(en, { kind: 'error', message: 'the streaming transcription engine is unavailable' });
        await waitFor(() => t.recorder.ofType('stt_recovery').length === 1, 4000);
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'recovered', attempts: 3, apologized: true });
        // Every stream after the first in the conversation language: the switch, then the recovery.
        expect(t.sttLanguages).toEqual([undefined, 'en', 'en']);
        expect(t.recorder.ofType('stt_switch')).toHaveLength(1);
        await waitFor(() => t.spoken().length === 3);
        expect(t.spoken().slice(1)).toEqual(["I'm sorry, I have a small technical problem. One moment, please.", "I'm back, sorry for the wait. Could you repeat that, please?"]);
        // Said with the English voice.
        expect(t.ttsConnections.filter((c) => c.voice === 'v-en').flatMap((c) => c.generations)).toHaveLength(3);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('opens one stream only when the transcription is lost while the English one is opening', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const t = setup({ llm, cascade: multi(), sttLanguage: 'it', sttConnectMs: 150 });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('language_switch').length === 1);
        expect(t.sttConnections).toHaveLength(2); // the English stream, still opening
        say(t.stt, { kind: 'error', message: 'the streaming transcription engine is unavailable' });
        await waitFor(() => t.recorder.ofType('stt_recovery').length === 1);
        expect(t.recorder.ofType('stt_recovery')[0]).toMatchObject({ outcome: 'recovered', attempts: 1 });
        expect(t.sttConnections).toHaveLength(2);
        expect(t.sttLanguages).toEqual([undefined, 'en']);
        expect(t.recorder.ofType('stt_switch')[0]).toMatchObject({ from: 'it', to: 'en' });
        expect(t.recorder.ofType('call_error').map((e) => e.code)).not.toContain('stt_reconnect_failed');
        // The recovered stream is the one heard.
        const en = t.sttConnections[1] as FakeStt;
        t.speak(100);
        await waitFor(() => en.audioBytes > 0);
        t.hangup.abort();
        expect(await t.done).toBe('caller_hangup');
    });

    it('recognizes an English farewell, and tells the model the English answer to a plain thanks', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }], [{ kind: 'text', text: 'Goodbye, have a nice day!' }]]);
        const t = setup({ llm, cascade: multi({ endCall: { farewellSilenceMs: 300 } }) });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(llm.requests[0]?.[0]?.content).toContain("rispondi «You're welcome. Is there anything else I can help you with?»");
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Thank you, bye.' }, { kind: 'turn_end', reason: 'threshold' });
        // The model said goodbye without the function: the farewell makes the silence end the call.
        expect(await t.done).toBe('farewell_silence');
        expect(t.recorder.ofType('cascade_end_call')[0]).toMatchObject({ reason: 'farewell_silence', farewell: true });
    });

    it('adds the farewells of the other enabled languages, configured or built-in', () => {
        const words = farewellsFor(multi());
        expect(words).toEqual(expect.arrayContaining(['arrivederci', 'bye', 'goodbye']));
        expect(farewellsFor(cascadeConfig())).not.toContain('bye');
        expect(farewellsFor(multi({ phrases: { en: { farewells: ['cheers'] } } }))).toContain('cheers');
        expect(farewellsFor(multi({ phrases: { en: { farewells: ['cheers'] } } }))).not.toContain('bye');
    });

    it('keeps the digits of an English reply, and says them in words in an Italian one', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'Call us at 0372 123456, we open at 9:30.' }], [{ kind: 'text', text: 'Apriamo alle 9:30.' }]]);
        const t = setup({ llm, cascade: multi() });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        await waitFor(() => t.spoken().length === 1);
        expect(t.spoken()[0]).toBe('Call us at 0372 123456, we open at 9:30.');
        say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Grazie, e domani a che ora aprite la sede?' }, { kind: 'turn_end', reason: 'threshold' });
        await waitFor(() => t.spoken().length === 2);
        expect(t.spoken()[1]).toBe('Apriamo alle nove e trenta.');
        t.hangup.abort();
        await t.done;
    });

    it('speaks every chunk of a long reply after a voice switch with the new voice, on one connection', async () => {
        const long = 'We are open from nine to one. In the afternoon from two to six. On Saturday and Sunday we are closed.';
        const llm = new FakeLlm([[{ kind: 'text', text: long }]]);
        const t = setup({ llm, cascade: multi({ tts: { voices: { en: 'v-en' }, chunkChars: 20 } }) });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        const en = t.ttsConnections.filter((c) => c.voice === 'v-en');
        expect(en).toHaveLength(1);
        expect(en[0]?.generations).toEqual(['We are open from nine to one.', 'In the afternoon from two to six.', 'On Saturday and Sunday we are closed.']);
        expect(t.ttsConnections[0]?.generations).toEqual([]);
        expect(t.recorder.ofType('voice_switch')).toHaveLength(1);
        expect(t.recorder.ofType('cascade_turn')[0]).toMatchObject({ cancelled: false, voiceSwitched: true });
        expect(t.recorder.ofType('tts_usage')).toHaveLength(3);
        t.hangup.abort();
        await t.done;
    });

    describe('system prompt order', () => {
        const instructions = "Sei l'assistente di IT Solutions. Rispondi in italiano, in modo cordiale e conciso.";
        const full = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
            llm: {
                openingHours: { weekly: { mon: ['09:00-13:00'] } },
                catalog: [{ category: 'Firewall', brands: ['Fortinet'] }],
            },
            takeMessage: { enabled: true },
            ...extra,
        });
        const order = (system: string, marks: string[]): number[] => marks.map((m) => system.indexOf(m));
        const marks = ['Sei l\'assistente', 'Stai parlando al telefono', 'Data e ora attuali', 'Prodotti e marchi', 'Quando il cliente vuole lasciare un messaggio', 'Chiama la funzione termina_chiamata', 'Hai già salutato'];

        it('with one language: instructions, style, opening and calendar, catalog, function rules, welcome', async () => {
            const llm = new FakeLlm([[{ kind: 'text', text: 'Siamo aperti.' }]]);
            const t = setup({ llm, welcome: 'Buongiorno.', instructions, cascade: cascadeConfig(full()) });
            say(t.stt, { kind: 'turn_start' }, { kind: 'text', text: 'Siete aperti?' }, { kind: 'turn_end', reason: 'threshold' });
            await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
            const system = llm.requests[0]?.[0]?.content ?? '';
            const at = order(system, marks);
            expect(at.every((i) => i >= 0)).toBe(true);
            expect([...at].sort((a, b) => a - b)).toEqual(at);
            expect(system.indexOf('Calendario') === -1 || system.indexOf('Data e ora attuali') < system.indexOf('Prodotti e marchi')).toBe(true);
            expect(system).toContain('Rispondi in italiano, in modo cordiale');
            expect(system).toContain('rispondi «Prego. Posso esserle utile in altro?»');
            expect(system).not.toContain('Lingua della conversazione');
            expect(system.trimEnd().endsWith('"Buongiorno."')).toBe(true);
            t.hangup.abort();
            await t.done;
        });

        it('with more languages: the same order, the multilingual instruction and language line last, no "Rispondi in italiano"', async () => {
            const llm = new FakeLlm([[{ kind: 'text', text: 'We are open.' }]]);
            const t = setup({ llm, welcome: 'Buongiorno.', instructions, cascade: multi(full()) });
            english(t.stt);
            await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
            const system = llm.requests[0]?.[0]?.content ?? '';
            const at = order(system, [...marks, "Il cliente può parlare in un'altra lingua"]);
            expect(at.every((i) => i >= 0)).toBe(true);
            expect([...at].sort((a, b) => a - b)).toEqual(at);
            expect(system.trimEnd().endsWith('Lingua della conversazione: inglese (en). Rispondi in inglese.')).toBe(true);
            expect(system).toContain("Sei l'assistente di IT Solutions. Rispondi in modo cordiale e conciso.");
            expect(system).not.toMatch(/Rispondi in italiano/);
            t.hangup.abort();
            await t.done;
        });

        it('takes only the Italian-language rule out of the instructions', () => {
            expect(withoutItalianRule('Sei un assistente. Rispondi in italiano. Sii breve.')).toBe('Sei un assistente. Sii breve.');
            expect(withoutItalianRule('Rispondi sempre in italiano.\nSii breve.')).toBe('Sii breve.');
            expect(withoutItalianRule('Rispondi in italiano, in modo cordiale e conciso.')).toBe('Rispondi in modo cordiale e conciso.');
            expect(withoutItalianRule('Sei un assistente. Rispondi brevemente.')).toBe('Sei un assistente. Rispondi brevemente.');
        });
    });

    it('take_message: a message needs no number, a callback needs number and time slot, never empty', () => {
        expect(missingMessageFields(JSON.stringify({ nome: 'Mario Rossi', messaggio: 'Chiede la fattura.', ricontatto: false }))).toEqual([]);
        expect(missingMessageFields(JSON.stringify({ nome: 'Mario Rossi', messaggio: 'Vuole un preventivo.', ricontatto: true }))).toEqual(['telefono', 'fascia_oraria']);
        expect(missingMessageFields(JSON.stringify({ nome: 'Mario Rossi', messaggio: 'Preventivo.', ricontatto: true, telefono: ' ', fascia_oraria: 'domani mattina' }))).toEqual(['telefono']);
        expect(missingMessageFields(JSON.stringify({ nome: '', messaggio: 'x', ricontatto: false }))).toEqual(['nome']);
        expect(missingMessageFields('not json')).toEqual(['nome', 'messaggio']);
    });

    it('take_message: a callback without its number is not registered, the model is told what is missing', async () => {
        const args = JSON.stringify({ nome: 'John Smith', messaggio: 'Il cliente chiede un preventivo.', ricontatto: true, fascia_oraria: 'domani pomeriggio' });
        const llm = new FakeLlm([
            [{ kind: 'tool_calls', calls: [{ id: 't1', name: 'take_message', arguments: args }] }],
            [{ kind: 'text', text: 'Could you give me your phone number?' }],
        ]);
        const t = setup({ llm, cascade: multi({ takeMessage: { enabled: true } }) });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        const tool = llm.requests[1]?.at(-1);
        expect(tool).toMatchObject({ role: 'tool' });
        expect(JSON.parse(String(tool?.content))).toMatchObject({ esito: 'non registrato', mancano: ['telefono'] });
        expect(llm.requests[0]?.[0]?.content).toContain('non chiamarla mai con il numero o la fascia vuoti');
        t.hangup.abort();
        await t.done;
    });

    it('with auto transcription does not reopen it', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const t = setup({ llm, cascade: multi() });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.sttConnections).toHaveLength(1);
        t.hangup.abort();
        await t.done;
    });

    it('rejects a default language that is not enabled', () => {
        expect(() => cascadeConfig({ languages: { enabled: ['en'], default: 'it' } })).toThrow(/languages.default/);
    });
});

describe('config', () => {
    it('defaults to the managed engine and fills the cascade defaults', () => {
        const config = parseConfig({
            pbxBase: 'https://pbx.example.com',
            agent: { appId: 'aiagent' },
            mistral: { instructions: 'x', tts: { voiceId: 'v' } },
        });
        expect(config.engine).toBe('managed');
        expect(config.cascade).toMatchObject({ startOn: 'eager_end', stt: { sampleRate: 16000 }, tts: { sampleRate: 24000 }, bargeIn: { minWords: 2, resumeAfterMs: 1500 } });
        expect(config.bridge.localBargeInDbfs).toBeUndefined();
        expect(config.cascade).toMatchObject({ endCall: { enabled: true, name: 'termina_chiamata' }, idle: { promptAfterMs: 10000, hangupAfterMs: 10000 }, llm: { timeZone: 'Europe/Rome' } });
        expect(() => cascadeConfig({ llm: { timeZone: 'Marte/Base' } })).toThrow();
        expect(TCX_FRAME_SAMPLES * (config.cascade.stt.sampleRate / 8000)).toBe(320);
    });

    it('defaults to the configuration kept after the F2 phone test (A)', () => {
        const config = parseConfig({ pbxBase: 'https://pbx.example.com', agent: { appId: 'aiagent' }, mistral: { instructions: 'x', tts: { voiceId: 'v' } } });
        expect(config.cascade.stt.targetStreamingDelayMs).toBe(160);
        expect(config.cascade.stt.turnDetection).toEqual({});
        expect(config.cascade.endSettleMs).toBe(50);
        expect(cascadeModels(config).llm).toBe('mistral-small-2603');
        expect(cascadeModels({ ...config, mistral: { ...config.mistral, llmModel: 'ministral-14b-2512' } }).llm).toBe('ministral-14b-2512');
    });

    it('sends the transcription context bias only when configured', () => {
        expect(sttSessionOptions(cascadeConfig().stt, 'it')).not.toHaveProperty('contextBias');
        const stt = cascadeConfig({ stt: { contextBias: ['tecnico', 'Microsoft 365'], turnDetection: { endThreshold: 0.4 } } }).stt;
        expect(sttSessionOptions(stt, 'it')).toMatchObject({ language: 'it', contextBias: ['tecnico', 'Microsoft 365'], turnDetection: { endThreshold: 0.4 } });
        // Every connection gets it: a stream reopened in English (language switch or recovery), and auto.
        expect(sttSessionOptions(stt, 'en')).toMatchObject({ language: 'en', contextBias: ['tecnico', 'Microsoft 365'] });
        expect(sttSessionOptions(stt, undefined)).not.toHaveProperty('language');
        expect(sttSessionOptions(stt, undefined)).toMatchObject({ contextBias: ['tecnico', 'Microsoft 365'] });
        expect(() => cascadeConfig({ stt: { contextBias: [''] } })).toThrow();
    });

    it('asks the model to speak for the company in the first person plural', () => {
        expect(cascadeConfig().llm.phoneStyle).toContain('prima persona plurale');
    });
});

describe('firstSentenceLength', () => {
    it('counts up to the first sentence end, or the whole text', () => {
        expect(firstSentenceLength('Dalle 9. Fino alle 18.')).toBe(8);
        expect(firstSentenceLength('  Certo! Ecco')).toBe(6);
        expect(firstSentenceLength('Alle 9.30 apriamo')).toBe(17);
        expect(firstSentenceLength('Nessun punto ')).toBe(12);
        expect(firstSentenceLength('')).toBe(0);
    });
});

describe('cascade.speculativeTts', () => {
    it('is off by default', () => {
        const config = parseConfig({ pbxBase: 'https://pbx.example.com', agent: { appId: 'aiagent' }, engine: 'cascade', mistral: { instructions: 'x', tts: { voiceId: 'v' } } });
        expect(config.cascade.speculativeTts).toBe(false);
    });
});
