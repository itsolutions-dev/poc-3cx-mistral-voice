import { describe, expect, it } from 'vitest';
import { AGENT_FRAME_SAMPLES, TCX_FRAME_SAMPLES } from '../src/audio/pcm.ts';
import { AgentCallMeter } from '../src/bridge/agent-call-meter.ts';
import { TcxAudioInterface } from '../src/bridge/tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from '../src/bridge/tcx-audio-interface.ts';
import { buildInitRequest, serverHost } from '../src/bridge/mistral-session.ts';
import { MemoryRecorder } from '../src/metrics/recorder.ts';

const LOUD = Int16Array.from({ length: TCX_FRAME_SAMPLES }, (_, i) => (i % 2 === 0 ? 8000 : -8000));
const QUIET = new Int16Array(TCX_FRAME_SAMPLES);

function meter(recorder: MemoryRecorder): AgentCallMeter {
    return new AgentCallMeter({
        callId: 'c1',
        vad: { thresholdDbfs: -40, minSpeechMs: 40, hangoverMs: 100, frameMs: 20 },
        agentSilenceGapMs: 400,
        interruptionWindowMs: 3000,
        recorder,
    });
}

/** Feeds caller frames from `from` (exclusive) to `to` (inclusive), every 20 ms. */
function caller(m: AgentCallMeter, from: number, to: number, frame: Int16Array): void {
    for (let t = from + 20; t <= to; t += 20) m.onInboundFrame(frame, t);
}

function agent(m: AgentCallMeter, from: number, to: number, audible: boolean): void {
    for (let t = from + 20; t <= to; t += 20) m.onOutputFrame(t, audible);
}

describe('AgentCallMeter', () => {
    it('measures end of caller speech -> first audible agent frame', () => {
        const rec = new MemoryRecorder();
        const m = meter(rec);
        caller(m, 0, 1000, LOUD); // caller speaks until t=1000
        caller(m, 1000, 1200, QUIET); // hangover passes, speech_end at 1000
        agent(m, 1000, 1700, false);
        agent(m, 1700, 1720, true);
        const lat = rec.ofType('turn_latency');
        expect(lat).toHaveLength(1);
        expect(lat[0]).toMatchObject({ t0: 1000, t1: 1720, latencyMs: 720 });
    });

    it('measures barge-in -> agent silence and flags the state change as an interruption', () => {
        const rec = new MemoryRecorder();
        const m = meter(rec);
        agent(m, 0, 2000, true); // agent talking
        caller(m, 0, 1500, QUIET);
        caller(m, 1500, 1560, LOUD); // barge-in starts at 1500 (back-dated)
        expect(m.interruptionPending).toBe(true);
        expect(m.onAgentStateChanged('speaking', 'listening', 1700)).toBe(true);
        // agent audio continued until 2000 (overlap with the frames above), then silence
        agent(m, 2000, 2600, false);
        const ev = rec.ofType('interruption');
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ bargeInAt: 1500, agentSilentAt: 2000, timeToSilenceMs: 500, stateChangeAt: 1700 });
    });

    it('does not treat the natural end of an agent turn as an interruption', () => {
        const m = meter(new MemoryRecorder());
        agent(m, 0, 500, true);
        expect(m.onAgentStateChanged('speaking', 'listening', 520)).toBe(false);
        expect(m.onAgentStateChanged('thinking', 'speaking', 600)).toBe(false);
    });

    it('records a timed-out trial with a null time to silence', () => {
        const rec = new MemoryRecorder();
        const m = meter(rec);
        agent(m, 0, 100, true);
        caller(m, 0, 100, LOUD);
        agent(m, 100, 3300, true);
        const ev = rec.ofType('interruption');
        expect(ev).toHaveLength(1);
        expect(ev[0]?.timeToSilenceMs).toBeNull();
    });

    it('tracks the largest gap between output frames', () => {
        const m = meter(new MemoryRecorder());
        m.onOutputFrame(0, false);
        m.onOutputFrame(20, false);
        m.onOutputFrame(95, false);
        expect(m.outFrameGapMaxMs).toBe(75);
    });
});

class FakeSink implements PcmSink {
    readonly writes: Buffer[] = [];
    clears = 0;
    bufferedBytes = 0;

    write(chunk: Buffer): void {
        this.writes.push(chunk);
        this.bufferedBytes += chunk.length;
    }

    clear(): void {
        this.clears++;
        this.bufferedBytes = 0;
    }
}

function source(chunks: Uint8Array[]): PcmSource {
    return {
        async *[Symbol.asyncIterator]() {
            for (const c of chunks) yield c;
        },
        destroy: () => undefined,
    };
}

function makeInterface(sink: FakeSink, chunks: Uint8Array[] = [], opts: Partial<{ postInterruptMuteMs: number; maxOutputBufferMs: number; maxInputBacklogMs: number }> = {}) {
    let now = 0;
    const clock = { now: () => now };
    const audio = new TcxAudioInterface({
        openInput: () => Promise.resolve(source(chunks)),
        sink,
        meter: meter(new MemoryRecorder()),
        clock,
        dropDigitalSilence: true,
        maxOutputBufferMs: opts.maxOutputBufferMs ?? 500,
        postInterruptMuteMs: opts.postInterruptMuteMs ?? 0,
        maxInputBacklogMs: opts.maxInputBacklogMs ?? 200,
    });
    return { audio, setNow: (t: number) => { now = t; } };
}

const speech48 = new Uint8Array(Int16Array.from({ length: AGENT_FRAME_SAMPLES }, (_, i) => Math.round(Math.sin(i / 10) * 5000)).buffer);
const silence48 = new Uint8Array(new Int16Array(AGENT_FRAME_SAMPLES).buffer);

describe('TcxAudioInterface', () => {
    it('downsamples audible frames to 20 ms at 8 kHz and drops digital silence', async () => {
        const sink = new FakeSink();
        const { audio } = makeInterface(sink);
        await audio.outputAudio(speech48);
        await audio.outputAudio(silence48);
        await audio.outputAudio(speech48);
        expect(sink.writes.map((w) => w.length)).toEqual([TCX_FRAME_SAMPLES * 2, TCX_FRAME_SAMPLES * 2]);
        expect(audio.audioStats).toMatchObject({ framesOut: 2, framesDroppedSilent: 1 });
    });

    it('clears the 3CX buffer when it exceeds the cap', async () => {
        const sink = new FakeSink();
        const { audio } = makeInterface(sink, [], { maxOutputBufferMs: 20 });
        await audio.outputAudio(speech48); // 320 bytes buffered = 20 ms
        await audio.outputAudio(speech48); // 320 > cap? no (equal)
        await audio.outputAudio(speech48); // 640 > 320 -> clear
        expect(sink.clears).toBe(1);
        expect(audio.audioStats.outputOverflows).toBe(1);
    });

    it('on interrupt clears the buffer and mutes until the agent speaks again', async () => {
        const sink = new FakeSink();
        const { audio, setNow } = makeInterface(sink, [], { postInterruptMuteMs: 300 });
        audio.interrupt(0);
        expect(sink.clears).toBe(1);
        setNow(100);
        await audio.outputAudio(speech48);
        expect(audio.audioStats.framesDroppedGate).toBe(1);
        audio.unmute();
        await audio.outputAudio(speech48);
        expect(audio.audioStats.framesOut).toBe(1);
    });

    it('turns arbitrary 8 kHz chunks into 20 ms frames at 48 kHz', async () => {
        const pcm = new Uint8Array(new Int16Array(TCX_FRAME_SAMPLES * 2).buffer); // 40 ms
        const { audio } = makeInterface(new FakeSink(), [pcm.subarray(0, 101), pcm.subarray(101, 500), pcm.subarray(500)]);
        await audio.start();
        const frames: Uint8Array[] = [];
        for await (const f of audio.inputAudio()) frames.push(f);
        expect(frames.map((f) => f.byteLength)).toEqual([AGENT_FRAME_SAMPLES * 2, AGENT_FRAME_SAMPLES * 2]);
    });

    it('keeps only the most recent caller audio while the provider is not consuming', async () => {
        // 10 frames arrive before anyone reads: only the last 60 ms (3 frames) are kept.
        const pcm = new Uint8Array(new Int16Array(TCX_FRAME_SAMPLES * 10).buffer);
        const { audio } = makeInterface(new FakeSink(), [pcm], { maxInputBacklogMs: 60 });
        await audio.start();
        await new Promise((r) => setTimeout(r, 10));
        const frames: Uint8Array[] = [];
        for await (const f of audio.inputAudio()) frames.push(f);
        expect(frames).toHaveLength(3);
        expect(audio.audioStats.inputFramesDropped).toBe(7);
    });

    it('stop() ends a pending input iteration', async () => {
        const never: PcmSource = {
            [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined) }),
            destroy: () => undefined,
        };
        let now = 0;
        const audio = new TcxAudioInterface({
            openInput: () => Promise.resolve(never),
            sink: new FakeSink(),
            meter: meter(new MemoryRecorder()),
            clock: { now: () => now++ },
            dropDigitalSilence: true,
            maxOutputBufferMs: 500,
            postInterruptMuteMs: 0,
            maxInputBacklogMs: 200,
        });
        await audio.start();
        const it = audio.inputAudio();
        const next = it.next();
        await audio.stop().catch(() => undefined);
        await expect(next).resolves.toMatchObject({ done: true });
    });
});

describe('mistral session helpers', () => {
    it('builds the init request without undefined optional models', () => {
        const req = buildInitRequest(
            { instructions: 'x', tts: { voiceId: 'v' }, stt: { language: 'it' }, allowInterruptions: true },
            { start: async () => undefined, inputAudio: async function* () { /* none */ }, outputAudio: async () => undefined, stop: async () => undefined },
        );
        expect(req.tts).toEqual({ voiceId: 'v' });
        expect(req.stt).toEqual({ language: 'it' });
        expect(req.llm).toBeUndefined();
        expect(req.turn).toEqual({ allowInterruptions: true });
    });

    it('extracts the media host', () => {
        expect(serverHost('wss://media.eu.example:443/rtc')).toBe('media.eu.example');
        expect(serverHost('wss://media.eu.example:7881/rtc')).toBe('media.eu.example:7881');
        expect(serverHost('not a url')).toBe('invalid-url');
    });
});
