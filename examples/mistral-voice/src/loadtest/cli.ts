import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CallControlClient } from '@3cx/call-control-sdk';
import { intOption, oneOf } from '../cli-args.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { PocError, errorMessage } from '../errors.ts';
import { createLogger } from '../log.ts';
import { systemClock } from '../metrics/clock.ts';
import type { Scenario } from '../metrics/events.ts';
import { hostInfo } from '../metrics/host-info.ts';
import { ProcessSampler } from '../metrics/process-sampler.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { runBotCall } from './bot-call.ts';
import type { BotPrompts } from './bot-call.ts';
import { OutboundCallTracker } from './outbound-calls.ts';
import { readWav } from './wav.ts';

const USAGE = `Usage:
  yarn loadtest --scenario concurrency --calls 10 [--duration 180] [--stagger 1000]
  yarn loadtest --scenario interruption [--trials 20] [--calls 1]`;

/**
 * Synthetic caller. Runs in its own process (and ideally on its own host) so
 * that its CPU does not pollute the agent's measurements.
 */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            scenario: { type: 'string' },
            calls: { type: 'string' },
            duration: { type: 'string' },
            stagger: { type: 'string' },
            trials: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const scenario = oneOf<Scenario>(values.scenario, 'scenario', ['concurrency', 'interruption'], 'concurrency');
    const calls = intOption(values.calls, 'calls', scenario === 'concurrency' ? 5 : 1);
    const durationSec = intOption(values.duration, 'duration', 180);
    const staggerMs = intOption(values.stagger, 'stagger', 1000);
    const totalTrials = intOption(values.trials, 'trials', 20);

    const config = loadConfig();
    const bot = config.bot;
    if (bot === undefined) throw new PocError('config_invalid', 'the "bot" section is required for load tests');
    const appSecret = requireSecret('TCX_BOT_APP_SECRET');
    const promptsDir = resolve(process.cwd(), bot.promptsDir);
    const prompts: BotPrompts = {
        turns: bot.turnPrompts.map((p) => readWav(join(promptsDir, p))),
        longAnswer: readWav(join(promptsDir, bot.longAnswerPrompt)),
        bargeIn: readWav(join(promptsDir, bot.bargeInPrompt)),
    };

    const log = createLogger({ name: 'mistral-voice-bot' });
    const recorder = new JsonlRecorder(config.metrics.dir, 'bot');
    recorder.record(hostInfo('bot', systemClock));
    const client = new CallControlClient({ pbxBase: config.pbxBase, appId: bot.appId, appSecret });
    const tracker = new OutboundCallTracker(client);
    const runId = randomUUID().slice(0, 8);
    const controller = new AbortController();
    let active = 0;
    const sampler = new ProcessSampler({
        process: 'bot',
        intervalMs: config.metrics.sampleIntervalMs,
        activeCalls: () => active,
        clock: systemClock,
        recorder,
    });
    process.on('SIGINT', () => controller.abort());
    process.on('SIGTERM', () => controller.abort());

    await client.connect();
    tracker.start();
    sampler.start();
    const destination = bot.agentDestination ?? config.agent.appId;
    log.info({ runId, scenario, calls, destination, metrics: recorder.path }, 'load test starting');
    recorder.record({ type: 'run_marker', ts: systemClock.now(), runId, phase: 'start', scenario, calls });

    const trialsPerCall = Math.ceil(totalTrials / calls);
    const runs: Promise<void>[] = [];
    for (let i = 0; i < calls && !controller.signal.aborted; i++) {
        active++;
        runs.push(
            runBotCall({
                tracker,
                destination,
                bot,
                vad: config.vad,
                agentSilenceGapMs: config.bridge.agentSilenceGapMs,
                interruptionWindowMs: config.bridge.interruptionWindowMs,
                prompts,
                recorder,
                clock: systemClock,
                log,
                runId,
                callIndex: i,
                scenario,
                durationMs: durationSec * 1000,
                trials: trialsPerCall,
                signal: controller.signal,
            }).finally(() => {
                active--;
            }),
        );
        if (i < calls - 1) await new Promise((r) => setTimeout(r, staggerMs));
    }
    await Promise.allSettled(runs);

    recorder.record({ type: 'run_marker', ts: systemClock.now(), runId, phase: 'end', scenario, calls });
    sampler.stop();
    tracker.stop();
    client.disconnect();
    await recorder.close();
    log.info({ runId }, 'load test finished');
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
