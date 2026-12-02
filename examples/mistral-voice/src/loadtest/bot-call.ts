import type { Participant } from '@3cx/call-control-sdk';
import { PcmFramer } from '../audio/framer.ts';
import { FRAME_MS, TCX_FRAME_SAMPLES, int16ToBuffer } from '../audio/pcm.ts';
import type { BotConfig, PocConfig } from '../config.ts';
import { errorCode, errorMessage } from '../errors.ts';
import type { Logger } from '../log.ts';
import type { Clock } from '../metrics/clock.ts';
import type { Scenario } from '../metrics/events.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import { BotEar, WaitTimeoutError } from './bot-ear.ts';
import type { OutboundCallTracker } from './outbound-calls.ts';

export interface BotPrompts {
    turns: Int16Array[];
    longAnswer: Int16Array;
    bargeIn: Int16Array;
}

export interface BotCallDeps {
    tracker: OutboundCallTracker;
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

    let participant: Participant | null = null;
    let reason = 'completed';
    const localAbort = new AbortController();
    const signal = AbortSignal.any([deps.signal, localAbort.signal]);
    try {
        participant = await deps.tracker.place(deps.destination, deps.bot.callSetupTimeoutMs, signal);
        const ear = new BotEar({ ...deps.vad, frameMs: FRAME_MS });
        const input = await participant.getAudioStream();
        const listening = listen(input, ear, clock).catch((err: unknown) => {
            if (!signal.aborted) log.warn({ err: errorMessage(err) }, 'bot audio input ended');
        });
        const handle = participant;
        const ctx: ScenarioContext = {
            deps,
            ear,
            callId,
            log,
            signal,
            play: (samples) => play(handle, samples, clock),
            random: deps.random ?? Math.random,
        };
        await waitForWelcome(ctx);
        if (deps.scenario === 'concurrency') await runConversation(ctx);
        else await runInterruptions(ctx);
        // The input stream ends when the participant is dropped below; do not await it here.
        void listening;
    } catch (err) {
        reason = signal.aborted ? 'aborted' : 'error';
        recorder.record({
            type: 'call_error',
            ts: clock.now(),
            side: 'bot',
            callId,
            runId,
            stage: participant === null ? 'setup' : 'scenario',
            code: errorCode(err, participant === null ? 'call_setup_failed' : 'scenario_failed'),
            message: errorMessage(err),
            fatal: true,
        });
        log.warn({ err: errorMessage(err) }, 'bot call failed');
    } finally {
        localAbort.abort();
        if (participant !== null) {
            deps.tracker.release(participant.id);
            if (!participant.destroyed) {
                await participant.drop().catch((err: unknown) => log.warn({ err: errorMessage(err) }, 'drop failed'));
            }
        }
        recorder.record({ type: 'call_ended', ts: clock.now(), side: 'bot', callId, runId, reason, durationMs: Math.round(clock.now() - startedAt) });
    }
}

interface ScenarioContext {
    deps: BotCallDeps;
    ear: BotEar;
    callId: string;
    log: Logger;
    signal: AbortSignal;
    /** Plays a prompt and resolves when its last frame has been handed to the PBX. */
    play: (samples: Int16Array) => Promise<number>;
    random: () => number;
}

async function listen(input: AsyncIterable<Uint8Array | string>, ear: BotEar, clock: Clock): Promise<void> {
    const framer = new PcmFramer(TCX_FRAME_SAMPLES);
    for await (const chunk of input) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
        for (const frame of framer.push(bytes)) ear.onFrame(frame, clock.now());
    }
}

function play(participant: Participant, samples: Int16Array, clock: Clock): Promise<number> {
    const writer = participant.getAudioWriter();
    writer.write(int16ToBuffer(samples));
    return new Promise((resolve) => writer.onceDrained(() => resolve(clock.now())));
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
        const prompt = deps.prompts.turns[turn % deps.prompts.turns.length] as Int16Array;
        turn++;
        const t0 = await ctx.play(prompt);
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
