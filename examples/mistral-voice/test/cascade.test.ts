import { describe, expect, it } from 'vitest';
import { Float32Carry, TCX_FRAME_SAMPLES, float32LeToInt16, rmsDbfs } from '../src/audio/pcm.ts';
import { IntegerDownsampler, IntegerUpsampler, Upsampler6x, createUpsampler } from '../src/audio/resampler.ts';
import { AgentCallMeter } from '../src/bridge/agent-call-meter.ts';
import { TcxAudioInterface } from '../src/bridge/tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from '../src/bridge/tcx-audio-interface.ts';
import { parseConfig } from '../src/config.ts';
import type { CascadeConfig } from '../src/config.ts';
import { CascadeEngine } from '../src/engine/cascade/cascade-engine.ts';
import { ToolCallAccumulator, mapSttEvent, mapTtsEvent, rawDoneUsage } from '../src/engine/cascade/mistral-adapters.ts';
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
    sendAudio(pcm: Uint8Array): Promise<void> {
        this.audioBytes += pcm.byteLength;
        return Promise.resolve();
    }
    end(): Promise<void> {
        // Mistral reports whole seconds (preflight 2026-12-03: 4 s for 4.1-4.7 s sent).
        this.queue.push({ kind: 'done', audioSeconds: 1 });
        return Promise.resolve();
    }
    close(): Promise<void> {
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

function setup(opts: { llm: FakeLlm; cascade?: CascadeConfig; ttsAudioMs?: number; holdDone?: boolean; welcome?: string; sttFails?: boolean; wallClock?: () => Date; ttsConnectMs?: number; sttLanguage?: string }) {
    const recorder = new MemoryRecorder();
    const stt = new FakeStt();
    const caller = scriptedCaller();
    const ttsConnections: FakeTts[] = [];
    /** Transcription streams opened after the first one, with the language asked for. */
    const sttConnections: { language: string | undefined; stt: FakeStt }[] = [];
    const sink = new FakeSink();
    const engine = new CascadeEngine({
        stt: (language?: string) => {
            if (opts.sttFails === true) return Promise.reject(new Error('401'));
            if (language === undefined) return Promise.resolve(stt);
            const s = new FakeStt();
            sttConnections.push({ language, stt: s });
            return Promise.resolve(s);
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
        settings: { instructions: 'Sei un assistente.', welcomeMessage: opts.welcome, allowInterruptions: true },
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
    return { recorder, stt, sttConnections, ttsConnections, sink, done, hangup, speak: caller.speak, tts: () => ttsConnections.at(-1) as FakeTts };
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
        expect(t.tts().generations[1]).toBe('Siamo aperti dalle 9.');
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
        expect(usage).toMatchObject({ sttUsageAudioSeconds: 1, llmRequests: 1, llmPromptTokens: 40, llmCompletionTokens: 6, ttsChars: 32 });
        // Audio sent is measured from the bytes (16-bit at 16 kHz), not from the provider's whole seconds.
        expect(usage?.sttAudioMs).not.toBe(1000);
        expect(usage?.sttAudioMs).toBeCloseTo((t.stt.audioBytes / 2 / 16_000) * 1000, 1);
        expect(t.tts().closed).toBe(true);
        // One tts_usage per generation: characters sent and audio received (the fake sends no usage).
        const ttsUsage = t.recorder.ofType('tts_usage');
        expect(ttsUsage.map((u) => [u.charsSent, u.usageSource, u.speculative])).toEqual([[11, 'none', false], [21, 'none', false]]);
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
        t.hangup.abort();
        await t.done;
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
        expect(t.tts().generations[0]).toBe('Apriamo alle 9.');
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
        expect(t.tts().generations[0]).toBe('Un attimo. Apriamo alle 9.');
        const second = llm.requests[1] ?? [];
        expect(second.at(-1)).toMatchObject({ role: 'tool', toolCallId: 't1', name: 'cerca_informazioni_filiale' });
        const turn = t.recorder.ofType('cascade_turn')[0];
        expect(turn?.toolCalls).toBe(1);
        expect(turn?.toolMs).toBeGreaterThanOrEqual(40);
        t.hangup.abort();
        await t.done;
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
        expect(t.recorder.ofType('tts_usage').map((u) => [u.charsSent, u.speculative])).toEqual([[22, true]]);
        t.hangup.abort();
        await t.done;
        expect(t.recorder.ofType('call_usage')[0]).toMatchObject({ specTtsGenerations: 1, specTtsDiscarded: 0, ttsCharsDiscarded: 0, ttsReopened: 0, ttsChars: 22 });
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
        expect(t.tts().generations).toEqual(['Controllo. Dalle 9.']);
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

    it('says the fixed phrases in the conversation language, in Italian when a translation is missing', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const cascade = multi({ idle: { promptAfterMs: 150, hangupAfterMs: 150 }, phrases: { en: { idlePrompt: 'Are you still there?' } } });
        const t = setup({ llm, cascade, ttsAudioMs: 20 });
        english(t.stt);
        expect(await t.done).toBe('idle_hangup');
        const en = t.ttsConnections.find((c) => c.voice === 'v-en');
        expect(en?.generations).toEqual(['We are open from nine.', 'Are you still there?']);
        // No English goodbye configured: the Italian one, with the Italian voice (voice and text always agree).
        expect(t.tts().voice).toBeUndefined();
        expect(t.tts().generations).toEqual(['Non la sento più, chiudo la chiamata. Arrivederci.']);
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
        expect(t.sttConnections.map((c) => c.language)).toEqual(['en']);
        expect(t.recorder.ofType('stt_switch')[0]).toMatchObject({ turn: 1, from: 'it', to: 'en' });
        const en = t.sttConnections[0]?.stt as FakeStt;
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

    it('with auto transcription does not reopen it', async () => {
        const llm = new FakeLlm([[{ kind: 'text', text: 'We are open from nine.' }]]);
        const t = setup({ llm, cascade: multi() });
        english(t.stt);
        await waitFor(() => t.recorder.ofType('cascade_turn').length === 1);
        expect(t.sttConnections).toHaveLength(0);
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
