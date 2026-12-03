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

/**
 * Converts raw 32-bit float little-endian PCM (range -1..1) to 16-bit samples.
 * Trailing bytes that do not form a whole sample are ignored: callers that
 * receive arbitrary chunks keep them with `Float32Carry`.
 */
export function float32LeToInt16(bytes: Uint8Array): Int16Array {
    const samples = Math.floor(bytes.byteLength / 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 4);
    const out = new Int16Array(samples);
    for (let i = 0; i < samples; i++) out[i] = clampInt16(view.getFloat32(i * 4, true) * 32767);
    return out;
}

/** Joins float32 chunks whose boundaries may split a sample. */
export class Float32Carry {
    private pending = new Uint8Array(0);

    push(chunk: Uint8Array): Int16Array {
        const data = this.pending.length === 0 ? chunk : concatBytes(this.pending, chunk);
        const whole = data.byteLength - (data.byteLength % 4);
        this.pending = data.slice(whole);
        return float32LeToInt16(data.subarray(0, whole));
    }

    reset(): void {
        this.pending = new Uint8Array(0);
    }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(a, 0);
    out.set(b, a.byteLength);
    return out;
}

export function clampInt16(value: number): number {
    if (value > 32767) return 32767;
    if (value < -32768) return -32768;
    return Math.round(value);
}
