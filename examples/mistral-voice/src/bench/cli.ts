import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { errorMessage } from '../errors.ts';
import { systemClock } from '../metrics/clock.ts';
import { hostInfo } from '../metrics/host-info.ts';
import { JsonlRecorder } from '../metrics/recorder.ts';
import { runPipelineBench } from './pipeline-bench.ts';

const USAGE = 'Usage: yarn bench [--calls 5,10,20] [--duration 30] [--out ./results]';

/** Offline benchmark: needs no PBX and no Mistral key. */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            calls: { type: 'string' },
            duration: { type: 'string' },
            out: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const levels = (values.calls ?? '5,10,20').split(',').map((v) => intOption(v.trim(), 'calls', 1));
    const durationSec = intOption(values.duration, 'duration', 30);
    const recorder = new JsonlRecorder(values.out ?? './results', 'bench');
    recorder.record(hostInfo('bench', systemClock));
    for (const calls of levels) {
        const result = await runPipelineBench(calls, durationSec, systemClock);
        recorder.record(result);
        console.log(JSON.stringify(result));
        await new Promise((r) => setTimeout(r, 2000));
    }
    await recorder.close();
    console.log(`results: ${recorder.path}`);
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
