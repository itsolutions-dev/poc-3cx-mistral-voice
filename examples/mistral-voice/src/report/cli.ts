import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../errors.ts';
import type { MetricEvent } from '../metrics/events.ts';
import { aggregate, parseJsonl } from './aggregate.ts';
import { renderMarkdown } from './markdown.ts';

const USAGE = 'Usage: yarn report [--in ./results] [--out ../../docs/poc-results.md]';

function main(): void {
    const { values } = parseArgs({
        options: {
            in: { type: 'string' },
            out: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const inDir = resolve(process.cwd(), values.in ?? './results');
    const outPath = resolve(process.cwd(), values.out ?? '../../docs/poc-results.md');

    let files: string[] = [];
    try {
        files = readdirSync(inDir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => join(inDir, f));
    } catch {
        console.warn(`no results directory at ${inDir}: writing an empty report`);
    }
    const events: MetricEvent[] = [];
    for (const file of files) {
        events.push(...parseJsonl(readFileSync(file, 'utf-8'), (line) => console.warn(`${basename(file)}:${line}: malformed line skipped`)));
    }
    const markdown = renderMarkdown(aggregate(events), new Date(), files.map((f) => basename(f)));
    writeFileSync(outPath, markdown, 'utf-8');
    console.log(`report written to ${outPath} (${events.length} events from ${files.length} files)`);
}

try {
    main();
} catch (err) {
    console.error('Fatal error:', errorMessage(err));
    process.exit(1);
}
