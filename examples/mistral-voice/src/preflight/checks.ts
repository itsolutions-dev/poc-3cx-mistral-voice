import { rmsDbfs } from '../audio/pcm.ts';
import { percentile } from '../metrics/stats.ts';

/**
 * Pure helpers of `yarn preflight`: header parsing, rate estimate, transcript
 * comparison. Transcripts are compared in memory and never written anywhere.
 */

export interface WavFormat {
    /** 1 = integer PCM, 3 = IEEE float. */
    audioFormat: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    dataOffset: number;
    /** As written in the header; streamed WAV may carry a placeholder (0 or 0xFFFFFFFF). */
    declaredDataBytes: number;
    /** Bytes after the data chunk header that were actually received. */
    receivedDataBytes: number;
}

/** Reads the fmt and data chunk headers of a RIFF/WAVE buffer; null if it is not one. */
export function readWavFormat(bytes: Uint8Array): WavFormat | null {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let offset = 12;
    let fmt: Omit<WavFormat, 'dataOffset' | 'declaredDataBytes' | 'receivedDataBytes'> | null = null;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === 'fmt ' && body + 16 <= buf.length) {
            fmt = {
                audioFormat: buf.readUInt16LE(body),
                channels: buf.readUInt16LE(body + 2),
                sampleRate: buf.readUInt32LE(body + 4),
                bitsPerSample: buf.readUInt16LE(body + 14),
            };
        } else if (id === 'data') {
            if (fmt === null) return null;
            return { ...fmt, dataOffset: body, declaredDataBytes: size, receivedDataBytes: buf.length - body };
        }
        offset = body + size + (size % 2);
    }
    return null;
}

const STANDARD_RATES = [8_000, 11_025, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000];

export function nearestRate(estimate: number): number {
    let best = STANDARD_RATES[0] ?? estimate;
    for (const rate of STANDARD_RATES) if (Math.abs(rate - estimate) < Math.abs(best - estimate)) best = rate;
    return best;
}

export interface Float32Stats {
    samples: number;
    /** Bytes left over that do not form a whole float32 sample. */
    trailingBytes: number;
    nonFinite: number;
    maxAbs: number;
}

/** Reads bytes as float32 little-endian: real float32 speech stays within about ±1. */
export function float32Stats(bytes: Uint8Array): Float32Stats {
    const samples = Math.floor(bytes.byteLength / 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 4);
    let nonFinite = 0;
    let maxAbs = 0;
    for (let i = 0; i < samples; i++) {
        const v = view.getFloat32(i * 4, true);
        if (!Number.isFinite(v)) nonFinite++;
        else if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
    return { samples, trailingBytes: bytes.byteLength % 4, nonFinite, maxAbs: Math.round(maxAbs * 1e4) / 1e4 };
}

/** Index of the last frame at or above `thresholdDbfs`, -1 if none. */
export function lastAudibleFrame(samples: Int16Array, frameSamples: number, thresholdDbfs: number): number {
    for (let i = Math.floor(samples.length / frameSamples) - 1; i >= 0; i--) {
        if (rmsDbfs(samples.subarray(i * frameSamples, (i + 1) * frameSamples)) >= thresholdDbfs) return i;
    }
    return -1;
}

function words(text: string): string[] {
    return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w !== '');
}

/** 1 - word-level edit distance / longer length: 1 = same words, 0 = nothing in common. */
export function wordSimilarity(a: string, b: string): number {
    const x = words(a);
    const y = words(b);
    const longest = Math.max(x.length, y.length);
    if (longest === 0) return 1;
    let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
    for (let i = 1; i <= x.length; i++) {
        const cur = [i];
        for (let j = 1; j <= y.length; j++) {
            const cost = x[i - 1] === y[j - 1] ? 0 : 1;
            cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
        }
        prev = cur;
    }
    return Math.round((1 - (prev[y.length] ?? longest) / longest) * 1000) / 1000;
}

export interface Summary {
    n: number;
    min: number | null;
    p50: number | null;
    max: number | null;
}

export function summarize(values: readonly number[]): Summary {
    if (values.length === 0) return { n: 0, min: null, p50: null, max: null };
    const round = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);
    return { n: values.length, min: round(Math.min(...values)), p50: round(percentile(values, 50)), max: round(Math.max(...values)) };
}
