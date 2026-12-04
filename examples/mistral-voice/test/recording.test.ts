import { describe, expect, it } from 'vitest';
import { analyzeChannels, analyzeTurns, findSegments, parseAnyWav } from '../src/recording/analyze.ts';
import type { MonoAudio, Segment } from '../src/recording/analyze.ts';

const RATE = 16_000;

/** Deterministic noise in -1..1. */
function lcg(seed: number): () => number {
    let x = seed;
    return () => {
        x = (x * 1103515245 + 12345) % 2147483648;
        return (x / 2147483648) * 2 - 1;
    };
}

/** Builds a recording: [start s, end s, amplitude] tones over -60 dBFS noise. */
function synth(totalS: number, parts: [number, number, number][]): Int16Array {
    const out = new Int16Array(Math.round(totalS * RATE));
    const noise = lcg(7);
    for (let i = 0; i < out.length; i++) out[i] = Math.round(noise() * 32768 * 0.001);
    for (const [start, end, amp] of parts) {
        for (let i = Math.round(start * RATE); i < Math.round(end * RATE); i++) {
            out[i] = Math.round((out[i] ?? 0) + Math.sin((2 * Math.PI * 220 * i) / RATE) * amp * 32767);
        }
    }
    return out;
}

/** Encodes 16-bit stereo (both channels equal) or 24-bit mono WAV. */
function wav(samples: Int16Array, channels: 1 | 2, bits: 16 | 24): Buffer {
    const bytes = bits / 8;
    const data = samples.length * channels * bytes;
    const buf = Buffer.alloc(44 + data);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + data, 4);
    buf.write('WAVEfmt ', 8, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(RATE, 24);
    buf.writeUInt32LE(RATE * channels * bytes, 28);
    buf.writeUInt16LE(channels * bytes, 32);
    buf.writeUInt16LE(bits, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(data, 40);
    let o = 44;
    for (const s of samples) {
        for (let c = 0; c < channels; c++) {
            if (bits === 16) buf.writeInt16LE(s, o);
            else buf.writeIntLE(s * 256, o, 3);
            o += bytes;
        }
    }
    return buf;
}

// Agent louder (phone speaker close to the recorder) than the caller here: -20 vs -30 dBFS.
const AGENT = 0.14;
const CALLER = 0.045;
const PARTS: [number, number, number][] = [
    [0.5, 2.5, AGENT], // welcome
    [3.4, 4.2, CALLER], [4.5, 5.2, CALLER], // question 1 with a 300 ms pause inside
    [7.0, 8.5, AGENT], [8.9, 10.0, AGENT], // answer 1 (1.8 s), 400 ms pause inside
    [11.0, 12.5, CALLER], // question 2
    [13.9, 16.0, AGENT], // answer 2 (1.4 s)
    [17.0, 18.2, CALLER], // question 3
    [20.6, 22.0, AGENT], // answer 3 (2.4 s)
];

describe('analyze-recording', () => {
    it('reads stereo 16-bit and mono 24-bit WAV', () => {
        const s = synth(1, [[0.2, 0.4, 0.5]]);
        const a = parseAnyWav(wav(s, 2, 16), 'x.wav');
        const b = parseAnyWav(wav(s, 1, 24), 'y.wav');
        expect(a).toMatchObject({ sampleRate: RATE, channels: 2, bitsPerSample: 16 });
        expect(b).toMatchObject({ channels: 1, bitsPerSample: 24 });
        expect(a.samples.length).toBe(s.length);
        expect(Math.abs((a.samples[4000] ?? 0) - (s[4000] ?? 0))).toBeLessThanOrEqual(1);
        expect(Math.abs((b.samples[4000] ?? 0) - (s[4000] ?? 0))).toBeLessThanOrEqual(1);
        expect(() => parseAnyWav(Buffer.from('nope'), 'z')).toThrow(/RIFF/);
    });

    it('finds the pauses between question and answer on a synthetic call', () => {
        const audio: MonoAudio = parseAnyWav(wav(synth(23, PARTS), 1, 16), 'call.wav');
        const seg = findSegments(audio);
        expect(seg.noiseFloorDbfs).toBeLessThan(-55);
        expect(seg.segments).toHaveLength(PARTS.length);
        for (const [i, s] of seg.segments.entries()) {
            expect(s.start).toBeCloseTo(PARTS[i]?.[0] ?? 0, 1);
            expect(s.end).toBeCloseTo(PARTS[i]?.[1] ?? 0, 1);
        }
        const a = analyzeTurns(seg.segments, { mergeMs: 700, first: 'agent', expectQuestions: 3 });
        expect(a.turns.map((t) => t.role)).toEqual(['agent', 'caller', 'agent', 'caller', 'agent', 'caller', 'agent']);
        const answers = a.pauses.filter((p) => p.kind === 'answer').map((p) => p.durationMs);
        expect(answers).toHaveLength(3);
        for (const [i, expected] of [1800, 1400, 2400].entries()) expect(Math.abs((answers[i] ?? 0) - expected)).toBeLessThanOrEqual(40);
        expect(a.pauses.filter((p) => p.kind === 'inner')).toHaveLength(2);
        expect(Math.abs((a.answer.p50 ?? 0) - 1800)).toBeLessThanOrEqual(40);
        expect(a.answerClean.n).toBe(3);
        expect(a.warnings.some((w) => w.includes('attese'))).toBe(false);
    });

    it('flags a short turn that breaks the alternation and a wrong question count', () => {
        // A "sì" (200 ms, caller level) during the wait: from there on the roles are swapped.
        const segs: Segment[] = [
            { start: 0, end: 2, levelDbfs: -20 },
            { start: 3, end: 4.5, levelDbfs: -30 },
            { start: 5.5, end: 5.7, levelDbfs: -30 },
            { start: 7, end: 9, levelDbfs: -20 },
        ];
        const a = analyzeTurns(segs, { mergeMs: 700, first: 'agent', expectQuestions: 1 });
        const doubtful = a.pauses.filter((p) => p.doubts.length > 0);
        expect(doubtful.length).toBeGreaterThan(0);
        expect(doubtful.flatMap((p) => p.doubts).join(' ')).toMatch(/corto|volume/);
        expect(a.warnings.some((w) => w.includes('attese 1 domande'))).toBe(true);
        expect(a.answerClean.n).toBeLessThan(a.answer.n);
    });

    it('stereo with one party per channel: roles from the channels, long inner pauses kept inside the turn', () => {
        // Left = caller, right = agent (3CX call recording); the agent's answer has a 900 ms pause
        // inside, which the mixed-down analysis would split into two turns.
        const callerParts = PARTS.filter((p) => p[2] === CALLER).map(([s, e]): [number, number, number] => [s, e, 0.1]);
        const agentParts: [number, number, number][] = [[0.5, 2.5, 0.1], [7.0, 8.0, 0.1], [8.9, 10.0, 0.1], [13.9, 16.0, 0.1], [20.6, 22.0, 0.1]];
        const left = synth(23, callerParts);
        const right = synth(23, agentParts);
        const inter = new Int16Array(left.length * 2);
        for (let i = 0; i < left.length; i++) {
            inter[2 * i] = left[i] ?? 0;
            inter[2 * i + 1] = right[i] ?? 0;
        }
        const buf = wav(inter, 1, 16);
        // Re-label the mono encoding of interleaved samples as stereo.
        buf.writeUInt16LE(2, 22);
        buf.writeUInt32LE(RATE * 4, 28);
        buf.writeUInt16LE(4, 32);

        const callerAudio = parseAnyWav(buf, 's.wav', 0);
        const agentAudio = parseAnyWav(buf, 's.wav', 1);
        expect(callerAudio.samples.length).toBe(left.length);
        expect(() => parseAnyWav(buf, 's.wav', 2)).toThrow(/channel 3/);

        const a = analyzeChannels(findSegments(callerAudio).segments, findSegments(agentAudio).segments, { expectQuestions: 3 });
        expect(a.turns.map((t) => t.role)).toEqual(['agent', 'caller', 'agent', 'caller', 'agent', 'caller', 'agent']);
        const answers = a.pauses.filter((p) => p.kind === 'answer').map((p) => p.durationMs);
        for (const [i, expected] of [1800, 1400, 2400].entries()) expect(Math.abs((answers[i] ?? 0) - expected)).toBeLessThanOrEqual(40);
        expect(a.answerClean.n).toBe(3);
        expect(a.warnings).toEqual([]);
    });

    it('stereo: overlap, a short echo-like turn and swapped channels are flagged', () => {
        const caller: Segment[] = [{ start: 0, end: 1.5, levelDbfs: -30 }, { start: 5, end: 5.2, levelDbfs: -40 }];
        const agent: Segment[] = [{ start: 1.3, end: 4, levelDbfs: -20 }, { start: 7, end: 9, levelDbfs: -20 }];
        const a = analyzeChannels(caller, agent, { expectQuestions: 3 });
        const doubts = a.pauses.flatMap((p) => p.doubts).join(' ');
        expect(doubts).toMatch(/sovrapposizione/);
        expect(doubts).toMatch(/corto \(200 ms\)/);
        expect(a.warnings.join(' ')).toMatch(/invertiti/);
        expect(a.warnings.join(' ')).toMatch(/attese 3 domande, trovati 2/);
    });
});
