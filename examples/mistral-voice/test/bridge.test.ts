import { describe, expect, it } from 'vitest';
import type { VadOptions } from '../src/audio/vad.ts';
import { AGENT_FRAME_SAMPLES, TCX_FRAME_SAMPLES, int16ToBuffer } from '../src/audio/pcm.ts';
import { AgentCallMeter } from '../src/bridge/agent-call-meter.ts';
import { TcxAudioInterface } from '../src/bridge/tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from '../src/bridge/tcx-audio-interface.ts';
import { buildInitRequest, serverHost } from '../src/bridge/mistral-session.ts';
import { MemoryRecorder } from '../src/metrics/recorder.ts';
import { ProbeAudioInterface } from '../src/probe/availability.ts';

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

    it('tells the caller of onInboundFrame when a barge-in starts', () => {
        const m = meter(new MemoryRecorder());
        agent(m, 0, 2000, true);
        const flags = [1520, 1540, 1560, 1580].map((t) => m.onInboundFrame(LOUD, t));
        expect(flags).toEqual([false, true, false, false]); // minSpeechMs 40 = 2 frames
    });

    it('does not report a barge-in when the caller starts talking while the agent is silent', () => {
        const m = meter(new MemoryRecorder());
        agent(m, 0, 500, true);
        agent(m, 500, 1500, false);
        const flags = [1520, 1540, 1560].map((t) => m.onInboundFrame(LOUD, t));
        expect(flags).toEqual([false, false, false]);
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

function makeInterface(
    sink: FakeSink,
    chunks: Uint8Array[] = [],
    opts: Partial<{ postInterruptMuteMs: number; localBargeInMuteMs: number; maxOutputBufferMs: number; maxInputBacklogMs: number; meter: AgentCallMeter; localBargeInVad: VadOptions }> = {},
) {
    let now = 0;
    const clock = { now: () => now };
    const audio = new TcxAudioInterface({
        openInput: () => Promise.resolve(source(chunks)),
        sink,
        meter: opts.meter ?? meter(new MemoryRecorder()),
        clock,
        dropSilentFrames: true,
        outputSilenceDbfs: -45,
        silenceHangoverMs: 400,
        maxOutputBufferMs: opts.maxOutputBufferMs ?? 500,
        postInterruptMuteMs: opts.postInterruptMuteMs ?? 0,
        localBargeInMuteMs: opts.localBargeInMuteMs ?? 0,
        maxInputBacklogMs: opts.maxInputBacklogMs ?? 200,
        localBargeInVad: opts.localBargeInVad,
    });
    return { audio, setNow: (t: number) => { now = t; } };
}

const speech48 = new Uint8Array(Int16Array.from({ length: AGENT_FRAME_SAMPLES }, (_, i) => Math.round(Math.sin(i / 10) * 5000)).buffer);
const silence48 = new Uint8Array(new Int16Array(AGENT_FRAME_SAMPLES).buffer);
/** ±10 LSB, about -70 dBFS: the Mistral mixer sends this kind of frame, not zeros, while the agent is silent. */
const noise48 = new Uint8Array(Int16Array.from({ length: AGENT_FRAME_SAMPLES }, (_, i) => (i % 2 === 0 ? 10 : -10)).buffer);

describe('TcxAudioInterface', () => {
    it('downsamples audible frames to 20 ms at 8 kHz and drops silence after the hangover', async () => {
        const sink = new FakeSink();
        const { audio, setNow } = makeInterface(sink);
        await audio.outputAudio(speech48);
        setNow(500);
        await audio.outputAudio(silence48);
        setNow(520);
        await audio.outputAudio(speech48);
        expect(sink.writes.map((w) => w.length)).toEqual([TCX_FRAME_SAMPLES * 2, TCX_FRAME_SAMPLES * 2]);
        expect(audio.audioStats).toMatchObject({ framesOut: 2, framesDroppedSilent: 1 });
    });

    it('treats low-level noise below the threshold as silence and records output levels', async () => {
        const sink = new FakeSink();
        const { audio, setNow } = makeInterface(sink);
        await audio.outputAudio(speech48);
        setNow(500);
        await audio.outputAudio(noise48);
        setNow(520);
        await audio.outputAudio(noise48);
        expect(audio.audioStats).toMatchObject({ framesOut: 1, framesDroppedSilent: 2 });
        expect(audio.outputLevels).toEqual({ '-20': 1, '-75': 2 });
    });

    it('keeps quiet frames inside an utterance (within the hangover)', async () => {
        const sink = new FakeSink();
        const { audio, setNow } = makeInterface(sink);
        await audio.outputAudio(speech48);
        setNow(20);
        await audio.outputAudio(noise48);
        setNow(40);
        await audio.outputAudio(speech48);
        expect(audio.audioStats).toMatchObject({ framesOut: 3, framesDroppedSilent: 0 });
    });

    it('does not take mixer noise for the start of the answer', async () => {
        const recorder = new MemoryRecorder();
        const m = meter(recorder);
        const { audio, setNow } = makeInterface(new FakeSink(), [], { meter: m });
        caller(m, 0, 400, LOUD);
        caller(m, 400, 600, QUIET); // speech_end after the 100 ms hangover
        for (let t = 620; t <= 1000; t += 20) {
            setNow(t);
            await audio.outputAudio(noise48);
        }
        expect(recorder.events.filter((e) => e.type === 'turn_latency')).toHaveLength(0);
        setNow(1020);
        await audio.outputAudio(speech48);
        const latency = recorder.events.filter((e) => e.type === 'turn_latency');
        expect(latency).toHaveLength(1);
        expect(latency[0]).toMatchObject({ t1: 1020 });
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

    describe('local barge-in (localBargeInMuteMs > 0)', () => {
        /** Three loud 20 ms caller frames: enough for the VAD (minSpeechMs 40) to declare speech. */
        const callerSpeech = Buffer.concat([int16ToBuffer(LOUD), int16ToBuffer(LOUD), int16ToBuffer(LOUD)]);
        const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

        /** Agent audible from 0 to `until`, then the caller barges in at `until`. */
        async function bargeIn(muteMs: number, until = 0, recorder = new MemoryRecorder()) {
            const sink = new FakeSink();
            const m = meter(recorder);
            const iface = makeInterface(sink, [callerSpeech], { meter: m, localBargeInMuteMs: muteMs });
            for (let t = 0; t <= until; t += 20) {
                iface.setNow(t);
                await iface.audio.outputAudio(speech48);
            }
            await iface.audio.start();
            await tick();
            return { sink, ...iface };
        }

        it('clears the 3CX buffer as soon as the local VAD hears the caller over the agent', async () => {
            const { sink, audio } = await bargeIn(2000);
            expect(sink.clears).toBe(1);
            expect(audio.audioStats.localBargeIns).toBe(1);
        });

        it('mutes the agent until Mistral starts a new answer', async () => {
            const { audio, setNow } = await bargeIn(2000);
            setNow(500);
            await audio.outputAudio(speech48); // Mistral has not reacted yet: still the old answer
            expect(audio.audioStats).toMatchObject({ framesOut: 1, framesDroppedGate: 1 });
            audio.unmute(); // agent_state_changed -> speaking
            await audio.outputAudio(speech48);
            expect(audio.audioStats.framesOut).toBe(2);
        });

        it('lifts the mute after localBargeInMuteMs when Mistral does not take it as an interruption', async () => {
            const { audio, setNow } = await bargeIn(2000);
            setNow(1990);
            await audio.outputAudio(speech48);
            expect(audio.audioStats.framesDroppedGate).toBe(1);
            setNow(2010);
            await audio.outputAudio(speech48);
            expect(audio.audioStats.framesOut).toBe(2);
        });

        it('is not shortened by a shorter post-interruption mute', async () => {
            const sink = new FakeSink();
            const m = meter(new MemoryRecorder());
            const { audio, setNow } = makeInterface(sink, [callerSpeech], { meter: m, localBargeInMuteMs: 2000, postInterruptMuteMs: 300 });
            await audio.outputAudio(speech48);
            await audio.start();
            await tick();
            audio.interrupt(1300); // Mistral confirms at 1300: its own mute would end at 1600
            setNow(1700);
            await audio.outputAudio(speech48);
            expect(audio.audioStats.framesDroppedGate).toBe(1);
        });

        it('does nothing when disabled (0)', async () => {
            const { sink, audio, setNow } = await bargeIn(0);
            expect(sink.clears).toBe(0);
            setNow(500);
            await audio.outputAudio(speech48);
            expect(audio.audioStats).toMatchObject({ framesOut: 2, framesDroppedGate: 0, localBargeIns: 0 });
        });

        it('measures the time to silence on the audio delivered to 3CX, not on the mixer output', async () => {
            const recorder = new MemoryRecorder();
            const { audio, setNow } = await bargeIn(2000, 1000, recorder); // caller at 1000, VAD back-dates to 980
            for (let t = 1020; t <= 2000; t += 20) {
                setNow(t);
                await audio.outputAudio(speech48); // the mixer keeps talking, muted by the bridge
            }
            for (let t = 2020; t <= 2600; t += 20) {
                setNow(t);
                await audio.outputAudio(noise48);
            }
            const ev = recorder.ofType('interruption');
            expect(ev).toHaveLength(1);
            expect(ev[0]).toMatchObject({ bargeInAt: 980, agentSilentAt: 1000, timeToSilenceMs: 20 });
        });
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
            dropSilentFrames: true,
            outputSilenceDbfs: -45,
            silenceHangoverMs: 400,
            maxOutputBufferMs: 500,
            postInterruptMuteMs: 0,
            localBargeInMuteMs: 0,
            maxInputBacklogMs: 200,
        });
        await audio.start();
        const it = audio.inputAudio();
        const next = it.next();
        await audio.stop().catch(() => undefined);
        await expect(next).resolves.toMatchObject({ done: true });
    });
});

describe('ProbeAudioInterface', () => {
    it('ignores mixer noise and resolves on the first frame above the threshold', async () => {
        let now = 0;
        const probe = new ProbeAudioInterface({ now: () => now }, -45);
        await probe.outputAudio(noise48);
        now = 20;
        await probe.outputAudio(silence48);
        now = 40;
        await probe.outputAudio(speech48);
        await expect(probe.firstAudio).resolves.toBe(40);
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

describe('local barge-in: own level threshold and engine handler', () => {
    /** About -38 dBFS: above the measurement VAD (-40 in these tests), below a -30 dBFS barge-in threshold. */
    const MID = Int16Array.from({ length: TCX_FRAME_SAMPLES }, (_, i) => (i % 2 === 0 ? 413 : -413));
    const speech = (frame: Int16Array): Buffer => Buffer.concat([int16ToBuffer(frame), int16ToBuffer(frame), int16ToBuffer(frame)]);
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
    const strictVad: VadOptions = { thresholdDbfs: -30, minSpeechMs: 40, hangoverMs: 100, frameMs: 20 };

    async function run(caller: Buffer, opts: { localBargeInVad?: VadOptions; handler?: (at: number) => void } = {}) {
        const sink = new FakeSink();
        const recorder = new MemoryRecorder();
        const iface = makeInterface(sink, [caller], { meter: meter(recorder), localBargeInMuteMs: 2000, ...(opts.localBargeInVad ? { localBargeInVad: opts.localBargeInVad } : {}) });
        if (opts.handler) iface.audio.setLocalBargeInHandler(opts.handler);
        await iface.audio.outputAudio(speech48); // agent audible at 0
        await iface.audio.start();
        await tick();
        return { sink, recorder, ...iface };
    }

    it('without its own threshold, follows the measurement VAD (phase-0 behaviour)', async () => {
        const { audio } = await run(speech(MID));
        expect(audio.audioStats.localBargeIns).toBe(1);
    });

    it('with localBargeInDbfs, ignores a voice below it while the meter still measures it', async () => {
        const { audio, sink, recorder, setNow } = await run(speech(MID), { localBargeInVad: strictVad });
        expect(audio.audioStats.localBargeIns).toBe(0);
        expect(sink.clears).toBe(0);
        setNow(3500);
        await audio.outputAudio(silence48);
        expect(recorder.ofType('interruption')).toHaveLength(1); // the measurement is unchanged
    });

    it('with localBargeInDbfs, still reacts to a voice above it', async () => {
        const { audio } = await run(speech(LOUD), { localBargeInVad: strictVad });
        expect(audio.audioStats.localBargeIns).toBe(1);
    });

    it('with an engine handler, clears 3CX and calls the handler instead of muting', async () => {
        const calls: number[] = [];
        const { audio, sink, setNow } = await run(speech(LOUD), { handler: (at) => calls.push(at) });
        expect(calls).toHaveLength(1);
        expect(sink.clears).toBe(1);
        setNow(500);
        await audio.outputAudio(speech48);
        expect(audio.audioStats).toMatchObject({ framesDroppedGate: 0, localBargeIns: 1 });
    });

    it('records the level distribution of the caller audio', async () => {
        const { audio } = await run(speech(LOUD));
        expect(audio.inputLevels['-15']).toBe(3); // ±8000 square wave = -12.3 dBFS
    });
});
