import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../errors.ts';
import type { MetricEvent } from '../metrics/events.ts';
import { parseJsonl } from './aggregate.ts';
import { pathRowsCsv, renderPathSplit, runsWithBotTurns, splitPath } from './path-split.ts';

const USAGE = 'Usage: yarn analyze-path [--in ./results] [--run <runId>[,<runId>...]] [--csv <dir>]';

/**
 * Splits the bot-side latency into outbound path, agent and return path, for
 * the runs whose bot wrote bot_turn events. Agent and bot JSONL must be in the
 * same directory. Prints Markdown; --csv also writes one row per turn.
 */
function main(): void {
    const { values } = parseArgs({
        options: {
            in: { type: 'string' },
            run: { type: 'string' },
            csv: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const inDir = resolve(process.cwd(), values.in ?? './results');
    const files = readdirSync(inDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => join(inDir, f));
    const events: MetricEvent[] = [];
    for (const file of files) {
        events.push(...parseJsonl(readFileSync(file, 'utf-8'), (line) => console.warn(`${basename(file)}:${line}: malformed line skipped`)));
    }
    const runs = values.run === undefined ? runsWithBotTurns(events) : values.run.split(',').map((r) => r.trim()).filter((r) => r !== '');
    if (runs.length === 0) {
        console.log('No run with bot_turn events (bots before 2026-12-04 do not write them).');
        return;
    }
    for (const runId of runs) {
        const split = splitPath(events, runId);
        if (split === null) {
            console.warn(`run ${runId}: no run_marker`);
            continue;
        }
        console.log(renderPathSplit(split));
        if (values.csv !== undefined) {
            const dir = resolve(process.cwd(), values.csv);
            mkdirSync(dir, { recursive: true });
            const out = join(dir, `path-${runId}.csv`);
            writeFileSync(out, `${pathRowsCsv(split)}\n`, 'utf-8');
            console.log(`rows written to ${out}\n`);
        }
    }
}

try {
    main();
} catch (err) {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
}
