import { Buffer } from 'node:buffer';
import type { Mistral } from '@mistralai/mistralai';
import { RealtimeSpeech, RealtimeTranscription, audioBytes } from '@mistralai/mistralai/extra/realtime/index.js';
import type { RealtimeSpeechConnection, RealtimeSpeechEvent } from '@mistralai/mistralai/extra/realtime/index.js';
import { FRAME_MS, TCX_FRAME_SAMPLES, int16ToBytes } from '../audio/pcm.ts';
import { createUpsampler } from '../audio/resampler.ts';
import type { CascadeConfig } from '../config.ts';
import { MistralLlmClient } from '../engine/cascade/mistral-adapters.ts';
import type { ChatMessage, ToolSpec } from '../engine/cascade/ports.ts';
import { errorMessage } from '../errors.ts';
import type { Clock } from '../metrics/clock.ts';
import { float32Stats, lastAudibleFrame, readWavFormat, summarize } from './checks.ts';

export type Server = 'global' | 'eu' | 'us';
type Details = Record<string, number | string | boolean | null>;

export interface CheckResult {
    ok: boolean;
    errorStage?: string;
    errorMessage?: string;
    details: Details;
}

const CONNECT_TIMEOUT_MS = 15_000;

function round1(v: number): number {
    return Math.round(v * 10) / 10;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function failed(stage: string, err: unknown, details: Details): CheckResult {
    return { ok: false, errorStage: stage, errorMessage: errorMessage(err).slice(0, 300), details };
}

// ---------------------------------------------------------------------------
// Realtime transcription

export interface SttCheckOptions {
    apiKey: string;
    server: Server;
    model: string;
    sampleRate: 8000 | 16000;
    /** ISO 639-1 code; undefined = omitted, the model detects the language. */
    language: string | undefined;
    stt: CascadeConfig['stt'];
    /** Audio sent every `chunkMs` (a multiple of 20 ms), at the real-time pace. Default 20 ms, like 3CX. */
    chunkMs?: number;
    /** Caller prompt, 16-bit mono 8 kHz (as the bot plays it to 3CX). */
    prompt: Int16Array;
    thresholdDbfs: number;
    /** Silence sent after the prompt, stopped early once turn.end has arrived. */
    trailingSilenceMs: number;
    clock: Clock;
}

export interface SttCheckResult extends CheckResult {
    /** Kept in memory only, to compare transcripts; never recorded or logged. */
    text: string;
}

/**
 * Streams the prompt in real time (one 20 ms frame every 20 ms, like 3CX), then
 * silence, and records when text and turn events arrive. Times are measured
 * from the moment the last audible frame was sent ("speech end").
 */
export async function checkStt(o: SttCheckOptions): Promise<SttCheckResult> {
    const { clock } = o;
    const chunkFrames = Math.max(1, Math.round((o.chunkMs ?? FRAME_MS) / FRAME_MS));
    const details: Details = { sampleRate: o.sampleRate, language: o.language ?? 'auto', chunkMs: chunkFrames * FRAME_MS };
    const client = new RealtimeTranscription({ apiKey: o.apiKey, server: o.server });
    const turnDetection = Object.fromEntries(Object.entries(o.stt.turnDetection).filter(([, v]) => v !== undefined));
    const t0 = clock.now();
    let conn;
    try {
        conn = await client.connect(o.model, {
            audioFormat: { encoding: 'pcm_s16le', sampleRate: o.sampleRate },
            ...(o.language === undefined ? {} : { language: o.language }),
            targetStreamingDelayMs: o.stt.targetStreamingDelayMs,
            turnDetection,
            timeoutMs: CONNECT_TIMEOUT_MS,
        });
    } catch (err) {
        return { ...failed('connect', err, details), text: '' };
    }
    details['connectMs'] = round1(clock.now() - t0);

    const marks = { textAt: [] as number[], turnStartAt: [] as number[], eagerAt: [] as number[], resumeAt: [] as number[], endAt: [] as number[] };
    const audioTime: Record<string, number | null> = { eagerS: null, lastEagerS: null, endS: null };
    const errors: string[] = [];
    let text = '';
    let endReason: string | null = null;
    let usageAudioSeconds: number | null = null;
    let sessionRate: number | null = null;
    const connection = conn;
    const listen = (async () => {
        try {
            for await (const ev of connection.events()) {
                const at = clock.now();
                if ('raw' in ev) {
                    const error: unknown = (ev as { error?: unknown }).error;
                    if (error instanceof Error) errors.push(error.message);
                    continue;
                }
                switch (ev.type) {
                    case 'session.updated':
                        sessionRate = ev.session.audioFormat.sampleRate;
                        break;
                    case 'transcription.text.delta':
                        text += ev.text;
                        marks.textAt.push(at);
                        break;
                    case 'turn.start':
                        marks.turnStartAt.push(at);
                        break;
                    case 'turn.eager_end':
                        marks.eagerAt.push(at);
                        audioTime['eagerS'] ??= ev.timeS;
                        if (marks.endAt.length === 0) audioTime['lastEagerS'] = ev.timeS;
                        break;
                    case 'turn.resume':
                        marks.resumeAt.push(at);
                        break;
                    case 'turn.end':
                        marks.endAt.push(at);
                        audioTime['endS'] ??= ev.timeS;
                        endReason ??= String(ev.endReason);
                        break;
                    case 'transcription.done':
                        usageAudioSeconds = ev.usage.promptAudioSeconds ?? null;
                        return;
                    case 'error': {
                        const message: unknown = ev.error.message;
                        errors.push(typeof message === 'string' ? message : JSON.stringify(message));
                        break;
                    }
                    default:
                        break;
                }
            }
        } catch (err) {
            errors.push(errorMessage(err));
        }
    })();

    const ratio = o.sampleRate / 8000;
    const up = createUpsampler(ratio);
    const speechEndIdx = lastAudibleFrame(o.prompt, TCX_FRAME_SAMPLES, o.thresholdDbfs);
    const promptFrames = Math.ceil(o.prompt.length / TCX_FRAME_SAMPLES);
    const silenceFrames = Math.ceil(o.trailingSilenceMs / FRAME_MS);
    details['promptMs'] = promptFrames * FRAME_MS;
    details['speechEndInPromptMs'] = (speechEndIdx + 1) * FRAME_MS;
    let speechEndAt: number | null = null;
    let silenceSentMs = 0;
    const start = clock.now();
    try {
        const frameAt = (i: number): Int16Array => {
            const frame = i < promptFrames ? o.prompt.subarray(i * TCX_FRAME_SAMPLES, (i + 1) * TCX_FRAME_SAMPLES) : new Int16Array(TCX_FRAME_SAMPLES);
            return frame.length === TCX_FRAME_SAMPLES ? frame : Int16Array.from({ length: TCX_FRAME_SAMPLES }, (_, k) => frame[k] ?? 0);
        };
        const totalFrames = promptFrames + silenceFrames;
        for (let i = 0; i < totalFrames; i += chunkFrames) {
            if (i >= promptFrames && marks.endAt.length > 0 && clock.now() - (marks.endAt[0] ?? 0) > 300) break;
            await sleep(start + i * FRAME_MS - clock.now());
            const n = Math.min(chunkFrames, totalFrames - i);
            const chunk = new Int16Array(n * TCX_FRAME_SAMPLES);
            for (let k = 0; k < n; k++) chunk.set(frameAt(i + k), k * TCX_FRAME_SAMPLES);
            await connection.sendAudio(int16ToBytes(up.process(chunk)));
            if (speechEndIdx >= i && speechEndIdx < i + n) speechEndAt = clock.now();
            for (let k = 0; k < n; k++) if (i + k >= promptFrames) silenceSentMs += FRAME_MS;
        }
        await connection.flushAudio();
        await connection.endAudio();
    } catch (err) {
        errors.push(`send: ${errorMessage(err)}`);
    }
    details['trailingSilenceSentMs'] = silenceSentMs;
    await Promise.race([listen, sleep(8_000)]);
    await connection.close().catch(() => undefined);

    const from = (t: number | undefined): number | null => (t === undefined || speechEndAt === null ? null : round1(t - speechEndAt));
    const speechEndS = (speechEndIdx + 1) * FRAME_MS / 1000;
    // The eager end the engine acts on: the last one before turn.end (earlier ones were followed by a resume).
    const endAt = marks.endAt[0];
    const lastEagerAt = marks.eagerAt.filter((t) => endAt === undefined || t <= endAt).at(-1);
    Object.assign(details, {
        sessionSampleRate: sessionRate,
        textDeltas: marks.textAt.length,
        textChars: text.length,
        words: text.trim() === '' ? 0 : text.trim().split(/\s+/).length,
        turnStarts: marks.turnStartAt.length,
        eagerEnds: marks.eagerAt.length,
        resumes: marks.resumeAt.length,
        turnEnds: marks.endAt.length,
        endReason,
        firstTextFromAudioStartMs: marks.textAt[0] === undefined ? null : round1(marks.textAt[0] - start),
        speechEndToEagerEndMs: from(marks.eagerAt[0]),
        speechEndToLastEagerEndMs: from(lastEagerAt),
        speechEndToTurnEndMs: from(endAt),
        lastEagerEndToTurnEndMs: lastEagerAt !== undefined && endAt !== undefined ? round1(endAt - lastEagerAt) : null,
        lastTextMinusTurnEndMs: marks.textAt.length > 0 && marks.endAt[0] !== undefined ? round1((marks.textAt.at(-1) ?? 0) - marks.endAt[0]) : null,
        textDeltasAfterTurnEnd: marks.endAt[0] === undefined ? null : marks.textAt.filter((t) => t > (marks.endAt[0] ?? 0)).length,
        // Audio time (stream position) at which the server placed the turn events.
        eagerEndAudioDelayMs: audioTime['eagerS'] == null ? null : round1((audioTime['eagerS'] - speechEndS) * 1000),
        lastEagerEndAudioDelayMs: audioTime['lastEagerS'] == null ? null : round1((audioTime['lastEagerS'] - speechEndS) * 1000),
        turnEndAudioDelayMs: audioTime['endS'] == null ? null : round1((audioTime['endS'] - speechEndS) * 1000),
        usageAudioSeconds,
        errors: errors.length,
        firstError: errors[0]?.slice(0, 200) ?? null,
    });
    const ok = errors.length === 0 && text.trim() !== '' && marks.endAt.length > 0;
    return ok
        ? { ok, details, text }
        : { ok, errorStage: errors.length > 0 ? 'stream' : 'events', errorMessage: errors[0]?.slice(0, 300) ?? 'missing text or turn.end', details, text };
}

// ---------------------------------------------------------------------------
// Realtime speech

export interface TtsCheckOptions {
    apiKey: string;
    server: Server;
    model: string;
    voiceId: string;
    streamingMode: CascadeConfig['tts']['streamingMode'];
    responseFormat: 'pcm' | 'wav';
    text: string;
    /** Generations on the same connection (append + flush, wait for done). */
    reps: number;
    clock: Clock;
    /** Wait this long after the connection opens before the first text (a connection opened in advance). */
    idleBeforeMs?: number;
}

export interface TtsCheckResult extends CheckResult {
    /** Audio bytes of the first generation. */
    firstAudio: Uint8Array;
}

/** Pulls the next event, or null after `ms` without one. */
async function nextEvent(it: AsyncIterator<RealtimeSpeechEvent>, ms: number): Promise<RealtimeSpeechEvent | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    try {
        const r = await Promise.race([it.next(), timeout]);
        if (r === null) return null;
        if (r.done) throw new Error('speech connection closed');
        return r.value;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Same use as the engine: one connection, text appended then flushed, one
 * `speech.audio.done` expected per flush. Several generations check that the
 * connection can be reused after a done.
 */
export async function checkTts(o: TtsCheckOptions): Promise<TtsCheckResult> {
    const { clock } = o;
    const details: Details = { responseFormat: o.responseFormat, streamingMode: o.streamingMode, textChars: o.text.length };
    const client = new RealtimeSpeech({ apiKey: o.apiKey, server: o.server });
    const t0 = clock.now();
    let conn: RealtimeSpeechConnection;
    try {
        conn = await client.connect(o.model, { voiceId: o.voiceId, responseFormat: o.responseFormat, streamingMode: o.streamingMode, timeoutMs: CONNECT_TIMEOUT_MS });
    } catch (err) {
        return { ...failed('connect', err, details), firstAudio: new Uint8Array(0) };
    }
    details['connectMs'] = round1(clock.now() - t0);
    const it = conn.events()[Symbol.asyncIterator]();
    const firstAudioMs: number[] = [];
    const totalMs: number[] = [];
    let firstAudio = new Uint8Array(0);
    let sessionUpdated = false;
    if (o.idleBeforeMs !== undefined && o.idleBeforeMs > 0) await sleep(o.idleBeforeMs);
    details['idleBeforeMs'] = o.idleBeforeMs ?? 0;
    try {
        for (let rep = 0; rep < o.reps; rep++) {
            const chunks: Uint8Array[] = [];
            const sent = clock.now();
            await conn.sendText(o.text);
            await conn.flush();
            let first: number | null = null;
            for (;;) {
                const ev = await nextEvent(it, 20_000);
                if (ev === null) throw new Error(`no speech.audio.done within 20 s (generation ${rep + 1})`);
                if ('raw' in ev) {
                    if (ev.error !== undefined) throw ev.error;
                    continue;
                }
                if (ev.type === 'error') {
                    const message: unknown = ev.error.message;
                    throw new Error(typeof message === 'string' ? message : JSON.stringify(message));
                }
                if (ev.type === 'session.updated') {
                    sessionUpdated = true;
                    details['sessionVoice'] = ev.session.voice ?? null;
                    details['sessionFormat'] = ev.session.responseFormat;
                    details['sessionStreamingMode'] = ev.session.streamingMode;
                } else if (ev.type === 'speech.audio.delta') {
                    first ??= clock.now();
                    chunks.push(audioBytes(ev));
                } else if (ev.type === 'speech.audio.done') {
                    break;
                }
            }
            if (first !== null) firstAudioMs.push(first - sent);
            totalMs.push(clock.now() - sent);
            const audio = Buffer.concat(chunks);
            if (rep === 0) firstAudio = new Uint8Array(audio);
            details[`bytesGen${rep + 1}`] = audio.byteLength;
        }
    } catch (err) {
        await conn.close().catch(() => undefined);
        return { ...failed('generate', err, { ...details, generationsDone: totalMs.length }), firstAudio };
    }
    await conn.close().catch(() => undefined);
    const first = summarize(firstAudioMs);
    const total = summarize(totalMs);
    Object.assign(details, {
        sessionUpdated,
        generations: totalMs.length,
        firstAudioMsFirstGen: firstAudioMs[0] === undefined ? null : round1(firstAudioMs[0]),
        firstAudioMsMin: first.min,
        firstAudioMsP50: first.p50,
        firstAudioMsMax: first.max,
        totalMsP50: total.p50,
    });
    if (o.responseFormat === 'pcm') {
        const f = float32Stats(firstAudio);
        Object.assign(details, { pcmFloat32Samples: f.samples, pcmTrailingBytes: f.trailingBytes, pcmNonFinite: f.nonFinite, pcmMaxAbs: f.maxAbs });
    } else {
        Object.assign(details, wavDetails(firstAudio));
    }
    return { ok: true, details, firstAudio };
}

export function wavDetails(bytes: Uint8Array): Details {
    const fmt = readWavFormat(bytes);
    if (fmt === null) return { wavHeader: false, wavBytes: bytes.byteLength };
    const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
    return {
        wavHeader: true,
        wavAudioFormat: fmt.audioFormat,
        wavChannels: fmt.channels,
        wavSampleRate: fmt.sampleRate,
        wavBitsPerSample: fmt.bitsPerSample,
        wavDeclaredDataBytes: fmt.declaredDataBytes,
        wavReceivedDataBytes: fmt.receivedDataBytes,
        wavDurationMs: bytesPerSecond > 0 ? round1((fmt.receivedDataBytes / bytesPerSecond) * 1000) : null,
    };
}

/** Same text through the REST speech endpoint as WAV (the documented format). */
export async function restSpeechWav(mistral: Mistral, model: string, voiceId: string, text: string): Promise<Uint8Array> {
    const res = await mistral.audio.speech.complete({ model, input: text, voiceId, responseFormat: 'wav' });
    if (!('audioData' in res)) throw new Error('unexpected speech response (stream)');
    return new Uint8Array(Buffer.from(res.audioData, 'base64'));
}

// ---------------------------------------------------------------------------
// Chat completions

export interface LlmCheckOptions {
    mistral: Mistral;
    model: string;
    temperature: number;
    maxTokens: number;
    messages: ChatMessage[];
    tools: ToolSpec[];
    reps: number;
    clock: Clock;
    /** Per request; absent = no limit (preflight). */
    timeoutMs?: number;
}

/** Streams the same request `reps` times through the engine's own adapter. */
export async function checkLlm(o: LlmCheckOptions): Promise<CheckResult> {
    const llm = new MistralLlmClient(o.mistral, { model: o.model, temperature: o.temperature, maxTokens: o.maxTokens });
    const firstMs: number[] = [];
    const totalMs: number[] = [];
    const details: Details = { tools: o.tools.length };
    let promptTokens = 0;
    let completionTokens = 0;
    let toolCalls = 0;
    let toolArgsValid = true;
    let toolName: string | null = null;
    try {
        for (let rep = 0; rep < o.reps; rep++) {
            const t0 = o.clock.now();
            let first: number | null = null;
            const signal = o.timeoutMs === undefined ? new AbortController().signal : AbortSignal.timeout(o.timeoutMs);
            for await (const d of llm.stream(o.messages, o.tools, signal)) {
                if (d.kind === 'text') {
                    first ??= o.clock.now();
                } else if (d.kind === 'usage') {
                    promptTokens += d.promptTokens;
                    completionTokens += d.completionTokens;
                } else {
                    first ??= o.clock.now();
                    toolCalls += d.calls.length;
                    for (const c of d.calls) {
                        toolName = c.name;
                        try {
                            JSON.parse(c.arguments);
                        } catch {
                            toolArgsValid = false;
                        }
                    }
                }
            }
            if (first !== null) firstMs.push(first - t0);
            totalMs.push(o.clock.now() - t0);
        }
    } catch (err) {
        return failed('stream', err, { ...details, requestsDone: totalMs.length });
    }
    const first = summarize(firstMs);
    const total = summarize(totalMs);
    Object.assign(details, {
        requests: totalMs.length,
        firstTokenMsMin: first.min,
        firstTokenMsP50: first.p50,
        firstTokenMsMax: first.max,
        totalMsP50: total.p50,
        promptTokens,
        completionTokens,
    });
    if (o.tools.length > 0) Object.assign(details, { toolCalls, toolName, toolArgsValid });
    return { ok: o.tools.length === 0 || toolCalls > 0, ...(o.tools.length > 0 && toolCalls === 0 ? { errorStage: 'tool', errorMessage: 'no tool call' } : {}), details };
}
