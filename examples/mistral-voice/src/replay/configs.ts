import { PocError } from '../errors.ts';

/**
 * Turn-detection configurations of experiment E1. Mistral's turn detection follows a speech
 * score: the turn starts above `startThreshold`, the end is probable (`turn.eager_end`) when
 * the score drops below `eagerEndThreshold`, and it is over (`turn.end`) when the score stays
 * below `endThreshold` for `minSilenceMs` (docs.mistral.ai, Turn detection). Constraints:
 * start >= eager > end. Provider defaults: 0.5 / 0.5 / 0.33, 500 ms.
 */

export interface TurnDetection {
    startThreshold?: number;
    eagerEndThreshold?: number;
    endThreshold?: number;
    minSilenceMs?: number;
}

export const THRESHOLDS: Record<string, TurnDetection> = {
    /** Provider defaults, as in config.yaml today. */
    def: {},
    /**
     * Readier: the end comes sooner. A higher end threshold and 350 ms of silence
     * (Mistral: "shorter minimum silence, higher end threshold end turns sooner").
     * The eager end cannot be readier than the default (it may not exceed startThreshold 0.5).
     */
    pronta: { endThreshold: 0.4, minSilenceMs: 350 },
    /**
     * More careful: fewer eager ends retracted with turn.resume (Mistral's advice when eager
     * ends fire too often: lower eagerEndThreshold), a stricter end score, and a longer silence.
     */
    prud: { eagerEndThreshold: 0.4, endThreshold: 0.25, minSilenceMs: 600 },
};

export const DELAYS = [80, 160, 240, 480] as const;

export interface ReplayConfig {
    name: string;
    delayMs: number;
    thresholds: string;
    turnDetection: TurnDetection;
}

/** "160-def" -> delay 160 ms, default thresholds. */
export function parseConfigName(name: string): ReplayConfig {
    const m = /^(\d+)-(\w+)$/.exec(name);
    const delay = m === null ? NaN : Number(m[1]);
    const th = m?.[2] ?? '';
    const td = THRESHOLDS[th];
    if (!Number.isInteger(delay) || delay < 80 || delay > 2400 || td === undefined) {
        throw new PocError('config_invalid', `configuration "${name}": expected <delay 80-2400>-<${Object.keys(THRESHOLDS).join('|')}>`);
    }
    return { name, delayMs: delay, thresholds: th, turnDetection: td };
}

export function fullGrid(): string[] {
    return DELAYS.flatMap((d) => Object.keys(THRESHOLDS).map((t) => `${d}-${t}`));
}

/** Recordings of the phone calls of addendum 2 § 4: label -> 3CX recording number; the agent call is number + 1. */
export const CALLS: Record<string, number> = { A1: 1185, A2: 1187, S1: 1189, S2: 1191, L1: 1194, L2: 1196, C1: 1204, C2: 1212 };
