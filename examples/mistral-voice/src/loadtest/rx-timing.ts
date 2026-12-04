import { percentile } from '../metrics/stats.ts';

export interface RxTimingOptions {
    frameMs: number;
    /** Inter-arrival time that counts as a gap in the stream. */
    gapMs: number;
    /** Frames arriving together (within `burstWindowMs`) that count as a burst. */
    burstFrames: number;
    burstWindowMs: number;
    /** Bursts kept in detail (the count is always complete). */
    maxBurstLog: number;
}

export const DEFAULT_RX_TIMING: RxTimingOptions = { frameMs: 20, gapMs: 100, burstFrames: 5, burstWindowMs: 20, maxBurstLog: 20 };

export interface RxBurst {
    /** Arrival time of the first frame of the burst. */
    at: number;
    /** Silence in the stream before the burst. */
    gapMs: number;
    frames: number;
}

export interface RxTimingSummary {
    frames: number;
    firstFrameAt: number;
    lastFrameAt: number;
    /**
     * Lag of frame n = arrival(n) - (arrival(0) + n x frameMs): how far the audio
     * received lags real time, taking the first frame as on time.
     */
    lagP50Ms: number;
    lagP95Ms: number;
    lagMaxMs: number;
    /** Negative when frames arrived ahead of schedule (the first frame was itself late, or frames were lost). */
    lagMinMs: number;
    lagFinalMs: number;
    gaps: number;
    gapMaxMs: number;
    bursts: number;
    burstMaxFrames: number;
    burstLog: RxBurst[];
}

/**
 * Measures how the audio received from the PBX departs from real time. 3CX sends
 * one 20 ms frame every 20 ms (silence included); if frame n arrives later than
 * n x 20 ms after the first, the bot hears the agent that much late. Pure logic:
 * fed with the arrival time of every frame.
 */
export class RxTimingMeter {
    private readonly opts: RxTimingOptions;
    private readonly lags: number[] = [];
    private firstAt: number | null = null;
    private lastAt: number | null = null;
    private gaps = 0;
    private gapMax = 0;
    private bursts = 0;
    private burstMax = 0;
    private readonly burstLog: RxBurst[] = [];
    /** Current group of frames that arrived together. */
    private groupAt = 0;
    private groupGapMs = 0;
    private groupFrames = 0;

    constructor(opts: Partial<RxTimingOptions> = {}) {
        this.opts = { ...DEFAULT_RX_TIMING, ...opts };
    }

    /** Records one frame; returns its lag. */
    onFrame(at: number): number {
        if (this.firstAt === null || this.lastAt === null) {
            this.firstAt = at;
            this.lastAt = at;
            this.groupAt = at;
            this.groupGapMs = 0;
            this.groupFrames = 1;
            this.lags.push(0);
            return 0;
        }
        const interArrival = at - this.lastAt;
        if (interArrival >= this.opts.gapMs) {
            this.gaps++;
            if (interArrival > this.gapMax) this.gapMax = interArrival;
        }
        // Strictly within the window: frames 20 ms apart, on schedule, are not a burst.
        if (at - this.groupAt < this.opts.burstWindowMs) {
            this.groupFrames++;
        } else {
            this.closeGroup();
            this.groupAt = at;
            this.groupGapMs = interArrival;
            this.groupFrames = 1;
        }
        this.lastAt = at;
        const lag = at - (this.firstAt + this.lags.length * this.opts.frameMs);
        this.lags.push(lag);
        return lag;
    }

    /** Lag of the most recent frame, null before the first. */
    get currentLagMs(): number | null {
        const last = this.lags.at(-1);
        return last === undefined ? null : round1(last);
    }

    summary(): RxTimingSummary | null {
        if (this.firstAt === null || this.lastAt === null) return null;
        // Counts the open group if it is a burst (and resets it, so a later summary does not count it twice).
        this.closeGroup();
        const lags = this.lags;
        let min = Number.POSITIVE_INFINITY;
        let maxLag = Number.NEGATIVE_INFINITY;
        for (const l of lags) {
            if (l < min) min = l;
            if (l > maxLag) maxLag = l;
        }
        return {
            frames: lags.length,
            firstFrameAt: this.firstAt,
            lastFrameAt: this.lastAt,
            lagP50Ms: round1(percentile(lags, 50) ?? 0),
            lagP95Ms: round1(percentile(lags, 95) ?? 0),
            lagMaxMs: round1(maxLag),
            lagMinMs: round1(min),
            lagFinalMs: round1(lags.at(-1) ?? 0),
            gaps: this.gaps,
            gapMaxMs: round1(this.gapMax),
            bursts: this.bursts,
            burstMaxFrames: this.burstMax,
            burstLog: this.burstLog.map((b) => ({ at: b.at, gapMs: round1(b.gapMs), frames: b.frames })),
        };
    }

    private closeGroup(): void {
        if (this.groupFrames < this.opts.burstFrames) return;
        this.bursts++;
        if (this.groupFrames > this.burstMax) this.burstMax = this.groupFrames;
        if (this.burstLog.length < this.opts.maxBurstLog) this.burstLog.push({ at: this.groupAt, gapMs: this.groupGapMs, frames: this.groupFrames });
        this.groupFrames = 0;
    }
}

function round1(v: number): number {
    return Math.round(v * 10) / 10;
}
