import { BYTES_PER_SAMPLE } from './pcm.ts';

/**
 * Re-chunks an arbitrary byte stream of 16-bit PCM into fixed-size frames.
 * The 3CX inbound stream is an HTTP body, so chunk boundaries are arbitrary
 * and may even split a sample.
 */
export class PcmFramer {
    private readonly frameBytes: number;
    private pending: Buffer = Buffer.alloc(0);

    constructor(frameSamples: number) {
        if (!Number.isInteger(frameSamples) || frameSamples <= 0) {
            throw new RangeError(`frameSamples must be a positive integer, got ${frameSamples}`);
        }
        this.frameBytes = frameSamples * BYTES_PER_SAMPLE;
    }

    /** Appends bytes and returns every complete frame (each frame is an independent copy). */
    push(chunk: Uint8Array): Int16Array[] {
        const data = this.pending.length === 0
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.concat([this.pending, chunk]);
        const frames: Int16Array[] = [];
        let offset = 0;
        while (data.length - offset >= this.frameBytes) {
            const frame = new Int16Array(this.frameBytes / BYTES_PER_SAMPLE);
            for (let i = 0; i < frame.length; i++) frame[i] = data.readInt16LE(offset + i * BYTES_PER_SAMPLE);
            frames.push(frame);
            offset += this.frameBytes;
        }
        // Copy the remainder: the source buffer may be reused by the stream.
        this.pending = Buffer.from(data.subarray(offset));
        return frames;
    }

    get pendingBytes(): number {
        return this.pending.length;
    }

    reset(): void {
        this.pending = Buffer.alloc(0);
    }
}
