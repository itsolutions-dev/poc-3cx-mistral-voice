import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption, oneOf } from '../cli-args.ts';
import { PocError, errorMessage } from '../errors.ts';
import { DEFAULT_SEGMENT_OPTIONS, DEFAULT_TURN_OPTIONS, analyzeChannels, analyzeTurns, findSegments, parseAnyWav, renderAnalysis } from './analyze.ts';
import type { Role } from './analyze.ts';

const USAGE = `Usage: yarn analyze-recording <file.wav> [--threshold=auto|-40] [--merge 700] [--first agent|caller]
                                [--channels caller,agent|agent,caller] [--caller-threshold=-45] [--expect 10] [--min-speech 100] [--hangover 300] [--json out.json]

  --threshold  VAD threshold in dBFS (write negative values as --threshold=-40); auto = noise floor + 15 dB
  --merge      pauses shorter than this (ms) stay inside a turn
  --first      who speaks first: agent (welcome message, default) or caller
  --expect     number of caller questions, to check the turn count
  --channels   stereo with one party per channel (the 3CX call recording): the roles of the left and right
               channel, e.g. caller,agent. Each channel gets its own VAD; --merge and --first are not used
  --caller-threshold  channel mode: VAD threshold of the caller channel only (the agent's echo leaks into it)`;

/** Pauses between speech segments of a call recording: the latency the caller perceives. */
function main(): void {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            threshold: { type: 'string' },
            merge: { type: 'string' },
            channels: { type: 'string' },
            'caller-threshold': { type: 'string' },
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
    const dbfsOption = (v: string | undefined, name: string): number | 'auto' => {
        if (v === undefined || v === 'auto') return 'auto';
        const n = Number(v);
        if (!Number.isFinite(n) || n >= 0) throw new PocError('config_invalid', `--${name} must be auto or a negative dBFS value, got "${v}"`);
        return n;
    };
    const threshold = dbfsOption(values.threshold, 'threshold');
    const callerThreshold = values['caller-threshold'] === undefined ? threshold : dbfsOption(values['caller-threshold'], 'caller-threshold');
    const segOpts = {
        ...DEFAULT_SEGMENT_OPTIONS,
        threshold,
        minSpeechMs: intOption(values['min-speech'], 'min-speech', DEFAULT_SEGMENT_OPTIONS.minSpeechMs),
        hangoverMs: intOption(values.hangover, 'hangover', DEFAULT_SEGMENT_OPTIONS.hangoverMs),
    };
    const expect = values.expect === undefined ? undefined : intOption(values.expect, 'expect', 10);
    const buf = readFileSync(file);

    if (values.channels !== undefined) {
        const roles = values.channels.split(',').map((r) => r.trim());
        if (roles.length !== 2 || !roles.includes('caller') || !roles.includes('agent')) {
            throw new PocError('config_invalid', `--channels must be caller,agent or agent,caller, got "${values.channels}"`);
        }
        const callerCh = roles.indexOf('caller');
        const callerAudio = parseAnyWav(buf, basename(file), callerCh);
        const agentAudio = parseAnyWav(buf, basename(file), 1 - callerCh);
        const caller = findSegments(callerAudio, { ...segOpts, threshold: callerThreshold });
        const agent = findSegments(agentAudio, segOpts);
        const analysis = analyzeChannels(caller.segments, agent.segments, expect === undefined ? {} : { expectQuestions: expect });
        const label = `sinistro = ${callerCh === 0 ? 'chiamante' : 'agente'}, destro = ${callerCh === 0 ? 'agente' : 'chiamante'}`;
        console.log(renderAnalysis(basename(file), callerAudio, { caller, agent, channels: label }, analysis));
        if (values.json !== undefined) {
            const out = resolve(process.cwd(), values.json);
            const format = { sampleRate: callerAudio.sampleRate, channels: callerAudio.channels, bitsPerSample: callerAudio.bitsPerSample, roles: label };
            const lv = (r: typeof caller) => ({ ...r, segments: undefined });
            writeFileSync(out, `${JSON.stringify({ file: basename(file), format, levels: { caller: lv(caller), agent: lv(agent) }, segments: { caller: caller.segments, agent: agent.segments }, ...analysis }, null, 2)}
`, 'utf-8');
            console.log(`
written ${out}`);
        }
        return;
    }

    const audio = parseAnyWav(buf, basename(file));
    const seg = findSegments(audio, segOpts);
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
