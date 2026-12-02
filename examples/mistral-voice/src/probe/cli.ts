import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { errorMessage } from '../errors.ts';
import { createLogger } from '../log.ts';
import { systemClock } from '../metrics/clock.ts';
import { hostInfo } from '../metrics/host-info.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { createMistralClient, settingsFromConfig } from '../bridge/mistral-session.ts';
import { runProbe } from './availability.ts';

const USAGE = 'Usage: yarn probe [--interval 300] [--duration 86400] [--count N]';

/** Periodic availability probe of Mistral voice sessions on the configured server. */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            interval: { type: 'string' },
            duration: { type: 'string' },
            count: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const intervalSec = intOption(values.interval, 'interval', 300);
    const durationSec = intOption(values.duration, 'duration', 86_400);
    const count = intOption(values.count, 'count', Number.MAX_SAFE_INTEGER);

    const config = loadConfig();
    const mistral = createMistralClient(requireSecret('MISTRAL_API_KEY'), config.mistral.server);
    const settings = {
        ...settingsFromConfig(config.mistral),
        instructions: config.probe.instructions,
        welcomeMessage: config.probe.welcomeMessage,
    };
    const log = createLogger({ name: 'mistral-voice-probe' });
    const recorder = new JsonlRecorder(config.metrics.dir, 'probe');
    recorder.record(hostInfo('probe', systemClock));

    let stop = false;
    let wake: (() => void) | null = null;
    const onSignal = (): void => {
        stop = true;
        wake?.();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const endAt = systemClock.now() + durationSec * 1000;
    log.info({ server: config.mistral.server, intervalSec, durationSec, metrics: recorder.path }, 'availability probe starting');
    for (let i = 0; i < count && !stop && systemClock.now() < endAt; i++) {
        const started = systemClock.now();
        const result = await runProbe({
            mistral,
            server: config.mistral.server,
            settings,
            agentReadyTimeoutMs: config.probe.agentReadyTimeoutMs,
            outputSilenceDbfs: config.bridge.outputSilenceDbfs,
            clock: systemClock,
        });
        recorder.record(result);
        log.info({ ok: result.ok, stage: result.errorStage, code: result.errorCode, host: result.serverHost, readyMs: result.agentReadyMs }, 'probe');
        const wait = Math.max(0, started + intervalSec * 1000 - systemClock.now());
        if (i + 1 < count && !stop) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, wait);
                wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            wake = null;
        }
    }
    await recorder.close();
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
