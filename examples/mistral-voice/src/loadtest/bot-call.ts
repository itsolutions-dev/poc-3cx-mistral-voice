import { PcmFramer } from '../audio/framer.ts';
import { FRAME_MS, TCX_FRAME_SAMPLES, TCX_SAMPLE_RATE, int16ToBuffer } from '../audio/pcm.ts';
import type { BotConfig, PocConfig } from '../config.ts';
import { PocError, errorCode, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { Scenario } from '../metrics/events.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import { BotEar, WaitTimeoutError } from './bot-ear.ts';
import { abortReason } from './run-deadline.ts';
import { RxTimingMeter } from './rx-timing.ts';

/** A conversation prompt with what the analysis needs to know about it. */
export interface PromptClip {
    name: string;
    samples: Int16Array;
    /** Silence after the last frame at or above the VAD threshold. */
    trailingSilenceMs: number;
}

export interface BotPrompts {
    turns: PromptClip[];
    longAnswer: Int16Array;
    bargeIn: Int16Array;
}

/** The parts of the SDK's AudioWriter the bot uses. */
export interface BotAudioWriter {
    write(chunk: Buffer): void;
    onceDrained(cb: () => void): void;
}

/** The parts of a 3CX participant the bot uses (keeps the SDK out of tests). */
export interface BotParticipant {
    readonly id: number;
    readonly destroyed: boolean;
    readonly info: { callid?: number };
    getAudioStream(): Promise<AsyncIterable<Uint8Array | string>>;
    getAudioWriter(): BotAudioWriter;
    drop(): Promise<void>;
}

/** Places the bot's calls (OutboundCallTracker in the CLI). */
export interface CallPlacer {
    place(destination: string, timeoutMs: number, signal: AbortSignal): Promise<BotParticipant>;
    release(id: number): void;
}

export interface BotCallDeps {
    tracker: CallPlacer;
    destination: string;
    bot: BotConfig;
    vad: PocConfig['vad'];
    agentSilenceGapMs: number;
    interruptionWindowMs: number;
    prompts: BotPrompts;
    recorder: MetricRecorder;
    clock: Clock;
    log: Logger;
    runId: string;
    callIndex: number;
    scenario: Scenario;
    /** Concurrency scenario: how long to keep the conversation going. */
    durationMs: number;
    /** Interruption scenario: valid trials to perform on this call. */
    trials: number;
    signal: AbortSignal;
    random?: () => number;
}

/** Tolerance when matching an agent speech start to a prompt end (VAD start is back-dated to the first voiced frame). */
const SPEECH_START_TOLERANCE_MS = 50;
/** The agent counts as "currently speaking" if a voiced frame arrived this recently. */
const SPEAKING_NOW_MS = 200;
/**
 * A prompt must be handed to the PBX within its length plus this margin. The SDK
 * writer only drains while its send stream is open: if 3CX has closed the call it
 * retries for ever and `onceDrained` never fires (run left hanging on 2026-12-03).
 */
const PLAY_MARGIN_MS = 5_000;
/** A drop request that does not answer is abandoned after this long. */
const DROP_TIMEOUT_MS = 5_000;

/**
 * One synthetic caller: places a call to the agent, plays recorded prompts and
 * measures what it hears back. All timestamps are taken on the bot side, so
 * they include the PBX media path in both directions.
 */
export async function runBotCall(deps: BotCallDeps): Promise<void> {
    const { recorder, clock, runId } = deps;
    const callId = `bot-${runId}-${deps.callIndex}`;
    const log = deps.log.child({ callId });
    const startedAt = clock.now();
    recorder.record({ type: 'call_started', ts: startedAt, side: 'bot', callId, runId });

    let participant: BotParticipant | null = null;
    let reason = 'completed';
    /** Why the receive stream ended while the call was running; null while it is open. */
    let streamClosed: string | null = null;
    const rx = new RxTimingMeter();
    let pbxCallId: number | null = null;
    const localAbort = new AbortController();
    const signal = AbortSignal.any([deps.signal, localAbort.signal]);
    try {
        participant = await deps.tracker.place(deps.destination, deps.bot.callSetupTimeoutMs, signal);
        pbxCallId = participant.info.callid ?? null;
        const ear = new BotEar({ ...deps.vad, frameMs: FRAME_MS });
        const input = await participant.getAudioStream();
        // The stream ends when the call is dropped (by us after the scenario, or by the PBX). Ending
        // or failing while the scenario runs means the call is gone: stop the scenario at once.
        void listen(input, ear, rx, clock).then(
            () => 'stream ended',
            (err: unknown) => errorMessage(err),
        ).then((why) => {
            if (signal.aborted) return;
            streamClosed = why;
            log.warn({ err: why }, 'bot audio input ended during the call');
            localAbort.abort(new PocError('stream_closed', `3CX audio stream closed: ${why}`));
        });
        const handle = participant;
        const ctx: ScenarioContext = {
            deps,
            ear,
            callId,
            log,
            signal,
            rx,
            pbxCallId,
            play: (samples) => play(handle, samples, clock, signal),
            random: deps.random ?? Math.random,
        };
        await waitForWelcome(ctx);
        if (deps.scenario === 'concurrency') await runConversation(ctx);
        else await runInterruptions(ctx);
    } catch (err) {
        const stage = participant === null ? 'setup' : 'scenario';
        if (streamClosed !== null) {
            reason = 'stream_closed';
            recorder.record({ type: 'call_error', ts: clock.now(), side: 'bot', callId, runId, stage: 'audio', code: 'stream_closed', message: streamClosed, fatal: true });
        } else if (deps.signal.aborted) {
            reason = abortReason(deps.signal);
            recorder.record({ type: 'call_error', ts: clock.now(), side: 'bot', callId, runId, stage, code: reason, message: errorMessage(deps.signal.reason), fatal: true });
        } else {
            reason = 'error';
            recorder.record({
                type: 'call_error',
                ts: clock.now(),
                side: 'bot',
                callId,
                runId,
                stage,
                code: errorCode(err, participant === null ? 'call_setup_failed' : 'scenario_failed'),
                message: errorMessage(err),
                fatal: true,
            });
        }
        log.warn({ err: errorMessage(err), reason }, 'bot call failed');
    } finally {
        localAbort.abort();
        if (participant !== null) {
            deps.tracker.release(participant.id);
            if (!participant.destroyed) {
                await withTimeout(participant.drop(), DROP_TIMEOUT_MS, 'drop').catch((err: unknown) => log.warn({ err: errorMessage(err) }, 'drop failed'));
            }
        }
        const timing = rx.summary();
        if (timing !== null) recorder.record({ type: 'bot_rx_timing', ts: clock.now(), callId, runId, pbxCallId, ...timing });
        recorder.record({ type: 'call_ended', ts: clock.now(), side: 'bot', callId, runId, reason, durationMs: Math.round(clock.now() - startedAt) });
    }
}

interface ScenarioContext {
    deps: BotCallDeps;
    ear: BotEar;
    callId: string;
    log: Logger;
    signal: AbortSignal;
    rx: RxTimingMeter;
    pbxCallId: number | null;
    /** Plays a prompt and resolves when its last frame has been handed to the PBX. */
    play: (samples: Int16Array) => Promise<number>;
    random: () => number;
}

async function listen(input: AsyncIterable<Uint8Array | string>, ear: BotEar, rx: RxTimingMeter, clock: Clock): Promise<void> {
    const framer = new PcmFramer(TCX_FRAME_SAMPLES);
    for await (const chunk of input) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
        for (const frame of framer.push(bytes)) {
            const at = clock.now();
            rx.onFrame(at);
            ear.onFrame(frame, at);
        }
    }
}

/**
 * Hands a prompt to the PBX; resolves when its last frame has been sent (the SDK
 * writer paces at 20 ms). Rejects on abort, or if it is not sent within its
 * length plus PLAY_MARGIN_MS.
 */
export function play(participant: BotParticipant, samples: Int16Array, clock: Clock, signal: AbortSignal): Promise<number> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    const writer = participant.getAudioWriter();
    writer.write(int16ToBuffer(samples));
    const limitMs = Math.round((samples.length / TCX_SAMPLE_RATE) * 1000) + PLAY_MARGIN_MS;
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            fn();
        };
        const onAbort = (): void => finish(() => reject(abortError(signal)));
        const timer = setTimeout(() => finish(() => reject(new PocError('play_timeout', `prompt not sent to the PBX within ${limitMs} ms`))), limitMs);
        signal.addEventListener('abort', onAbort, { once: true });
        writer.onceDrained(() => finish(() => resolve(clock.now())));
    });
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function waitForWelcome(ctx: ScenarioContext): Promise<void> {
    const { ear, deps, signal } = ctx;
    try {
        await ear.waitForSpeechStart(0, deps.bot.welcomeTimeoutMs, signal);
    } catch (err) {
        if (err instanceof WaitTimeoutError) {
            ctx.log.info('no welcome message heard');
            return;
        }
        throw err;
    }
    await ear.waitForSilence(deps.bot.agentEndSilenceMs, deps.bot.maxAgentTurnMs, signal);
}

async function runConversation(ctx: ScenarioContext): Promise<void> {
    const { deps, ear, signal } = ctx;
    const endAt = deps.clock.now() + deps.durationMs;
    let turn = 0;
    while (deps.clock.now() < endAt && !signal.aborted) {
        const prompt = deps.prompts.turns[turn % deps.prompts.turns.length] as PromptClip;
        turn++;
        const t0 = await ctx.play(prompt.samples);
        if (ear.snapshot.speaking) {
            recordScenarioError(ctx, 'agent_overlap', 'agent was speaking when the prompt ended');
            await ear.waitForSilence(deps.bot.agentEndSilenceMs, deps.bot.maxAgentTurnMs, signal);
            continue;
        }
        let answer;
        try {
            answer = await ear.waitForSpeechStart(t0 - SPEECH_START_TOLERANCE_MS, deps.bot.answerTimeoutMs, signal);
        } catch (err) {
            if (!(err instanceof WaitTimeoutError)) throw err;
            recordScenarioError(ctx, 'no_answer', `no agent speech within ${deps.bot.answerTimeoutMs} ms`);
            continue;
        }
        const t1 = Math.max(answer.lastSpeechStartAt ?? t0, t0);
        deps.recorder.record({
            type: 'turn_latency',
            ts: deps.clock.now(),
            side: 'bot',
            callId: ctx.callId,
            runId: deps.runId,
            t0,
            t1,
            latencyMs: Math.round((t1 - t0) * 100) / 100,
        });
        deps.recorder.record({
            type: 'bot_turn',
            ts: deps.clock.now(),
            callId: ctx.callId,
            runId: deps.runId,
            pbxCallId: ctx.pbxCallId,
            turn,
            prompt: prompt.name,
            promptTrailingSilenceMs: prompt.trailingSilenceMs,
            t0,
            speechEndAt: t0 - prompt.trailingSilenceMs,
            t1,
            rxLagMs: ctx.rx.currentLagMs,
        });
        await ear.waitForSilence(deps.bot.agentEndSilenceMs, deps.bot.maxAgentTurnMs, signal);
        await sleep(300 + ctx.random() * 500, signal);
    }
}

async function runInterruptions(ctx: ScenarioContext): Promise<void> {
    const { deps, ear, signal } = ctx;
    let valid = 0;
    let attempts = 0;
    const maxAttempts = deps.trials * 3;
    while (valid < deps.trials && attempts < maxAttempts && !signal.aborted) {
        attempts++;
        const t0 = await ctx.play(deps.prompts.longAnswer);
        try {
            await ear.waitForSpeechStart(t0 - SPEECH_START_TOLERANCE_MS, deps.bot.answerTimeoutMs, signal);
        } catch (err) {
            if (!(err instanceof WaitTimeoutError)) throw err;
            recordScenarioError(ctx, 'no_answer', 'no answer to the long-answer prompt');
            continue;
        }
        const delay = deps.bot.bargeInDelayMinMs + ctx.random() * (deps.bot.bargeInDelayMaxMs - deps.bot.bargeInDelayMinMs);
        await sleep(delay, signal);

        const before = ear.snapshot;
        const speakingNow = before.speaking && before.lastVoicedAt !== null && before.now - before.lastVoicedAt < SPEAKING_NOW_MS;
        if (!speakingNow) {
            recordScenarioError(ctx, 'agent_finished_before_barge_in', 'answer too short for a barge-in trial');
            await ear.waitForSilence(deps.bot.agentEndSilenceMs, deps.bot.maxAgentTurnMs, signal);
            continue;
        }

        const bargeInAt = deps.clock.now();
        const bargeInDone = ctx.play(deps.prompts.bargeIn);
        let agentSilentAt: number | null = null;
        try {
            const after = await ear.waitFor(
                'agent silence gap',
                (s) => s.lastVoicedAt !== null && s.now - s.lastVoicedAt >= deps.agentSilenceGapMs,
                deps.interruptionWindowMs,
                signal,
            );
            agentSilentAt = Math.max(after.lastVoicedAt ?? bargeInAt, bargeInAt);
        } catch (err) {
            if (!(err instanceof WaitTimeoutError)) throw err;
        }
        deps.recorder.record({
            type: 'interruption',
            ts: deps.clock.now(),
            side: 'bot',
            callId: ctx.callId,
            runId: deps.runId,
            bargeInAt,
            agentSilentAt,
            timeToSilenceMs: agentSilentAt === null ? null : Math.round((agentSilentAt - bargeInAt) * 100) / 100,
        });
        valid++;

        // Let the agent answer the barge-in, then start the next trial from a quiet line.
        const t2 = await bargeInDone;
        await ear.waitForSpeechStart(t2 - SPEECH_START_TOLERANCE_MS, deps.bot.answerTimeoutMs, signal).catch((err: unknown) => {
            if (!(err instanceof WaitTimeoutError)) throw err;
        });
        await ear.waitForSilence(deps.bot.agentEndSilenceMs, deps.bot.maxAgentTurnMs, signal);
        await sleep(500 + ctx.random() * 500, signal);
    }
}

function recordScenarioError(ctx: ScenarioContext, code: string, message: string): void {
    ctx.deps.recorder.record({
        type: 'call_error',
        ts: ctx.deps.clock.now(),
        side: 'bot',
        callId: ctx.callId,
        runId: ctx.deps.runId,
        stage: 'scenario',
        code,
        message,
        fatal: false,
    });
    ctx.log.info({ code }, message);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
