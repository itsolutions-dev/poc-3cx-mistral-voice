import { clampInt16 } from './pcm.ts';

/**
 * Integer-ratio polyphase FIR resamplers (8 kHz <-> 48 kHz, ratio 6).
 *
 * The same low-pass prototype filter serves both directions:
 * - upsampling: zero-stuffing + anti-imaging filter, computed per phase;
 * - downsampling: anti-aliasing filter evaluated only on kept samples.
 *
 * Both classes are stateful (filter history is kept across calls), so one
 * instance must be used per audio direction per call.
 */

export interface LowPassDesign {
    /** Number of taps; rounded up to a multiple of the ratio. */
    taps: number;
    /** Cut-off frequency in Hz (centre of the transition band). */
    cutoffHz: number;
    /** Sample rate the filter runs at (the high rate). */
    sampleRate: number;
    /** Kaiser window beta (4.5 ~ 50 dB stop-band attenuation). */
    kaiserBeta: number;
}

export const DEFAULT_DESIGN: LowPassDesign = {
    taps: 144,
    cutoffHz: 3_800,
    sampleRate: 48_000,
    kaiserBeta: 4.55,
};

const RATIO = 6;

/** Zeroth-order modified Bessel function of the first kind (series expansion). */
function besselI0(x: number): number {
    let sum = 1;
    let term = 1;
    const halfX = x / 2;
    for (let k = 1; k < 50; k++) {
        term *= (halfX / k) * (halfX / k);
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

/** Windowed-sinc low-pass FIR with unity DC gain. */
export function designLowPass(design: LowPassDesign, ratio: number = RATIO): Float64Array {
    const taps = Math.ceil(design.taps / ratio) * ratio;
    const h = new Float64Array(taps);
    const fc = design.cutoffHz / design.sampleRate;
    const centre = (taps - 1) / 2;
    const i0Beta = besselI0(design.kaiserBeta);
    let sum = 0;
    for (let n = 0; n < taps; n++) {
        const m = n - centre;
        const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
        const r = (2 * n) / (taps - 1) - 1;
        const window = besselI0(design.kaiserBeta * Math.sqrt(Math.max(0, 1 - r * r))) / i0Beta;
        h[n] = sinc * window;
        sum += h[n] ?? 0;
    }
    for (let n = 0; n < taps; n++) h[n] = (h[n] ?? 0) / sum;
    return h;
}

/** 8 kHz -> 48 kHz. */
export class Upsampler6x {
    private readonly phases: Float64Array[];
    private readonly tapsPerPhase: number;
    /** Doubled ring buffer so that the newest `tapsPerPhase` samples are always contiguous. */
    private readonly history: Float64Array;
    private pos = 0;

    constructor(design: LowPassDesign = DEFAULT_DESIGN) {
        const h = designLowPass(design, RATIO);
        this.tapsPerPhase = h.length / RATIO;
        this.phases = [];
        for (let p = 0; p < RATIO; p++) {
            const phase = new Float64Array(this.tapsPerPhase);
            for (let k = 0; k < this.tapsPerPhase; k++) {
                // Interpolation gain equals the ratio to preserve amplitude.
                phase[k] = (h[p + k * RATIO] ?? 0) * RATIO;
            }
            this.phases.push(phase);
        }
        this.history = new Float64Array(this.tapsPerPhase * 2);
    }

    process(input: Int16Array): Int16Array {
        const out = new Int16Array(input.length * RATIO);
        const n = this.tapsPerPhase;
        let o = 0;
        for (let i = 0; i < input.length; i++) {
            const x = input[i] ?? 0;
            this.history[this.pos] = x;
            this.history[this.pos + n] = x;
            // Newest sample is at index pos + n; walk backwards over the window.
            const newest = this.pos + n;
            for (let p = 0; p < RATIO; p++) {
                const phase = this.phases[p] as Float64Array;
                let acc = 0;
                for (let k = 0; k < n; k++) acc += (phase[k] ?? 0) * (this.history[newest - k] ?? 0);
                out[o++] = clampInt16(acc);
            }
            this.pos = (this.pos + 1) % n;
        }
        return out;
    }

    reset(): void {
        this.history.fill(0);
        this.pos = 0;
    }
}

/** 48 kHz -> 8 kHz. */
export class Downsampler6x {
    private readonly h: Float64Array;
    private readonly taps: number;
    private readonly history: Float64Array;
    private pos = 0;
    /** Number of input samples seen modulo the ratio, preserved across calls. */
    private phase = 0;

    constructor(design: LowPassDesign = DEFAULT_DESIGN) {
        this.h = designLowPass(design, RATIO);
        this.taps = this.h.length;
        this.history = new Float64Array(this.taps * 2);
    }

    process(input: Int16Array): Int16Array {
        const out = new Int16Array(Math.floor((input.length + this.phase) / RATIO));
        const n = this.taps;
        let o = 0;
        for (let i = 0; i < input.length; i++) {
            const x = input[i] ?? 0;
            this.history[this.pos] = x;
            this.history[this.pos + n] = x;
            const newest = this.pos + n;
            this.pos = (this.pos + 1) % n;
            this.phase++;
            if (this.phase === RATIO) {
                this.phase = 0;
                let acc = 0;
                for (let k = 0; k < n; k++) acc += (this.h[k] ?? 0) * (this.history[newest - k] ?? 0);
                out[o++] = clampInt16(acc);
            }
        }
        return o === out.length ? out : out.subarray(0, o);
    }

    reset(): void {
        this.history.fill(0);
        this.pos = 0;
        this.phase = 0;
    }
}
