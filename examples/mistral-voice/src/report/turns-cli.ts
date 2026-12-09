import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../errors.ts';
import type { MetricEvent, RunMarkerEvent } from '../metrics/events.ts';
import { parseJsonl, runWindows } from './aggregate.ts';
import { renderLanguageTurns, renderTurnSplit, selectCalls, splitTurns } from './turn-split.ts';

const USAGE = 'Usage: yarn analyze-turns [--in ./results] [--call <prefix>[,<prefix>...]] [--run <runId>[,...]] [--each] [--turns] [--languages]';

/**
 * Splits the agent-side latency of cascade turns into pipeline stages (VAD -> eager end ->
 * turn end -> first model word -> first audio -> first frame to 3CX). Calls are chosen by
 * callId prefix (`agent-1163`) or by load-test run (the bot's run markers, same directory).
 * --each also prints one table per call; --turns one row per turn; --languages one row per turn
 * with language and voice changes (phase 0c). Prints Markdown.
 */
function main(): void {
    const { values } = parseArgs({
        options: {
            in: { type: 'string' },
            call: { type: 'string' },
            run: { type: 'string' },
            each: { type: 'boolean' },
            turns: { type: 'boolean' },
            languages: { type: 'boolean' },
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
    const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
    const prefixes = list(values.call);
    const groups: { title: string; ids: string[] }[] = [];
    const runs = list(values.run);
    if (runs.length > 0) {
        const windows = runWindows(events.filter((e): e is RunMarkerEvent => e.type === 'run_marker'));
        for (const runId of runs) {
            const w = windows.find((x) => x.runId === runId);
            if (w === undefined) {
                console.warn(`run ${runId}: no run_marker`);
                continue;
            }
            groups.push({ title: `Run \`${runId}\` (${w.calls} chiamate)`, ids: selectCalls(events, prefixes, { start: w.start, end: w.end }) });
        }
    } else {
        groups.push({ title: prefixes.length === 0 ? 'Tutte le chiamate' : `Chiamate ${prefixes.map((p) => `\`${p}\``).join(', ')}`, ids: selectCalls(events, prefixes) });
    }
    for (const g of groups) {
        if (g.ids.length === 0) {
            console.log(`## ${g.title}\n\nNessun cascade_turn.\n`);
            continue;
        }
        const split = splitTurns(events, g.ids);
        console.log(renderTurnSplit(split, g.title, values.turns === true));
        if (values.languages === true) console.log(renderLanguageTurns(split, g.title));
        if (values.each && g.ids.length > 1) {
            for (const id of g.ids) console.log(renderTurnSplit(splitTurns(events, [id]), `\`${id}\``, false));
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
