import { EnergyVad } from '../audio/vad.ts';
import { rmsDbfs } from '../audio/pcm.ts';
import { PocError } from '../errors.ts';
import { percentile } from '../metrics/stats.ts';

/**
 * `yarn analyze-recording`: pauses between speech segments in a recording of a
 * call (a room recording of a phone on speaker, or the 3CX recording), to measure
 * the latency a caller perceives. Pure logic; the CLI reads the file.
 */

// ---------------------------------------------------------------------------
// WAV of any common PCM format, mixed down to mono

export interface MonoAudio {
    sampleRate: number;
    /** Channels in the file (mixed down to one). */
    channels: number;
    bitsPerSample: number;
    samples: Int16Array;
}

/**
 * Reads PCM 16/24/32-bit integer or 32-bit float WAV, any rate; stereo is mixed
 * down, or with `channel` (0 = left) only that channel is kept.
 */
export function parseAnyWav(buf: Buffer, name: string, channel?: number): MonoAudio {
    if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        throw new PocError('wav_invalid', `${name}: not a RIFF/WAVE file (convert with: ffmpeg -i input -ac 1 -c:a pcm_s16le output.wav)`);
    }
    let offset = 12;
    let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
    while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === 'fmt ') {
            let format = buf.readUInt16LE(body);
            // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
            if (format === 0xfffe && size >= 40) format = buf.readUInt16LE(body + 24);
            fmt = { format, channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
        } else if (id === 'data') {
            if (fmt === null) throw new PocError('wav_invalid', `${name}: data chunk before fmt chunk`);
            const { format, channels, sampleRate, bits } = fmt;
            const supported = (format === 1 && (bits === 16 || bits === 24 || bits === 32)) || (format === 3 && bits === 32);
            if (!supported || channels < 1) {
                throw new PocError('wav_invalid', `${name}: unsupported WAV (format ${format}, ${bits} bit, ${channels} channels); convert with: ffmpeg -i input -ac 1 -c:a pcm_s16le output.wav`);
            }
            if (channel !== undefined && (channel < 0 || channel >= channels)) {
                throw new PocError('wav_invalid', `${name}: channel ${channel + 1} requested, the file has ${channels}`);
            }
            // Streamed WAVs may declare a placeholder size: read what is there.
            const end = size === 0 || size === 0xffffffff ? buf.length : Math.min(buf.length, body + size);
            const bytes = bits / 8;
            const frames = Math.floor((end - body) / (bytes * channels));
            const out = new Int16Array(frames);
            const from = channel ?? 0;
            const to = channel === undefined ? channels : channel + 1;
            for (let i = 0; i < frames; i++) {
                let sum = 0;
                for (let c = from; c < to; c++) sum += readSample(buf, body + (i * channels + c) * bytes, format, bits);
                out[i] = Math.max(-32768, Math.min(32767, Math.round((sum / (to - from)) * 32767)));
            }
            return { sampleRate, channels, bitsPerSample: bits, samples: out };
        }
        offset = body + size + (size % 2);
    }
    throw new PocError('wav_invalid', `${name}: no data chunk`);
}

/** One sample in -1..1. */
function readSample(buf: Buffer, at: number, format: number, bits: number): number {
    if (format === 3) return buf.readFloatLE(at);
    if (bits === 16) return buf.readInt16LE(at) / 32768;
    if (bits === 24) return buf.readIntLE(at, 3) / 8388608;
    return buf.readInt32LE(at) / 2147483648;
}

// ---------------------------------------------------------------------------
// Speech segments

export interface Segment {
    /** Seconds from the start of the file. */
    start: number;
    end: number;
    /** Mean RMS level of the voiced frames, dBFS. */
    levelDbfs: number;
}

export interface SegmentOptions {
    /** VAD threshold in dBFS, or 'auto' = noise floor + autoMarginDb. */
    threshold: number | 'auto';
    autoMarginDb: number;
    minSpeechMs: number;
    hangoverMs: number;
}

export const DEFAULT_SEGMENT_OPTIONS: SegmentOptions = { threshold: 'auto', autoMarginDb: 15, minSpeechMs: 100, hangoverMs: 300 };

export interface SegmentResult {
    segments: Segment[];
    thresholdDbfs: number;
    /** 10th percentile of the frame levels: the background noise. */
    noiseFloorDbfs: number;
    /** 90th percentile of the frame levels: roughly the speech level. */
    speechLevelDbfs: number;
    durationS: number;
}

const FRAME_MS = 20;
/** Silent frames (all zeros) count at this level for the statistics. */
const FLOOR_DBFS = -96;

/** Speech segments with the existing energy VAD, on 20 ms frames. */
export function findSegments(audio: MonoAudio, opts: SegmentOptions = DEFAULT_SEGMENT_OPTIONS): SegmentResult {
    const frameSamples = Math.max(1, Math.round((audio.sampleRate * FRAME_MS) / 1000));
    const frameS = frameSamples / audio.sampleRate;
    const count = Math.floor(audio.samples.length / frameSamples);
    const levels = new Float64Array(count);
    for (let i = 0; i < count; i++) {
        const l = rmsDbfs(audio.samples.subarray(i * frameSamples, (i + 1) * frameSamples));
        levels[i] = Number.isFinite(l) ? l : FLOOR_DBFS;
    }
    const all = Array.from(levels);
    const noiseFloor = percentile(all, 10) ?? FLOOR_DBFS;
    const speechLevel = percentile(all, 90) ?? FLOOR_DBFS;
    const threshold = opts.threshold === 'auto' ? Math.min(-20, Math.max(-60, noiseFloor + opts.autoMarginDb)) : opts.threshold;

    // The VAD works in ms; the frame length in ms is fractional for 11025 Hz and the like.
    const vad = new EnergyVad({ thresholdDbfs: threshold, minSpeechMs: opts.minSpeechMs, hangoverMs: opts.hangoverMs, frameMs: frameS * 1000 });
    const segments: Segment[] = [];
    let start: number | null = null;
    let levelSum = 0;
    let levelN = 0;
    for (let i = 0; i < count; i++) {
        const voiced = (levels[i] ?? FLOOR_DBFS) >= threshold;
        const endMs = (i + 1) * frameS * 1000;
        const t = vad.pushDecision(voiced, endMs);
        if (voiced) {
            levelSum += levels[i] ?? 0;
            levelN++;
        }
        if (t?.kind === 'speech_start') {
            start = t.at;
            // Count only the frames of this segment.
            const runFrames = Math.round((endMs - t.at) / (frameS * 1000));
            levelSum = 0;
            levelN = 0;
            for (let k = i - runFrames + 1; k <= i; k++) {
                levelSum += levels[k] ?? 0;
                levelN++;
            }
        } else if (t?.kind === 'speech_end' && start !== null) {
            segments.push({ start: start / 1000, end: t.at / 1000, levelDbfs: round1(levelN === 0 ? threshold : levelSum / levelN) });
            start = null;
        }
    }
    if (start !== null && vad.lastVoicedAt !== null) {
        segments.push({ start: start / 1000, end: vad.lastVoicedAt / 1000, levelDbfs: round1(levelN === 0 ? threshold : levelSum / levelN) });
    }
    return { segments, thresholdDbfs: round1(threshold), noiseFloorDbfs: round1(noiseFloor), speechLevelDbfs: round1(speechLevel), durationS: (count * frameS) };
}

// ---------------------------------------------------------------------------
// Turns and pauses

export type Role = 'agent' | 'caller';

export interface TurnOptions {
    /** Pauses shorter than this stay inside a turn. */
    mergeMs: number;
    /** Who speaks first (the agent's welcome message, normally). */
    first: Role;
    /** Expected number of caller questions, to check the turn count. */
    expectQuestions?: number;
}

export const DEFAULT_TURN_OPTIONS: TurnOptions = { mergeMs: 700, first: 'agent' };

export interface Turn {
    index: number;
    role: Role;
    start: number;
    end: number;
    segments: number;
    levelDbfs: number;
    /** Longest pause kept inside the turn, ms. */
    longestInnerPauseMs: number;
}

export interface Pause {
    /** Seconds. */
    start: number;
    end: number;
    durationMs: number;
    /** inner: within a turn; answer: caller -> agent; reaction: agent -> caller. */
    kind: 'inner' | 'answer' | 'reaction';
    /** Why the reading may be wrong (empty = clean). */
    doubts: string[];
}

export interface RecordingAnalysis {
    turns: Turn[];
    pauses: Pause[];
    /** Answer pauses (caller -> agent), all and without the doubtful ones. */
    answer: PauseStats;
    answerClean: PauseStats;
    warnings: string[];
}

export interface PauseStats {
    n: number;
    p50: number | null;
    p95: number | null;
    min: number | null;
    max: number | null;
}

/** Turns shorter than this may be a noise or a backchannel ("sì") that breaks the alternation. */
const SHORT_TURN_MS = 500;
/** An answer pause longer than this may hide a missing answer (or a tool call). */
const LONG_ANSWER_MS = 6000;
/** A pause kept inside a turn at least this long may have been a turn change. */
const INNER_DOUBT_RATIO = 0.7;
/** Roles whose mean levels differ by this much can be told apart by level. */
const LEVEL_SPLIT_DB = 6;

function stats(values: readonly number[]): PauseStats {
    if (values.length === 0) return { n: 0, p50: null, p95: null, min: null, max: null };
    return { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), min: Math.min(...values), max: Math.max(...values) };
}

export function analyzeTurns(segments: readonly Segment[], opts: TurnOptions = DEFAULT_TURN_OPTIONS): RecordingAnalysis {
    const turns: Turn[] = [];
    const pauses: Pause[] = [];
    const warnings: string[] = [];
    for (const seg of segments) {
        const last = turns.at(-1);
        const gapMs = last === undefined ? Number.POSITIVE_INFINITY : (seg.start - last.end) * 1000;
        if (last !== undefined && gapMs < opts.mergeMs) {
            pauses.push({ start: last.end, end: seg.start, durationMs: round1(gapMs), kind: 'inner', doubts: gapMs >= opts.mergeMs * INNER_DOUBT_RATIO ? ['pausa vicina alla soglia di fusione: forse un cambio di turno'] : [] });
            const span = (last.end - last.start) + (seg.end - seg.start);
            last.levelDbfs = (last.levelDbfs * (last.end - last.start) + seg.levelDbfs * (seg.end - seg.start)) / Math.max(span, 1e-9);
            last.longestInnerPauseMs = Math.max(last.longestInnerPauseMs, gapMs);
            last.end = seg.end;
            last.segments++;
            continue;
        }
        const role: Role = turns.length % 2 === 0 ? opts.first : opts.first === 'agent' ? 'caller' : 'agent';
        if (last !== undefined) {
            pauses.push({ start: last.end, end: seg.start, durationMs: round1(gapMs), kind: role === 'agent' ? 'answer' : 'reaction', doubts: [] });
        }
        turns.push({ index: turns.length, role, start: seg.start, end: seg.end, segments: 1, levelDbfs: seg.levelDbfs, longestInnerPauseMs: 0 });
    }

    // Doubts on the turn changes.
    const roleLevel = (r: Role): number | null => {
        const own = turns.filter((t) => t.role === r).map((t) => t.levelDbfs);
        return own.length === 0 ? null : own.reduce((a, b) => a + b, 0) / own.length;
    };
    const agentLevel = roleLevel('agent');
    const callerLevel = roleLevel('caller');
    const byLevel = agentLevel !== null && callerLevel !== null && Math.abs(agentLevel - callerLevel) >= LEVEL_SPLIT_DB;
    const turnDoubts = (t: Turn): string[] => {
        const d: string[] = [];
        if ((t.end - t.start) * 1000 < SHORT_TURN_MS) d.push(`turno ${t.index} corto (${Math.round((t.end - t.start) * 1000)} ms): rumore o «sì»?`);
        if (byLevel && agentLevel !== null && callerLevel !== null) {
            const own = t.role === 'agent' ? agentLevel : callerLevel;
            const other = t.role === 'agent' ? callerLevel : agentLevel;
            if (Math.abs(t.levelDbfs - other) < Math.abs(t.levelDbfs - own)) d.push(`turno ${t.index} ha il volume dell'altra parte: alternanza saltata?`);
        }
        if (t.longestInnerPauseMs >= opts.mergeMs * INNER_DOUBT_RATIO) d.push(`turno ${t.index} contiene una pausa di ${Math.round(t.longestInnerPauseMs)} ms`);
        return d;
    };
    let turnIdx = 0;
    for (const p of pauses) {
        if (p.kind === 'inner') continue;
        turnIdx++;
        const before = turns[turnIdx - 1];
        const after = turns[turnIdx];
        if (before !== undefined) p.doubts.push(...turnDoubts(before));
        if (after !== undefined) p.doubts.push(...turnDoubts(after));
        if (p.kind === 'answer' && p.durationMs > LONG_ANSWER_MS) p.doubts.push(`attesa oltre ${LONG_ANSWER_MS / 1000} s: risposta mancata?`);
    }

    const callerTurns = turns.filter((t) => t.role === 'caller').length;
    if (opts.expectQuestions !== undefined && callerTurns !== opts.expectQuestions) {
        warnings.push(`attese ${opts.expectQuestions} domande, trovati ${callerTurns} turni del chiamante: l'alternanza va controllata a mano`);
    }
    if (byLevel && agentLevel !== null && callerLevel !== null) {
        warnings.push(`volume medio: agente ${round1(agentLevel)} dBFS, chiamante ${round1(callerLevel)} dBFS (le parti si distinguono anche dal volume)`);
    }
    const answers = pauses.filter((p) => p.kind === 'answer');
    return {
        turns: turns.map((t) => ({ ...t, levelDbfs: round1(t.levelDbfs), longestInnerPauseMs: round1(t.longestInnerPauseMs) })),
        pauses,
        answer: stats(answers.map((p) => p.durationMs)),
        answerClean: stats(answers.filter((p) => p.doubts.length === 0).map((p) => p.durationMs)),
        warnings,
    };
}

/**
 * Turns and pauses of a recording with one party per channel (the 3CX call
 * recording is stereo: caller on one side, agent on the other). The roles come
 * from the channels, not from an assumed alternation: a turn is a run of one
 * party's segments not interrupted by the other party's speech, however long
 * its inner pauses. An answer pause is the start of the agent's next turn minus
 * the end of the caller's turn; negative when the agent started while the caller
 * was still speaking.
 */
export function analyzeChannels(caller: readonly Segment[], agent: readonly Segment[], opts: { expectQuestions?: number } = {}): RecordingAnalysis {
    const tagged = [...caller.map((s) => ({ ...s, role: 'caller' as Role })), ...agent.map((s) => ({ ...s, role: 'agent' as Role }))].sort((a, b) => a.start - b.start);
    const turns: Turn[] = [];
    const pauses: Pause[] = [];
    const warnings: string[] = [];
    for (const seg of tagged) {
        const last = turns.at(-1);
        if (last !== undefined && last.role === seg.role) {
            const gapMs = (seg.start - last.end) * 1000;
            if (gapMs > 0) pauses.push({ start: last.end, end: seg.start, durationMs: round1(gapMs), kind: 'inner', doubts: [] });
            const span = (last.end - last.start) + (seg.end - seg.start);
            last.levelDbfs = (last.levelDbfs * (last.end - last.start) + seg.levelDbfs * (seg.end - seg.start)) / Math.max(span, 1e-9);
            last.longestInnerPauseMs = Math.max(last.longestInnerPauseMs, Math.max(0, gapMs));
            last.end = Math.max(last.end, seg.end);
            last.segments++;
            continue;
        }
        if (last !== undefined) {
            const gapMs = (seg.start - last.end) * 1000;
            const doubts: string[] = [];
            const prevMs = (last.end - last.start) * 1000;
            if (prevMs < SHORT_TURN_MS) doubts.push(`turno ${last.index} corto (${Math.round(prevMs)} ms): rumore, eco o «sì»?`);
            if (gapMs < 0) doubts.push('sovrapposizione: la parte successiva ha iniziato prima che l\'altra finisse');
            const kind = seg.role === 'agent' ? 'answer' : 'reaction';
            if (kind === 'answer' && gapMs > LONG_ANSWER_MS) doubts.push(`attesa oltre ${LONG_ANSWER_MS / 1000} s: risposta mancata?`);
            pauses.push({ start: last.end, end: seg.start, durationMs: round1(gapMs), kind, doubts });
        }
        turns.push({ index: turns.length, role: seg.role, start: seg.start, end: seg.end, segments: 1, levelDbfs: seg.levelDbfs, longestInnerPauseMs: 0 });
    }
    // A short turn after the pause is doubtful too (a noise heard as the answer).
    let t = 0;
    for (const p of pauses) {
        if (p.kind === 'inner') continue;
        t++;
        const after = turns[t];
        if (after !== undefined && (after.end - after.start) * 1000 < SHORT_TURN_MS) p.doubts.push(`turno ${after.index} corto (${Math.round((after.end - after.start) * 1000)} ms): rumore, eco o «sì»?`);
    }
    if (turns[0]?.role === 'caller') warnings.push('il primo a parlare è il chiamante: i canali sono forse invertiti?');
    const callerTurns = turns.filter((x) => x.role === 'caller').length;
    if (opts.expectQuestions !== undefined && callerTurns !== opts.expectQuestions) {
        warnings.push(`attese ${opts.expectQuestions} domande, trovati ${callerTurns} turni del chiamante (con la chiusura sono attesi ${opts.expectQuestions + 1})`);
    }
    const answers = pauses.filter((p) => p.kind === 'answer');
    return {
        turns: turns.map((x) => ({ ...x, levelDbfs: round1(x.levelDbfs), longestInnerPauseMs: round1(x.longestInnerPauseMs) })),
        pauses,
        answer: stats(answers.map((p) => p.durationMs)),
        answerClean: stats(answers.filter((p) => p.doubts.length === 0).map((p) => p.durationMs)),
        warnings,
    };
}

// ---------------------------------------------------------------------------
// Text output

function clock(s: number): string {
    const m = Math.floor(s / 60);
    const rest = s - m * 60;
    return `${String(m).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}

function msOrDash(v: number | null): string {
    return v === null ? '—' : `${Math.round(v)} ms`;
}

const ROLE_LABEL: Record<Role, string> = { agent: 'agente', caller: 'chiamante' };
const KIND_LABEL: Record<Pause['kind'], string> = { inner: 'interna', answer: 'chiamante → agente', reaction: 'agente → chiamante' };

function levelLine(label: string, seg: SegmentResult): string {
    return `${label}rumore di fondo ${seg.noiseFloorDbfs} dBFS, parlato ~${seg.speechLevelDbfs} dBFS, soglia VAD ${seg.thresholdDbfs} dBFS, segmenti ${seg.segments.length}`;
}

/**
 * Text report. `seg` is one result (mixed-down file) or one per role (channel
 * mode); with channels the roles are read from them and inner pauses are left
 * out of the table (they are part of a party's own speech).
 */
export function renderAnalysis(file: string, audio: MonoAudio, seg: SegmentResult | { caller: SegmentResult; agent: SegmentResult; channels: string }, a: RecordingAnalysis): string {
    const byChannel = 'caller' in seg;
    const duration = byChannel ? seg.caller.durationS : seg.durationS;
    const shown = byChannel ? a.pauses.filter((p) => p.kind !== 'inner') : a.pauses;
    const lines = [
        `File: ${file} (${audio.sampleRate} Hz, ${audio.bitsPerSample} bit, canali: ${audio.channels}, ${duration.toFixed(1)} s)`,
        ...(byChannel
            ? [`Ruoli dai canali: ${seg.channels}`, levelLine('Chiamante: ', seg.caller), levelLine('Agente: ', seg.agent)]
            : [levelLine('Livelli: ', seg)]),
        `Turni: ${a.turns.length}`,
        '',
        '| # | Inizio | Fine | Durata | Tipo | Dubbi |',
        '| --- | --- | --- | --- | --- | --- |',
        ...shown.map((p, i) => `| ${i + 1} | ${clock(p.start)} | ${clock(p.end)} | ${Math.round(p.durationMs)} ms | ${KIND_LABEL[p.kind]} | ${p.doubts.join('; ')} |`),
        '',
        byChannel
            ? 'Pause fra domanda e risposta (chiamante → agente), ruoli dai canali'
            : `Pause fra domanda e risposta (chiamante → agente), assumendo che i turni si alternino a partire da: ${a.turns[0] === undefined ? '—' : ROLE_LABEL[a.turns[0].role]}`,
        `- tutte: n=${a.answer.n}, p50 ${msOrDash(a.answer.p50)}, p95 ${msOrDash(a.answer.p95)}, min ${msOrDash(a.answer.min)}, max ${msOrDash(a.answer.max)}`,
        `- senza i casi dubbi: n=${a.answerClean.n}, p50 ${msOrDash(a.answerClean.p50)}, p95 ${msOrDash(a.answerClean.p95)}`,
    ];
    if (a.warnings.length > 0) lines.push('', ...a.warnings.map((w) => `Attenzione: ${w}`));
    return lines.join('\n');
}

function round1(v: number): number {
    return Math.round(v * 10) / 10;
}
