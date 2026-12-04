import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption, oneOf } from '../cli-args.ts';
import { PocError, errorMessage } from '../errors.ts';
import { DEFAULT_SEGMENT_OPTIONS, DEFAULT_TURN_OPTIONS, analyzeTurns, findSegments, parseAnyWav, renderAnalysis } from './analyze.ts';
import type { Role } from './analyze.ts';

const USAGE = `Usage: yarn analyze-recording <file.wav> [--threshold=auto|-40] [--merge 700] [--first agent|caller]
                                [--expect 10] [--min-speech 100] [--hangover 300] [--json out.json]

  --threshold  VAD threshold in dBFS (write negative values as --threshold=-40); auto = noise floor + 15 dB
  --merge      pauses shorter than this (ms) stay inside a turn
  --first      who speaks first: agent (welcome message, default) or caller
  --expect     number of caller questions, to check the turn count`;

/** Pauses between speech segments of a call recording: the latency the caller perceives. */
function main(): void {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            threshold: { type: 'string' },
            merge: { type: 'string' },
            first: { type: 'string' },
            expect: { type: 'string' },
            'min-speech': { type: 'string' },
            hangover: { type: 'string' },
            json: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help || positionals.length !== 1) {
        console.log(USAGE);
        if (!values.help) process.exitCode = 1;
        return;
    }
    const file = resolve(process.cwd(), positionals[0] ?? '');
    let threshold: number | 'auto' = 'auto';
    if (values.threshold !== undefined && values.threshold !== 'auto') {
        threshold = Number(values.threshold);
        if (!Number.isFinite(threshold) || threshold >= 0) throw new PocError('config_invalid', `--threshold must be auto or a negative dBFS value, got "${values.threshold}"`);
    }
    const audio = parseAnyWav(readFileSync(file), basename(file));
    const seg = findSegments(audio, {
        ...DEFAULT_SEGMENT_OPTIONS,
        threshold,
        minSpeechMs: intOption(values['min-speech'], 'min-speech', DEFAULT_SEGMENT_OPTIONS.minSpeechMs),
        hangoverMs: intOption(values.hangover, 'hangover', DEFAULT_SEGMENT_OPTIONS.hangoverMs),
    });
    const expect = values.expect === undefined ? undefined : intOption(values.expect, 'expect', 10);
    const analysis = analyzeTurns(seg.segments, {
        mergeMs: intOption(values.merge, 'merge', DEFAULT_TURN_OPTIONS.mergeMs),
        first: oneOf<Role>(values.first, 'first', ['agent', 'caller'], 'agent'),
        ...(expect === undefined ? {} : { expectQuestions: expect }),
    });
    console.log(renderAnalysis(basename(file), audio, seg, analysis));
    if (values.json !== undefined) {
        const out = resolve(process.cwd(), values.json);
        const format = { sampleRate: audio.sampleRate, channels: audio.channels, bitsPerSample: audio.bitsPerSample };
        writeFileSync(out, `${JSON.stringify({ file: basename(file), format, levels: { ...seg, segments: undefined }, segments: seg.segments, ...analysis }, null, 2)}\n`, 'utf-8');
        console.log(`\nwritten ${out}`);
    }
}

try {
    main();
} catch (err) {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
}
