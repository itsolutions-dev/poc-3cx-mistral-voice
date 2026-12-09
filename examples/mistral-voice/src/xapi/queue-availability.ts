/**
 * Candidate rule for "the queue has connected agents", evaluated on XAPI data.
 *
 * An agent is eligible when its user is logged in to queues (status equal to
 * the enum member found in $metadata, e.g. LoggedIn) AND has a registered
 * device. A queue is:
 * - available   if at least one agent is eligible;
 * - unavailable if every agent is known to be ineligible (or there are no agents);
 * - unknown     otherwise (missing fields or users): the transfer tool must treat it as unavailable.
 */

export type Verdict = 'available' | 'unavailable' | 'unknown';

export interface QueueRecord {
    id: string | null;
    number: string;
    name: string;
    agentNumbers: string[];
    /** Per-agent values of agent-level status-like fields, if the schema has any. */
    agentStatus: Record<string, Record<string, unknown>>;
}

export interface UserStatus {
    number: string;
    status: string | null;
    registered: boolean | null;
}

export interface QueueVerdict {
    number: string;
    name: string;
    agents: number;
    loggedIn: number;
    registered: number;
    eligible: number;
    unknownAgents: number;
    verdict: Verdict;
    reason: string;
}

type AgentState = 'eligible' | 'ineligible' | 'unknown';

function agentState(user: UserStatus | undefined, loggedInValue: string | null): AgentState {
    if (user === undefined) return 'unknown';
    const statusKnown = user.status !== null && loggedInValue !== null;
    const loggedIn = statusKnown && user.status?.toLowerCase() === loggedInValue?.toLowerCase();
    if (statusKnown && !loggedIn) return 'ineligible';
    if (user.registered === false) return 'ineligible';
    if (loggedIn && user.registered === true) return 'eligible';
    return 'unknown';
}

export function evaluateQueue(queue: QueueRecord, users: ReadonlyMap<string, UserStatus>, loggedInValue: string | null): QueueVerdict {
    const base = { number: queue.number, name: queue.name, agents: queue.agentNumbers.length };
    if (queue.agentNumbers.length === 0) {
        return { ...base, loggedIn: 0, registered: 0, eligible: 0, unknownAgents: 0, verdict: 'unavailable', reason: 'no agents assigned' };
    }
    let loggedIn = 0;
    let registered = 0;
    let eligible = 0;
    let unknownAgents = 0;
    for (const n of queue.agentNumbers) {
        const user = users.get(n);
        if (user !== undefined && loggedInValue !== null && user.status?.toLowerCase() === loggedInValue.toLowerCase()) loggedIn++;
        if (user?.registered === true) registered++;
        const state = agentState(user, loggedInValue);
        if (state === 'eligible') eligible++;
        else if (state === 'unknown') unknownAgents++;
    }
    const counts = { loggedIn, registered, eligible, unknownAgents };
    if (eligible > 0) return { ...base, ...counts, verdict: 'available', reason: `${eligible} agent(s) logged in with a registered device` };
    if (unknownAgents === 0) return { ...base, ...counts, verdict: 'unavailable', reason: 'no agent logged in with a registered device' };
    return { ...base, ...counts, verdict: 'unknown', reason: `${unknownAgents} agent(s) with missing status or registration data` };
}

function str(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return null;
}

/** OData collection payload `{ value: [...] }` -> array of records. */
export function odataValues(body: unknown): Record<string, unknown>[] {
    if (typeof body !== 'object' || body === null) return [];
    const value = (body as Record<string, unknown>)['value'];
    if (!Array.isArray(value)) return [];
    return value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null);
}

export function toQueueRecord(raw: Record<string, unknown>, agentsNav: string | null, agentStatusFields: readonly string[]): QueueRecord {
    const agents = agentsNav === null ? [] : raw[agentsNav];
    const agentRecords = Array.isArray(agents) ? agents.filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null) : [];
    const agentNumbers: string[] = [];
    const agentStatus: Record<string, Record<string, unknown>> = {};
    for (const a of agentRecords) {
        const n = str(a['Number']);
        if (n === null) continue;
        agentNumbers.push(n);
        if (agentStatusFields.length > 0) {
            agentStatus[n] = Object.fromEntries(agentStatusFields.map((f) => [f, a[f] ?? null]));
        }
    }
    return {
        id: str(raw['Id']),
        number: str(raw['Number']) ?? '?',
        name: str(raw['Name']) ?? '',
        agentNumbers,
        agentStatus,
    };
}

export function toUserStatus(raw: Record<string, unknown>, statusField: string | null, registeredField: string | null): UserStatus | null {
    const number = str(raw['Number']);
    if (number === null) return null;
    const status = statusField === null ? null : str(raw[statusField]);
    const reg = registeredField === null ? null : raw[registeredField];
    return { number, status, registered: typeof reg === 'boolean' ? reg : null };
}
