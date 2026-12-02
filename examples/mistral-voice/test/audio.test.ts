import { describe, expect, it } from 'vitest';
import { PcmFramer } from '../src/audio/framer.ts';
import { bytesToInt16, rmsDbfs } from '../src/audio/pcm.ts';
import { LevelHistogram } from '../src/metrics/level-histogram.ts';
import { DEFAULT_DESIGN, Downsampler6x, Upsampler6x, designLowPass } from '../src/audio/resampler.ts';
import { EnergyVad } from '../src/audio/vad.ts';
import type { VadTransition } from '../src/audio/vad.ts';

function sine(n: number, rate: number, freq: number, amplitude: number): Int16Array {
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * amplitude);
    return out;
}

/** RMS of the samples after skipping the filter warm-up. */
function rms(x: Int16Array, skip: number): number {
    let sum = 0;
    let n = 0;
    for (let i = skip; i < x.length; i++) {
        const v = x[i] ?? 0;
        sum += v * v;
        n++;
    }
    return Math.sqrt(sum / n);
}

describe('resampler', () => {
    it('designs a unity-gain filter with a length multiple of the ratio', () => {
        const h = designLowPass(DEFAULT_DESIGN);
        expect(h.length % 6).toBe(0);
        expect(h.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
    });

    it('upsampling 8k -> 48k preserves the amplitude of an in-band tone', () => {
        const input = sine(8000, 8000, 1000, 10000);
        const out = new Upsampler6x().process(input);
        expect(out.length).toBe(48000);
        expect(rms(out, 1000) / rms(input, 200)).toBeCloseTo(1, 1);
    });

    it('downsampling 48k -> 8k preserves an in-band tone and rejects aliases', () => {
        const inBand = new Downsampler6x().process(sine(48000, 48000, 1000, 10000));
        expect(inBand.length).toBe(8000);
        expect(rms(inBand, 200) / (10000 / Math.SQRT2)).toBeCloseTo(1, 1);

        // 6 kHz would fold onto 2 kHz without the anti-aliasing filter.
        const alias = new Downsampler6x().process(sine(48000, 48000, 6000, 10000));
        const attenuationDb = 20 * Math.log10(rms(alias, 200) / (10000 / Math.SQRT2));
        expect(attenuationDb).toBeLessThan(-40);
    });

    it('gives the same output whatever the chunking', () => {
        const input = sine(4800, 48000, 700, 8000);
        const whole = new Downsampler6x().process(input);
        const chunked = new Downsampler6x();
        const parts: number[] = [];
        let offset = 0;
        const sizes = [7, 960, 1, 333, 1920, 1579];
        for (const size of sizes) {
            parts.push(...chunked.process(input.subarray(offset, offset + size)));
            offset += size;
        }
        expect(offset).toBe(input.length);
        expect(parts).toEqual([...whole]);

        const upWhole = new Upsampler6x().process(input.subarray(0, 800));
        const upChunked = new Upsampler6x();
        const upParts = [...upChunked.process(input.subarray(0, 333)), ...upChunked.process(input.subarray(333, 800))];
        expect(upParts).toEqual([...upWhole]);
    });

    it('round trip 8k -> 48k -> 8k keeps the signal (SNR > 30 dB after aligning the delay)', () => {
        const input = sine(8000, 8000, 440, 12000);
        const back = new Downsampler6x().process(new Upsampler6x().process(input));
        let best = { lag: 0, err: Number.POSITIVE_INFINITY };
        for (let lag = 0; lag < 60; lag++) {
            let err = 0;
            for (let i = 500; i < 7000; i++) err += ((back[i + lag] ?? 0) - (input[i] ?? 0)) ** 2;
            if (err < best.err) best = { lag, err };
        }
        let signal = 0;
        for (let i = 500; i < 7000; i++) signal += (input[i] ?? 0) ** 2;
        expect(10 * Math.log10(signal / best.err)).toBeGreaterThan(30);
    });
});

describe('PcmFramer', () => {
    it('re-frames arbitrary chunks, including split samples', () => {
        // 3 frames of 160 samples plus one extra byte (a split sample).
        const samples = Int16Array.from({ length: 481 }, (_, i) => i - 240);
        const bytes = new Uint8Array(samples.buffer).subarray(0, 961);
        const framer = new PcmFramer(160);
        const frames: Int16Array[] = [];
        for (const [a, b] of [[0, 3], [3, 321], [321, 640], [640, 961]] as const) {
            frames.push(...framer.push(bytes.subarray(a, b)));
        }
        expect(frames).toHaveLength(3);
        expect(framer.pendingBytes).toBe(1);
        expect(frames.flatMap((f) => [...f])).toEqual([...samples.subarray(0, 480)]);
    });

    it('rejects an invalid frame size', () => {
        expect(() => new PcmFramer(0)).toThrow(RangeError);
    });
});

describe('pcm helpers', () => {
    it('handles unaligned byte views', () => {
        const raw = new Uint8Array([0, 0x34, 0x12, 0xff, 0xff]);
        expect([...bytesToInt16(raw.subarray(1))]).toEqual([0x1234, -1]);
    });

    it('computes dBFS', () => {
        expect(rmsDbfs(new Int16Array(10))).toBe(Number.NEGATIVE_INFINITY);
        expect(rmsDbfs(Int16Array.from({ length: 100 }, () => 32767))).toBeCloseTo(0, 1);
    });
});

describe('LevelHistogram', () => {
    it('counts frames in 5 dB bins keyed by lower edge, all-zero frames apart', () => {
        const h = new LevelHistogram();
        for (const db of [Number.NEGATIVE_INFINITY, -72.3, -70, -3, 0.5, -130]) h.add(db);
        expect(h.toJSON()).toEqual({ zero: 1, '-100': 1, '-75': 1, '-70': 1, '-5': 2 });
    });
});

describe('EnergyVad', () => {
    const opts = { thresholdDbfs: -40, minSpeechMs: 60, hangoverMs: 100, frameMs: 20 };

    it('declares start back-dated to the first voiced frame and end at the last voiced frame', () => {
        const vad = new EnergyVad(opts);
        const transitions: VadTransition[] = [];
        const pattern = [false, true, true, true, true, false, false, false, false, false, false];
        pattern.forEach((voiced, i) => {
            const t = vad.pushDecision(voiced, (i + 1) * 20);
            if (t) transitions.push(t);
        });
        expect(transitions).toEqual([
            { kind: 'speech_start', at: 20 },
            { kind: 'speech_end', at: 100 },
        ]);
    });

    it('ignores clicks shorter than minSpeechMs', () => {
        const vad = new EnergyVad(opts);
        expect(vad.pushDecision(true, 20)).toBeNull();
        expect(vad.pushDecision(false, 40)).toBeNull();
        expect(vad.isSpeaking).toBe(false);
    });
});
