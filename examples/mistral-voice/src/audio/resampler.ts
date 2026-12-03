import { clampInt16 } from './pcm.ts';

/**
 * Integer-ratio polyphase FIR resamplers between the 3CX rate (8 kHz) and a
 * provider rate that is an integer multiple of it (16, 24 or 48 kHz).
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

const RATIO_6 = 6;

/** Common shape of the resamplers (one instance per audio direction per call). */
export interface Resampler {
    process(input: Int16Array): Int16Array;
    reset(): void;
}

/**
 * Low-pass design for a given ratio against 8 kHz: same cut-off and the same
 * number of taps per phase (24) as DEFAULT_DESIGN, which is the ratio-6 case.
 */
export function designForRatio(ratio: number): LowPassDesign {
    return { taps: 24 * ratio, cutoffHz: 3_800, sampleRate: 8_000 * ratio, kaiserBeta: 4.55 };
}

function checkRatio(ratio: number): void {
    if (!Number.isInteger(ratio) || ratio < 1) throw new RangeError(`ratio must be a positive integer, got ${ratio}`);
}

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
export function designLowPass(design: LowPassDesign, ratio: number = RATIO_6): Float64Array {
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

/** 8 kHz -> 8 kHz x ratio. */
export class IntegerUpsampler implements Resampler {
    private readonly ratio: number;
    private readonly phases: Float64Array[];
    private readonly tapsPerPhase: number;
    /** Doubled ring buffer so that the newest `tapsPerPhase` samples are always contiguous. */
    private readonly history: Float64Array;
    private pos = 0;

    constructor(ratio: number, design: LowPassDesign = designForRatio(ratio)) {
        checkRatio(ratio);
        this.ratio = ratio;
        const h = designLowPass(design, ratio);
        this.tapsPerPhase = h.length / ratio;
        this.phases = [];
        for (let p = 0; p < ratio; p++) {
            const phase = new Float64Array(this.tapsPerPhase);
            for (let k = 0; k < this.tapsPerPhase; k++) {
                // Interpolation gain equals the ratio to preserve amplitude.
                phase[k] = (h[p + k * ratio] ?? 0) * ratio;
            }
            this.phases.push(phase);
        }
        this.history = new Float64Array(this.tapsPerPhase * 2);
    }

    process(input: Int16Array): Int16Array {
        const ratio = this.ratio;
        const out = new Int16Array(input.length * ratio);
        const n = this.tapsPerPhase;
        let o = 0;
        for (let i = 0; i < input.length; i++) {
            const x = input[i] ?? 0;
            this.history[this.pos] = x;
            this.history[this.pos + n] = x;
            // Newest sample is at index pos + n; walk backwards over the window.
            const newest = this.pos + n;
            for (let p = 0; p < ratio; p++) {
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

/** 8 kHz x ratio -> 8 kHz. */
export class IntegerDownsampler implements Resampler {
    private readonly ratio: number;
    private readonly h: Float64Array;
    private readonly taps: number;
    private readonly history: Float64Array;
    private pos = 0;
    /** Number of input samples seen modulo the ratio, preserved across calls. */
    private phase = 0;

    constructor(ratio: number, design: LowPassDesign = designForRatio(ratio)) {
        checkRatio(ratio);
        this.ratio = ratio;
        this.h = designLowPass(design, ratio);
        this.taps = this.h.length;
        this.history = new Float64Array(this.taps * 2);
    }

    process(input: Int16Array): Int16Array {
        const ratio = this.ratio;
        const out = new Int16Array(Math.floor((input.length + this.phase) / ratio));
        const n = this.taps;
        let o = 0;
        for (let i = 0; i < input.length; i++) {
            const x = input[i] ?? 0;
            this.history[this.pos] = x;
            this.history[this.pos + n] = x;
            const newest = this.pos + n;
            this.pos = (this.pos + 1) % n;
            this.phase++;
            if (this.phase === ratio) {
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

/** 8 kHz -> 48 kHz (the Mistral voice session rate). */
export class Upsampler6x extends IntegerUpsampler {
    constructor(design: LowPassDesign = DEFAULT_DESIGN) {
        super(RATIO_6, design);
    }
}

/** 48 kHz -> 8 kHz. */
export class Downsampler6x extends IntegerDownsampler {
    constructor(design: LowPassDesign = DEFAULT_DESIGN) {
        super(RATIO_6, design);
    }
}

/** Ratio 1: no filtering, a copy so callers may keep the result. */
class PassThrough implements Resampler {
    process(input: Int16Array): Int16Array {
        return input.slice();
    }

    reset(): void {
        // stateless
    }
}

export function createUpsampler(ratio: number): Resampler {
    return ratio === 1 ? new PassThrough() : new IntegerUpsampler(ratio);
}

export function createDownsampler(ratio: number): Resampler {
    return ratio === 1 ? new PassThrough() : new IntegerDownsampler(ratio);
}
