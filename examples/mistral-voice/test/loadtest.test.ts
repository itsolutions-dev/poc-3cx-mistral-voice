import { describe, expect, it } from 'vitest';
import type { BotConfig } from '../src/config.ts';
import { PocError } from '../src/errors.ts';
import { createLogger } from '../src/log.ts';
import { runBotCall } from '../src/loadtest/bot-call.ts';
import type { BotCallDeps, BotParticipant, PromptClip } from '../src/loadtest/bot-call.ts';
import { abortReason, armDeadline, settleCalls } from '../src/loadtest/run-deadline.ts';
import { RxTimingMeter } from '../src/loadtest/rx-timing.ts';
import { systemClock } from '../src/metrics/clock.ts';
import { MemoryRecorder } from '../src/metrics/recorder.ts';

const FRAME_BYTES = 320;

function frame(level: number): Buffer {
    const buf = Buffer.alloc(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES / 2; i++) buf.writeInt16LE(i % 2 === 0 ? level : -level, i * 2);
    return buf;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A 3CX stream that sends one frame every 20 ms: `speechMs` of loud audio (the
 * welcome), then silence, and fails with "Premature close" after `closeAfterMs`.
 */
async function* closingStream(closeAfterMs: number, speechMs: number): AsyncGenerator<Uint8Array> {
    const start = Date.now();
    for (let i = 0; ; i++) {
        if (Date.now() - start >= closeAfterMs) throw new Error('Premature close');
        yield frame(i * 20 < speechMs ? 8000 : 0);
        await sleep(20);
    }
}

interface FakeOptions {
    closeAfterMs: number;
    speechMs: number;
    /** false: onceDrained never fires (the SDK writer with its send stream gone). */
    drains: boolean;
}

function fakeParticipant(o: FakeOptions): BotParticipant & { drops: number; writes: number } {
    const p = {
        id: 7,
        destroyed: false,
        info: { callid: 4242 },
        drops: 0,
        writes: 0,
        getAudioStream: () => Promise.resolve(closingStream(o.closeAfterMs, o.speechMs)),
        getAudioWriter: () => ({
            write: () => {
                p.writes++;
            },
            onceDrained: (cb: () => void) => {
                if (o.drains) setTimeout(cb, 20);
            },
        }),
        drop: () => {
            p.drops++;
            return Promise.resolve();
        },
    };
    return p;
}

const bot: BotConfig = {
    appId: 'aibot',
    promptsDir: './prompts',
    turnPrompts: ['a.wav'],
    longAnswerPrompt: 'b.wav',
    bargeInPrompt: 'c.wav',
    answerTimeoutMs: 10_000,
    welcomeTimeoutMs: 10_000,
    agentEndSilenceMs: 200,
    maxAgentTurnMs: 10_000,
    bargeInDelayMinMs: 1500,
    bargeInDelayMaxMs: 3000,
    callSetupTimeoutMs: 5_000,
};

const clip = (name: string, ms: number): PromptClip => ({ name, samples: new Int16Array(ms * 8).fill(8000), trailingSilenceMs: 0 });

function deps(participant: BotParticipant, recorder: MemoryRecorder, signal: AbortSignal): BotCallDeps {
    return {
        tracker: { place: () => Promise.resolve(participant), release: () => undefined },
        destination: 'aiagent',
        bot,
        vad: { thresholdDbfs: -45, minSpeechMs: 100, hangoverMs: 300 },
        agentSilenceGapMs: 400,
        interruptionWindowMs: 3000,
        prompts: { turns: [clip('a.wav', 200)], longAnswer: new Int16Array(1600), bargeIn: new Int16Array(1600) },
        recorder,
        clock: systemClock,
        log: createLogger({ name: 'test', level: 'silent' }),
        runId: 'r1',
        callIndex: 0,
        scenario: 'concurrency',
        durationMs: 60_000,
        trials: 1,
        signal,
        random: () => 0,
    };
}

describe('bot call: 3CX stream closed during the call', () => {
    it('stops the scenario, drops the call and records stream_closed', async () => {
        const recorder = new MemoryRecorder();
        const participant = fakeParticipant({ closeAfterMs: 300, speechMs: 0, drains: true });
        const started = Date.now();
        await runBotCall(deps(participant, recorder, new AbortController().signal));
        // Without the fix the bot waits for the welcome (10 s) and then talks for 60 s.
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(participant.drops).toBe(1);
        const ended = recorder.ofType('call_ended');
        expect(ended).toHaveLength(1);
        expect(ended[0]?.reason).toBe('stream_closed');
        const errors = recorder.ofType('call_error');
        expect(errors.map((e) => [e.stage, e.code, e.fatal])).toEqual([['audio', 'stream_closed', true]]);
        expect(errors[0]?.message).toContain('Premature close');
        const timing = recorder.ofType('bot_rx_timing');
        expect(timing).toHaveLength(1);
        expect(timing[0]?.pbxCallId).toBe(4242);
        expect(timing[0]?.frames).toBeGreaterThan(5);
    });

    it('ends even when the prompt never drains (send stream gone too)', async () => {
        const recorder = new MemoryRecorder();
        // Welcome 300 ms, 200 ms of silence ends it, then the prompt is written and never drains.
        const participant = fakeParticipant({ closeAfterMs: 1_200, speechMs: 300, drains: false });
        const started = Date.now();
        await runBotCall(deps(participant, recorder, new AbortController().signal));
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(participant.writes).toBe(1);
        expect(recorder.ofType('call_ended')[0]?.reason).toBe('stream_closed');
    });

    it('a run abort is recorded with its reason, not as a closed stream', async () => {
        const recorder = new MemoryRecorder();
        const controller = new AbortController();
        const participant = fakeParticipant({ closeAfterMs: 60_000, speechMs: 0, drains: true });
        setTimeout(() => controller.abort(new PocError('run_timeout', 'deadline')), 200);
        await runBotCall(deps(participant, recorder, controller.signal));
        expect(recorder.ofType('call_ended')[0]?.reason).toBe('run_timeout');
        expect(recorder.ofType('call_error').map((e) => e.code)).toEqual(['run_timeout']);
        expect(participant.drops).toBe(1);
    });
});

describe('run deadline', () => {
    it('aborts the run with run_timeout', async () => {
        const controller = new AbortController();
        const deadline = armDeadline(30, controller);
        await sleep(60);
        expect(deadline.fired).toBe(true);
        expect(controller.signal.aborted).toBe(true);
        expect(abortReason(controller.signal)).toBe('run_timeout');
    });

    it('a plain abort (Ctrl-C) is reported as aborted', () => {
        const controller = new AbortController();
        controller.abort();
        expect(abortReason(controller.signal)).toBe('aborted');
    });

    it('waits for every call when nothing is aborted', async () => {
        const left = await settleCalls([sleep(30), Promise.reject(new Error('x'))], new AbortController().signal, 10);
        expect(left).toBe(0);
    });

    it('after an abort, stops waiting for a stuck call once the grace has passed', async () => {
        const controller = new AbortController();
        const stuck = new Promise<void>(() => undefined);
        setTimeout(() => controller.abort(), 20);
        const started = Date.now();
        const left = await settleCalls([stuck, sleep(10)], controller.signal, 50);
        expect(left).toBe(1);
        expect(Date.now() - started).toBeLessThan(500);
    });
});

describe('RxTimingMeter', () => {
    it('frames on schedule have no lag', () => {
        const rx = new RxTimingMeter();
        for (let i = 0; i < 100; i++) rx.onFrame(1000 + i * 20);
        const s = rx.summary();
        expect(s).toMatchObject({ frames: 100, lagMaxMs: 0, lagMinMs: 0, lagFinalMs: 0, gaps: 0, bursts: 0 });
    });

    it('a 500 ms hole followed by a burst shows as lag, a gap and a burst', () => {
        const rx = new RxTimingMeter();
        let t = 0;
        for (let i = 0; i < 50; i++) rx.onFrame((t = i * 20));
        // Nothing for 500 ms, then the 25 missing frames arrive together, then on schedule again (500 ms late).
        const holeEnd = t + 520;
        for (let i = 0; i < 25; i++) rx.onFrame(holeEnd);
        for (let i = 1; i <= 50; i++) rx.onFrame(holeEnd + i * 20);
        const s = rx.summary();
        expect(s?.frames).toBe(125);
        expect(s?.gaps).toBe(1);
        expect(s?.gapMaxMs).toBe(520);
        expect(s?.bursts).toBe(1);
        expect(s?.burstMaxFrames).toBe(25);
        expect(s?.burstLog[0]).toMatchObject({ at: holeEnd, gapMs: 520, frames: 25 });
        // The first frame after the hole is 500 ms late; the frames that followed in the burst caught up.
        expect(s?.lagMaxMs).toBe(500);
        expect(s?.lagFinalMs).toBe(20);
        expect(s?.lagMinMs).toBe(0);
    });

    it('a stream that slowly falls behind ends with its lag', () => {
        const rx = new RxTimingMeter();
        for (let i = 0; i < 200; i++) expect(rx.onFrame(i * 21)).toBeCloseTo(i, 5);
        expect(rx.currentLagMs).toBe(199);
        expect(rx.summary()?.lagP95Ms).toBe(189);
    });

    it('no frames, no summary', () => {
        expect(new RxTimingMeter().summary()).toBeNull();
        expect(new RxTimingMeter().currentLagMs).toBeNull();
    });
});
