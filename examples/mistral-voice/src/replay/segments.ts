import { EnergyVad } from '../audio/vad.ts';
import { FRAME_MS } from '../audio/pcm.ts';
import { analyzeChannels, findSegments } from '../recording/analyze.ts';
import type { MonoAudio, Segment } from '../recording/analyze.ts';
import type { SpeechSpan } from './turn-metrics.ts';

/**
 * `yarn replay-turns`: the questions of a 3CX stereo recording, cut for the replay.
 * Each caller turn (roles from the channels, as `analyze-recording --channels`) becomes
 * a window from `leadS` before its speech to `tailS` after it, with the original audio
 * of the caller channel (its silence and line noise included).
 */

export interface WindowOptions {
    /** analyze-recording VAD on the caller channel: -45 dBFS keeps the agent's echo out (addendum § 4). */
    callerThresholdDbfs: number;
    callerMinSpeechMs: number;
    /** Caller turns shorter than this (noise, «sì») are not questions. */
    minTurnMs: number;
    leadS: number;
    tailS: number;
    /** A window stops this long before the next caller turn. */
    gapBeforeNextS: number;
    /** The agent's measurement VAD (config `vad`), for the end of speech as `turn_latency.t0`. */
    vad: { thresholdDbfs: number; minSpeechMs: number; hangoverMs: number };
}

export const DEFAULT_WINDOW_OPTIONS: WindowOptions = {
    callerThresholdDbfs: -45,
    callerMinSpeechMs: 300,
    minTurnMs: 500,
    leadS: 1,
    tailS: 4,
    gapBeforeNextS: 0.3,
    vad: { thresholdDbfs: -45, minSpeechMs: 100, hangoverMs: 300 },
};

export interface QuestionWindow {
    index: number;
    /** Seconds in the recording. */
    startS: number;
    endS: number;
    turnStartS: number;
    turnEndS: number;
    /** Shorter than turn end + tailS because the next caller turn came first. */
    clipped: boolean;
    /** Caller speech inside the window (analyze-recording VAD), ms from the window start. */
    callerSpeech: SpeechSpan[];
    /** End of speech by the agent's VAD, ms from the window start. */
    speechEndMs: number;
    /** 8 kHz caller audio of the window. */
    samples: Int16Array;
}

/** End of the caller's speech as the agent's meter would place it (last speech_end up to the turn end). */
export function agentVadSpeechEnd(samples: Int16Array, sampleRate: number, vad: WindowOptions['vad'], turnEndMs: number): number | null {
    const frame = Math.round((sampleRate * FRAME_MS) / 1000);
    const v = new EnergyVad({ ...vad, frameMs: FRAME_MS });
    let last: number | null = null;
    for (let i = 0; (i + 1) * frame <= samples.length; i++) {
        const t = v.push(samples.subarray(i * frame, (i + 1) * frame), (i + 1) * FRAME_MS);
        if (t?.kind === 'speech_end' && t.at <= turnEndMs + 200) last = t.at;
    }
    return last;
}

export function questionWindows(caller: MonoAudio, agent: MonoAudio, opts: WindowOptions = DEFAULT_WINDOW_OPTIONS): QuestionWindow[] {
    const callerSeg = findSegments(caller, { threshold: opts.callerThresholdDbfs, autoMarginDb: 15, minSpeechMs: opts.callerMinSpeechMs, hangoverMs: 300 });
    const agentSeg = findSegments(agent);
    const analysis = analyzeChannels(callerSeg.segments, agentSeg.segments);
    const callerTurns = analysis.turns.filter((t) => t.role === 'caller');
    const questions = callerTurns.filter((t) => (t.end - t.start) * 1000 >= opts.minTurnMs);
    const durationS = caller.samples.length / caller.sampleRate;
    const out: QuestionWindow[] = [];
    let previousEnd = 0;
    for (const q of questions) {
        const next = callerTurns.find((t) => t.start > q.end);
        const startS = Math.max(previousEnd, q.start - opts.leadS, 0);
        const wantedEnd = Math.min(q.end + opts.tailS, durationS);
        const endS = next === undefined ? wantedEnd : Math.min(wantedEnd, next.start - opts.gapBeforeNextS);
        if (endS <= q.end) continue;
        const from = Math.floor(startS * caller.sampleRate);
        const to = Math.floor(endS * caller.sampleRate);
        const samples = caller.samples.slice(from, to);
        const rel = (s: number): number => (s - from / caller.sampleRate) * 1000;
        const callerSpeech = callerSeg.segments
            .filter((s: Segment) => s.end > startS && s.start < endS)
            .map((s) => ({ start: Math.max(0, rel(s.start)), end: Math.min(rel(endS), rel(s.end)) }));
        const turnEndMs = rel(q.end);
        const speechEndMs = agentVadSpeechEnd(samples, caller.sampleRate, opts.vad, turnEndMs) ?? turnEndMs;
        out.push({ index: out.length, startS: from / caller.sampleRate, endS: to / caller.sampleRate, turnStartS: q.start, turnEndS: q.end, clipped: endS < wantedEnd - 1e-6, callerSpeech, speechEndMs, samples });
        previousEnd = to / caller.sampleRate;
    }
    return out;
}

/** Windows back to back, as one stream for one connection; offsets in ms. */
export function concatWindows(windows: readonly QuestionWindow[], sampleRate: number): { samples: Int16Array; offsetsMs: number[]; durationsMs: number[] } {
    const total = windows.reduce((s, w) => s + w.samples.length, 0);
    const samples = new Int16Array(total);
    const offsetsMs: number[] = [];
    const durationsMs: number[] = [];
    let at = 0;
    for (const w of windows) {
        samples.set(w.samples, at);
        offsetsMs.push((at / sampleRate) * 1000);
        durationsMs.push((w.samples.length / sampleRate) * 1000);
        at += w.samples.length;
    }
    return { samples, offsetsMs, durationsMs };
}
