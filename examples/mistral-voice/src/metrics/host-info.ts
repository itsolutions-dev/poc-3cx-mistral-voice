import { cpus, platform, release, totalmem } from 'node:os';
import type { Clock } from './clock.ts';
import type { HostInfoEvent, ProcessSampleEvent } from './events.ts';

/** Describes the host, so that CPU percentages can be compared across machines. */
export function hostInfo(process_: ProcessSampleEvent['process'], clock: Clock): HostInfoEvent {
    const list = cpus();
    return {
        type: 'host_info',
        ts: clock.now(),
        process: process_,
        node: process.version,
        platform: `${platform()} ${release()}`,
        cpus: list.length,
        cpuModel: list[0]?.model.trim() ?? 'unknown',
        totalMemMb: Math.round(totalmem() / (1024 * 1024)),
    };
}
