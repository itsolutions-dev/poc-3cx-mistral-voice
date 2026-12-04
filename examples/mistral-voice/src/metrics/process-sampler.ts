import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { IntervalHistogram } from 'node:perf_hooks';
import type { Clock } from './clock.ts';
import type { ProcessSampleEvent } from './events.ts';
import type { MetricRecorder } from './recorder.ts';

const MB = 1024 * 1024;
const NS_PER_MS = 1e6;

export interface ProcessSamplerOptions {
    process: ProcessSampleEvent['process'];
    intervalMs: number;
    activeCalls: () => number;
    clock: Clock;
    recorder: MetricRecorder;
    /** Wall clock (Date.now), injectable for tests. */
    wallNow?: () => number;
}

/**
 * Samples CPU, memory and event-loop delay at a fixed interval.
 * The event-loop delay is the key metric: audio pacing, provider callbacks
 * and tool handlers all share the same loop.
 */
export class ProcessSampler {
    private readonly opts: ProcessSamplerOptions;
    private readonly histogram: IntervalHistogram;
    private timer: NodeJS.Timeout | null = null;
    private lastCpu: NodeJS.CpuUsage = process.cpuUsage();
    private lastAt = 0;

    constructor(opts: ProcessSamplerOptions) {
        this.opts = opts;
        this.histogram = monitorEventLoopDelay({ resolution: 10 });
    }

    start(): void {
        if (this.timer) return;
        this.histogram.enable();
        this.lastCpu = process.cpuUsage();
        this.lastAt = this.opts.clock.now();
        this.timer = setInterval(() => this.opts.recorder.record(this.sample()), this.opts.intervalMs);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.histogram.disable();
    }

    /** Takes one sample and resets the interval counters. */
    sample(): ProcessSampleEvent {
        const now = this.opts.clock.now();
        const cpu = process.cpuUsage(this.lastCpu);
        const wallMs = Math.max(1, now - this.lastAt);
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const mem = process.memoryUsage();
        const event: ProcessSampleEvent = {
            type: 'process_sample',
            ts: now,
            process: this.opts.process,
            cpuPct: round2((cpuMs / wallMs) * 100),
            rssMb: round2(mem.rss / MB),
            heapUsedMb: round2(mem.heapUsed / MB),
            externalMb: round2(mem.external / MB),
            eldP50Ms: round2(this.histogram.percentile(50) / NS_PER_MS),
            eldP99Ms: round2(this.histogram.percentile(99) / NS_PER_MS),
            eldMaxMs: round2(this.histogram.max / NS_PER_MS),
            activeCalls: this.opts.activeCalls(),
            wallMinusClockMs: round2((this.opts.wallNow ?? Date.now)() - now),
        };
        this.histogram.reset();
        this.lastCpu = process.cpuUsage();
        this.lastAt = now;
        return event;
    }
}

function round2(v: number): number {
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}
