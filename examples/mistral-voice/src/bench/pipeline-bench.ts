import { AGENT_FRAME_SAMPLES, AGENT_SAMPLE_RATE, FRAME_MS, TCX_FRAME_SAMPLES, TCX_SAMPLE_RATE, int16ToBuffer } from '../audio/pcm.ts';
import { AgentCallMeter } from '../bridge/agent-call-meter.ts';
import { TcxAudioInterface } from '../bridge/tcx-audio-interface.ts';
import type { PcmSink, PcmSource } from '../bridge/tcx-audio-interface.ts';
import type { Clock } from '../metrics/clock.ts';
import type { BenchResultEvent } from '../metrics/events.ts';
import { ProcessSampler } from '../metrics/process-sampler.ts';
import { MemoryRecorder } from '../metrics/recorder.ts';
import { max, mean, percentile } from '../metrics/stats.ts';

/**
 * Offline benchmark of the bridge's own audio path (framing, resampling,
 * VAD/metering, silence dropping) with the real classes and real 20 ms timers,
 * but no network: no 3CX HTTP streams, no LiveKit/WebRTC, no Opus.
 * It isolates the share of CPU and event-loop delay caused by our code.
 */

function tone(samples: number, rate: number, freqs: number[], amplitude: number, phaseOffset: number): Int16Array {
    const out = new Int16Array(samples);
    for (let i = 0; i < samples; i++) {
        let v = 0;
        for (const f of freqs) v += Math.sin((2 * Math.PI * f * (i + phaseOffset)) / rate);
        out[i] = Math.round((v / freqs.length) * amplitude);
    }
    return out;
}

/** Speech-like test signal: 2 s "talk" (multi-tone) then 1 s digital silence, repeating. */
function frameAt(index: number, frameSamples: number, rate: number): Int16Array {
    const cycleFrames = 150; // 3 s
    if (index % cycleFrames >= 100) return new Int16Array(frameSamples);
    return tone(frameSamples, rate, [220, 480, 1250], 6000, index * frameSamples);
}

class PacedLoop {
    readonly lateness: number[] = [];
    private stopped = false;
    private readonly clock: Clock;
    private readonly tick: (i: number) => void | Promise<void>;

    constructor(clock: Clock, tick: (i: number) => void | Promise<void>) {
        this.clock = clock;
        this.tick = tick;
    }

    async run(): Promise<void> {
        let next = this.clock.now();
        for (let i = 0; !this.stopped; i++) {
            const now = this.clock.now();
            if (i > 0) this.lateness.push(Math.max(0, now - next));
            await this.tick(i);
            next += FRAME_MS;
            await new Promise((r) => setTimeout(r, Math.max(0, next - this.clock.now())));
        }
    }

    stop(): void {
        this.stopped = true;
    }
}

/** Fake 3CX AudioWriter: buffers and drains 320 bytes every 20 ms like the SDK. */
class FakeWriter implements PcmSink {
    private buffered = 0;
    readonly loop: PacedLoop;

    constructor(clock: Clock) {
        this.loop = new PacedLoop(clock, () => {
            this.buffered = Math.max(0, this.buffered - TCX_FRAME_SAMPLES * 2);
        });
    }

    write(chunk: Buffer): void {
        this.buffered += chunk.length;
    }

    clear(): void {
        this.buffered = 0;
    }

    get bufferedBytes(): number {
        return this.buffered;
    }
}

/** Fake 3CX inbound stream: one 20 ms chunk every 20 ms, split in two to exercise re-framing. */
function fakeInbound(clock: Clock, isStopped: () => boolean): PcmSource {
    let destroyed = false;
    const iterator = async function* (): AsyncGenerator<Uint8Array> {
        let next = clock.now();
        for (let i = 0; !destroyed && !isStopped(); i++) {
            const frame = int16ToBuffer(frameAt(i, TCX_FRAME_SAMPLES, TCX_SAMPLE_RATE));
            yield frame.subarray(0, 101);
            yield frame.subarray(101);
            next += FRAME_MS;
            await new Promise((r) => setTimeout(r, Math.max(0, next - clock.now())));
        }
    };
    return {
        [Symbol.asyncIterator]: iterator,
        destroy: () => {
            destroyed = true;
        },
    };
}

interface SimulatedCall {
    stop(): Promise<void>;
    lateness(): number[];
}

function startCall(clock: Clock, index: number): SimulatedCall {
    let stopped = false;
    const recorder = new MemoryRecorder();
    const meter = new AgentCallMeter({
        callId: `bench-${index}`,
        vad: { thresholdDbfs: -45, minSpeechMs: 100, hangoverMs: 300, frameMs: FRAME_MS },
        agentSilenceGapMs: 400,
        interruptionWindowMs: 3000,
        recorder,
    });
    const writer = new FakeWriter(clock);
    const audio = new TcxAudioInterface({
        openInput: () => Promise.resolve(fakeInbound(clock, () => stopped)),
        sink: writer,
        meter,
        clock,
        dropSilentFrames: true,
        outputSilenceDbfs: -45,
        silenceHangoverMs: 400,
        maxOutputBufferMs: 500,
        postInterruptMuteMs: 0,
        localBargeInMuteMs: 0,
        maxInputBacklogMs: 200,
    });
    // Precompute output frames so that signal generation does not count as bridge cost.
    const outFrames = Array.from({ length: 150 }, (_, i) => frameAt(i, AGENT_FRAME_SAMPLES, AGENT_SAMPLE_RATE));
    const mixer = new PacedLoop(clock, (i) => audio.outputAudio(new Uint8Array((outFrames[i % outFrames.length] as Int16Array).buffer)));
    const done = (async () => {
        await audio.start();
        const pump = (async () => {
            for await (const chunk of audio.inputAudio()) {
                if (stopped) break;
                void chunk; // would be sent to the provider
            }
        })();
        await Promise.all([pump, mixer.run(), writer.loop.run()]);
    })();
    return {
        stop: async () => {
            stopped = true;
            mixer.stop();
            writer.loop.stop();
            await audio.stop();
            await done;
        },
        lateness: () => [...mixer.lateness, ...writer.loop.lateness],
    };
}

export async function runPipelineBench(calls: number, durationSec: number, clock: Clock): Promise<BenchResultEvent> {
    const samples = new MemoryRecorder();
    const sampler = new ProcessSampler({ process: 'bench', intervalMs: 1000, activeCalls: () => calls, clock, recorder: samples });
    sampler.start();
    const active = Array.from({ length: calls }, (_, i) => startCall(clock, i));
    await new Promise((r) => setTimeout(r, durationSec * 1000));
    sampler.stop();
    await Promise.all(active.map((c) => c.stop()));

    const ps = samples.ofType('process_sample');
    const lateness = active.flatMap((c) => c.lateness());
    return {
        type: 'bench_result',
        ts: clock.now(),
        calls,
        durationSec,
        cpuPctAvg: round2(mean(ps.map((s) => s.cpuPct)) ?? 0),
        cpuPctMax: round2(max(ps.map((s) => s.cpuPct)) ?? 0),
        rssMbMax: round2(max(ps.map((s) => s.rssMb)) ?? 0),
        eldP99MsMax: round2(max(ps.map((s) => s.eldP99Ms)) ?? 0),
        pacingLateP99Ms: round2(percentile(lateness, 99) ?? 0),
    };
}

function round2(v: number): number {
    return Math.round(v * 100) / 100;
}
