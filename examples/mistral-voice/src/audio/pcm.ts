/**
 * PCM helpers. All audio in this prototype is signed 16-bit little-endian mono.
 */

export const TCX_SAMPLE_RATE = 8_000;
export const AGENT_SAMPLE_RATE = 48_000;
export const FRAME_MS = 20;
export const TCX_FRAME_SAMPLES = (TCX_SAMPLE_RATE * FRAME_MS) / 1000; // 160
export const AGENT_FRAME_SAMPLES = (AGENT_SAMPLE_RATE * FRAME_MS) / 1000; // 960
export const BYTES_PER_SAMPLE = 2;

/**
 * Returns an Int16Array view over little-endian PCM bytes.
 * Copies only when the input is not 2-byte aligned (Int16Array requires it).
 */
export function bytesToInt16(bytes: Uint8Array): Int16Array {
    const samples = Math.floor(bytes.byteLength / BYTES_PER_SAMPLE);
    if (bytes.byteOffset % BYTES_PER_SAMPLE === 0) {
        return new Int16Array(bytes.buffer, bytes.byteOffset, samples);
    }
    const aligned = new Int16Array(samples);
    new Uint8Array(aligned.buffer).set(bytes.subarray(0, samples * BYTES_PER_SAMPLE));
    return aligned;
}

/** Returns a Uint8Array view over the samples (no copy). */
export function int16ToBytes(samples: Int16Array): Uint8Array {
    return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** Returns a Node Buffer view over the samples (no copy). */
export function int16ToBuffer(samples: Int16Array): Buffer {
    return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** True when every sample is exactly zero (the LiveKit mixer emits such frames when the agent is silent). */
export function isDigitalSilence(samples: Int16Array): boolean {
    for (let i = 0; i < samples.length; i++) {
        if (samples[i] !== 0) return false;
    }
    return true;
}

/** RMS level in dBFS; returns -Infinity for an empty or all-zero frame. */
export function rmsDbfs(samples: Int16Array): number {
    if (samples.length === 0) return Number.NEGATIVE_INFINITY;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
        const s = (samples[i] ?? 0) / 32768;
        sum += s * s;
    }
    if (sum === 0) return Number.NEGATIVE_INFINITY;
    return 10 * Math.log10(sum / samples.length);
}

export function clampInt16(value: number): number {
    if (value > 32767) return 32767;
    if (value < -32768) return -32768;
    return Math.round(value);
}
