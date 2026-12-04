import { errorMessage } from '../errors.ts';
import type { Clock } from '../metrics/clock.ts';
import type { CascadeProbeEvent } from '../metrics/events.ts';
import type { CheckResult } from '../preflight/live.ts';

/**
 * Availability probe of the cascade engine: one round opens realtime
 * transcription and sends a short prompt, streams one chat request, opens
 * realtime speech with the configured voice and asks for a short phrase, then
 * closes everything. The steps are the `yarn preflight` checks (preflight/live.ts),
 * so the probe measures exactly what preflight measures.
 */

/** Short phrase synthesised by the probe (32 characters, billed per character). */
export const PROBE_TTS_TEXT = 'Buongiorno, come posso aiutarla?';
/** Question of the probe's chat request. */
export const PROBE_LLM_QUESTION = 'Buongiorno, a che ora aprite domani?';
/** Output cap of the probe's chat request: only the first token is measured. */
export const PROBE_LLM_MAX_TOKENS = 60;
/** The chat request has no limit of its own: the probe gives up after this long. */
export const PROBE_LLM_TIMEOUT_MS = 20_000;

export interface CascadeProbeSteps {
    stt(): Promise<CheckResult>;
    llm(): Promise<CheckResult>;
    tts(): Promise<CheckResult>;
}

export interface CascadeProbeDeps {
    round: number;
    server: string;
    models: { stt: string; llm: string; tts: string };
    steps: CascadeProbeSteps;
    clock: Clock;
}

function num(v: unknown): number | null {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Stable code for a failed step, from the error text of the Mistral SDK or the
 * WebSocket: http_<status>, server_closed, timeout, network; for a transcription
 * that answered without its result, no_text or no_turn_end.
 */
export function classifyProbeError(message: string, stage: string | undefined, textChars: number | null = null): string {
    const status = /\b(?:status(?: code)?|response|code)[:\s]+([45]\d\d)\b/i.exec(message);
    if (status !== null) return `http_${status[1]}`;
    if (/timed? ?out|timeout|within \d+ ?(?:ms|s)\b/i.test(message)) return 'timeout';
    if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up|network/i.test(message)) return 'network';
    if (/clos(?:e|ed|ing)|1006|1011/i.test(message)) return 'server_closed';
    // A bare status code last, and never a duration ("after 500 ms" is not HTTP 500).
    const bare = /\b([45]\d\d)\b(?!\s*(?:ms|s|sec|seconds?|milliseconds?)\b)/i.exec(message);
    if (bare !== null) return `http_${bare[1]}`;
    if (stage === 'events') return textChars === 0 || textChars === null ? 'no_text' : 'no_turn_end';
    return 'error';
}

async function runStep(step: CascadeProbeEvent['step'], fn: () => Promise<CheckResult>): Promise<CheckResult> {
    try {
        return await fn();
    } catch (err) {
        return { ok: false, errorStage: 'exception', errorMessage: errorMessage(err).slice(0, 300), details: { step } };
    }
}

/** One probe round: the three steps in sequence, one event each. Never throws. */
export async function runCascadeProbe(deps: CascadeProbeDeps): Promise<CascadeProbeEvent[]> {
    const { clock } = deps;
    const events: CascadeProbeEvent[] = [];
    const make = (step: CascadeProbeEvent['step'], r: CheckResult, ms: number | null, extra: Partial<CascadeProbeEvent>): CascadeProbeEvent => {
        const event: CascadeProbeEvent = { type: 'cascade_probe', ts: clock.now(), server: deps.server, round: deps.round, step, model: deps.models[step], ok: r.ok, ms, ...extra };
        if (!r.ok) {
            const message = r.errorMessage ?? 'unknown error';
            event.errorCode = classifyProbeError(message, r.errorStage, extra.textChars ?? null);
            event.errorMessage = message.slice(0, 200);
            if (r.errorStage !== undefined) event.errorStage = r.errorStage;
        }
        return event;
    };

    const stt = await runStep('stt', deps.steps.stt);
    events.push(make('stt', stt, num(stt.details['speechEndToTurnEndMs']), { connectMs: num(stt.details['connectMs']), textChars: num(stt.details['textChars']) ?? 0 }));

    const llm = await runStep('llm', deps.steps.llm);
    events.push(make('llm', llm, num(llm.details['firstTokenMsP50']), {}));

    const tts = await runStep('tts', deps.steps.tts);
    events.push(make('tts', tts, num(tts.details['firstAudioMsFirstGen']), { connectMs: num(tts.details['connectMs']) }));
    return events;
}
