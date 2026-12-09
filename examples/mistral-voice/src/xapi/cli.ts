import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { intOption } from '../cli-args.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { errorMessage } from '../errors.ts';
import { systemClock } from '../metrics/clock.ts';
import { runXapiCheck } from './check.ts';
import { renderXapiReport } from './markdown.ts';
import { XapiClient } from './xapi-client.ts';

const USAGE = `Usage: yarn xapi-check [--client-id <id>] [--queue <number>] [--repeat 10] [--timeout 5000] [--out ./results]

Read-only: only POST /connect/token and GET requests are sent to the PBX.
Credentials: by default the agent's Call Control app (agent.appId + TCX_AGENT_APP_SECRET);
with --client-id, a dedicated XAPI client whose secret is read from TCX_XAPI_APP_SECRET.`;

async function main(): Promise<number> {
    const { values } = parseArgs({
        options: {
            'client-id': { type: 'string' },
            queue: { type: 'string' },
            repeat: { type: 'string' },
            timeout: { type: 'string' },
            out: { type: 'string' },
            help: { type: 'boolean' },
        },
    });
    if (values.help) {
        console.log(USAGE);
        return 0;
    }
    const config = loadConfig();
    const repeat = values.repeat === '0' ? 0 : intOption(values.repeat, 'repeat', 10);
    const timeoutMs = intOption(values.timeout, 'timeout', 5000);
    const dedicated = values['client-id'];
    const clientId = dedicated ?? config.agent.appId;
    const clientSecret = requireSecret(dedicated === undefined ? 'TCX_AGENT_APP_SECRET' : 'TCX_XAPI_APP_SECRET');
    const credentials = dedicated === undefined ? 'agent Call Control app (TCX_AGENT_APP_SECRET)' : 'dedicated client (TCX_XAPI_APP_SECRET)';

    const client = new XapiClient({ pbxBase: config.pbxBase, clientId, clientSecret, timeoutMs, clock: systemClock });
    const report = await runXapiCheck({ client, clock: systemClock, credentials, repeat, ...(values.queue === undefined ? {} : { queue: values.queue }) });

    const dir = resolve(values.out ?? config.metrics.dir);
    mkdirSync(dir, { recursive: true });
    const stamp = report.ts.replace(/[:.]/g, '-');
    const mdPath = join(dir, `xapi-check-${stamp}.md`);
    const jsonPath = join(dir, `xapi-check-${stamp}.json`);
    const markdown = renderXapiReport(report);
    writeFileSync(mdPath, `${markdown}\n`, 'utf-8');
    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');

    console.log(markdown);
    console.log(`\nReport: ${mdPath}\nJSON:   ${jsonPath}`);
    return report.checks.some((c) => c.status === 'fail') ? 1 : 0;
}

main().then(
    (code) => {
        process.exitCode = code;
    },
    (err: unknown) => {
        console.error(errorMessage(err));
        process.exitCode = 2;
    },
);
