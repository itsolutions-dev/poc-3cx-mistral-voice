import type { LatencyStats, XapiCheckReport } from './check.ts';

/** Shareable report: extension numbers and queue names only, no user names, no secrets. */

const ICON: Record<string, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? '—' : typeof value === 'string' ? value : JSON.stringify(value);
    return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
};

const ms = (s: LatencyStats): string => `${cell(s.p50)} | ${cell(s.p95)} | ${cell(s.max)}`;

export function renderXapiReport(r: XapiCheckReport): string {
    const out: string[] = [];
    out.push(`# XAPI check — ${r.ts}`, '');
    out.push(`Credentials: ${r.credentials}. Version: ${r.version ?? 'unknown'}.`, '');

    out.push('## Checks', '', '| Step | Result | ms | Detail |', '| ---- | ------ | -- | ------ |');
    for (const c of r.checks) out.push(`| ${c.name} | ${ICON[c.status] ?? c.status} | ${cell(c.ms)} | ${cell(c.detail)} |`);
    out.push('');

    if (r.token !== null) {
        out.push('## Token', '', `- granted scope: ${cell(r.token.grantedScope)}`, `- expires in: ${cell(r.token.expiresInSec)} s`);
        out.push(`- claims: \`${JSON.stringify(r.token.claims)}\``, '');
    }

    const d = r.discovery;
    if (d !== null) {
        out.push('## Schema discovered from $metadata', '');
        out.push(`- queues: \`${cell(d.queueSet)}\` (${cell(d.queueType)}), agents navigation \`${cell(d.agentsNav)}\` (${cell(d.agentType)})`);
        out.push(`- users: \`${cell(d.userSet)}\` (${cell(d.userType)})`);
        out.push(`- queue status field: \`${cell(d.statusField)}\`, enum ${d.statusEnum === null ? '—' : `\`${d.statusEnum.name}\` = ${d.statusEnum.members.join(', ')}`}`);
        out.push(`- logged-in value: \`${cell(d.loggedInValue)}\`, registered-device field: \`${cell(d.registeredField)}\``);
        out.push(`- per-queue agent status fields: ${d.agentStatusFields.length === 0 ? 'none' : d.agentStatusFields.join(', ')}`);
        out.push(`- queue no-answer/fallback fields: ${d.queueFallbackFields.length === 0 ? 'none' : d.queueFallbackFields.join(', ')}`, '');
        for (const [title, props] of [
            ['Queue properties', d.queueProperties],
            ['Queue agent properties', d.agentProperties],
            ['User properties', d.userProperties],
        ] as const) {
            out.push('<details>', `<summary>${title} (${props.length})</summary>`, '', ...props.map((p) => `- ${p}`), '', '</details>', '');
        }
    }

    if (r.queues.length > 0) {
        out.push('## Queues', '', '| Queue | Name | Agents | Logged in | Registered | Eligible | Unknown | Verdict | Reason |');
        out.push('| ----- | ---- | ------ | --------- | ---------- | -------- | ------- | ------- | ------ |');
        for (const q of r.queues) {
            out.push(`| ${cell(q.number)} | ${cell(q.name)} | ${q.agents} | ${q.loggedIn} | ${q.registered} | ${q.eligible} | ${q.unknownAgents} | **${q.verdict}** | ${cell(q.reason)} |`);
        }
        out.push('');
        const withAgentStatus = r.queues.filter((q) => Object.keys(q.agentStatus).length > 0);
        if (withAgentStatus.length > 0) {
            out.push('### Per-queue agent status fields', '');
            for (const q of withAgentStatus) out.push(`- ${cell(q.number)}: \`${JSON.stringify(q.agentStatus)}\``);
            out.push('');
        }
        const withFallback = r.queues.filter((q) => Object.keys(q.fallback).length > 0);
        if (withFallback.length > 0) {
            out.push('### No-answer / fallback settings (phone numbers masked)', '');
            for (const q of withFallback) out.push(`- ${cell(q.number)}: \`${JSON.stringify(q.fallback)}\``);
            out.push('');
        }
    }

    if (r.latency !== null) {
        out.push(`## Latency (${r.latency.iterations} iterations, ms)`, '', '| Query | p50 | p95 | max |', '| ----- | --- | --- | --- |');
        out.push(`| queues | ${ms(r.latency.queues)} |`, `| users | ${ms(r.latency.users)} |`, `| queues + users | ${ms(r.latency.total)} |`, '');
    }
    return out.join('\n');
}
