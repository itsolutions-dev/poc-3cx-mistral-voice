import { readFileSync } from 'node:fs';
import { PocError } from '../errors.ts';
import { TCX_SAMPLE_RATE } from '../audio/pcm.ts';

const CONVERT_HINT = 'convert with: sox input.wav -r 8000 -c 1 -b 16 -e signed-integer output.wav';

/**
 * Parses a RIFF/WAVE buffer and returns its samples. Only PCM 16-bit mono
 * 8 kHz is accepted, so that prompts are played exactly as recorded.
 */
export function parseWav(buf: Buffer, name: string): Int16Array {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new PocError('wav_invalid', `${name}: not a RIFF/WAVE file`);
    }
    let offset = 12;
    let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === 'fmt ') {
            if (size < 16 || body + 16 > buf.length) throw new PocError('wav_invalid', `${name}: truncated fmt chunk`);
            format = {
                audioFormat: buf.readUInt16LE(body),
                channels: buf.readUInt16LE(body + 2),
                sampleRate: buf.readUInt32LE(body + 4),
                bitsPerSample: buf.readUInt16LE(body + 14),
            };
        } else if (id === 'data') {
            if (format === null) throw new PocError('wav_invalid', `${name}: data chunk before fmt chunk`);
            const ok = format.audioFormat === 1 && format.channels === 1 && format.bitsPerSample === 16 && format.sampleRate === TCX_SAMPLE_RATE;
            if (!ok) {
                throw new PocError('wav_invalid', `${name}: expected PCM 16-bit mono ${TCX_SAMPLE_RATE} Hz, got format=${format.audioFormat} channels=${format.channels} bits=${format.bitsPerSample} rate=${format.sampleRate}; ${CONVERT_HINT}`);
            }
            const end = Math.min(buf.length, body + size);
            const samples = new Int16Array(Math.floor((end - body) / 2));
            for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(body + i * 2);
            return samples;
        }
        // Chunks are word-aligned.
        offset = body + size + (size % 2);
    }
    throw new PocError('wav_invalid', `${name}: no data chunk`);
}

export function readWav(path: string): Int16Array {
    let buf: Buffer;
    try {
        buf = readFileSync(path);
    } catch (err) {
        throw new PocError('wav_invalid', `Cannot read prompt ${path}`, { cause: err });
    }
    return parseWav(buf, path);
}

/** Builds a WAV buffer (used by tests and to generate silence prompts). */
export function encodeWav(samples: Int16Array, sampleRate = TCX_SAMPLE_RATE): Buffer {
    const dataBytes = samples.length * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i] ?? 0, 44 + i * 2);
    return buf;
}
