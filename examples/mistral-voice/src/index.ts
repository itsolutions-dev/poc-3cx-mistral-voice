import { CallControlClient } from '@3cx/call-control-sdk';
import { AgentServer } from './bridge/agent-server.ts';
import { createMistralClient, settingsFromConfig } from './bridge/mistral-session.ts';
import { loadConfig, requireSecret } from './config.ts';
import { errorMessage } from './errors.ts';
import { createLogger } from './log.ts';
import { systemClock } from './metrics/clock.ts';
import { hostInfo } from './metrics/host-info.ts';
import { ProcessSampler } from './metrics/process-sampler.ts';
import { JsonlRecorder } from './metrics/recorder.ts';

/** Composition root of the agent bridge (the only module with side effects). */
async function main(): Promise<void> {
    const log = createLogger({ name: 'mistral-voice-agent' });
    const config = loadConfig();
    const mistralApiKey = requireSecret('MISTRAL_API_KEY');
    const appSecret = requireSecret('TCX_AGENT_APP_SECRET');

    const recorder = new JsonlRecorder(config.metrics.dir, 'agent');
    recorder.record(hostInfo('agent', systemClock));
    const client = new CallControlClient({ pbxBase: config.pbxBase, appId: config.agent.appId, appSecret });
    const mistral = createMistralClient(mistralApiKey, config.mistral.server);

    const server = new AgentServer({
        client,
        mistral,
        settings: settingsFromConfig(config.mistral),
        config,
        recorder,
        clock: systemClock,
        log,
    });
    const sampler = new ProcessSampler({
        process: 'agent',
        intervalMs: config.metrics.sampleIntervalMs,
        activeCalls: () => server.activeCalls,
        clock: systemClock,
        recorder,
    });

    client.on('error', (err) => log.error({ err: errorMessage(err) }, '3CX client error'));
    client.on('disconnected', () => log.warn('3CX WebSocket disconnected (SDK reconnects automatically)'));

    await client.connect();
    server.start();
    sampler.start();
    log.info({ pbx: config.pbxBase, appId: config.agent.appId, server: config.mistral.server, metrics: recorder.path }, 'agent ready');

    let stopping = false;
    const shutdown = async (signal: string): Promise<void> => {
        if (stopping) return;
        stopping = true;
        log.info({ signal }, 'shutting down');
        await server.stop();
        sampler.stop();
        client.disconnect();
        await recorder.close();
        process.exit(0);
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    process.exit(1);
});
