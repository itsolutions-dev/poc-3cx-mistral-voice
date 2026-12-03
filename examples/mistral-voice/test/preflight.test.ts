import { describe, expect, it } from 'vitest';
import { encodeWav } from '../src/loadtest/wav.ts';
import { float32Stats, lastAudibleFrame, nearestRate, readWavFormat, summarize, wordSimilarity } from '../src/preflight/checks.ts';

function floatBytes(values: number[]): Uint8Array {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    values.forEach((v, i) => view.setFloat32(i * 4, v, true));
    return out;
}

describe('preflight helpers', () => {
    it('reads the format of a WAV header and counts the data actually received', () => {
        const wav = encodeWav(new Int16Array(2400), 24_000);
        const fmt = readWavFormat(wav);
        expect(fmt).toEqual({ audioFormat: 1, channels: 1, sampleRate: 24_000, bitsPerSample: 16, dataOffset: 44, declaredDataBytes: 4800, receivedDataBytes: 4800 });
    });

    it('accepts a streamed WAV whose declared data size is a placeholder', () => {
        const wav = Buffer.from(encodeWav(new Int16Array(100), 22_050));
        wav.writeUInt32LE(0xffffffff, 40);
        const fmt = readWavFormat(wav);
        expect(fmt?.sampleRate).toBe(22_050);
        expect(fmt?.receivedDataBytes).toBe(200);
    });

    it('returns null for something that is not a WAV', () => {
        expect(readWavFormat(new Uint8Array([1, 2, 3, 4]))).toBeNull();
        expect(readWavFormat(floatBytes([0.1, 0.2, 0.3, 0.4]))).toBeNull();
    });

    it('maps a measured rate to the nearest standard rate', () => {
        expect(nearestRate(23_870)).toBe(24_000);
        expect(nearestRate(22_100)).toBe(22_050);
        expect(nearestRate(47_000)).toBe(48_000);
    });

    it('tells float32 PCM from bytes that are not float32 samples', () => {
        const good = float32Stats(floatBytes([0, 0.5, -0.25, 0.99]));
        expect(good).toEqual({ samples: 4, trailingBytes: 0, nonFinite: 0, maxAbs: 0.99 });
        // int16 full-scale samples read as float32 give huge or non-finite values.
        const int16 = new Int16Array([32767, -32768, 32767, -32768, 12345, -12345, 30000, -30000]);
        const bad = float32Stats(new Uint8Array(int16.buffer));
        expect(bad.maxAbs > 1.5 || bad.nonFinite > 0).toBe(true);
        expect(float32Stats(new Uint8Array(6)).trailingBytes).toBe(2);
    });

    it('finds the last audible 20 ms frame', () => {
        const samples = new Int16Array(160 * 5);
        samples.fill(8000, 160, 320 + 160); // frames 1 and 2 loud
        expect(lastAudibleFrame(samples, 160, -45)).toBe(2);
        expect(lastAudibleFrame(new Int16Array(320), 160, -45)).toBe(-1);
    });

    it('compares two transcripts word by word, ignoring case and punctuation', () => {
        expect(wordSimilarity('Che orari avete?', 'che orari avete')).toBe(1);
        expect(wordSimilarity('che orari avete oggi', 'che orari avete')).toBeCloseTo(0.75);
        expect(wordSimilarity('', '')).toBe(1);
        expect(wordSimilarity('uno', '')).toBe(0);
    });

    it('summarizes repeated measurements', () => {
        expect(summarize([300, 100, 200])).toEqual({ n: 3, min: 100, p50: 200, max: 300 });
        expect(summarize([])).toEqual({ n: 0, min: null, p50: null, max: null });
    });
});
