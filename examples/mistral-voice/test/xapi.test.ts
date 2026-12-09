import { describe, expect, it } from 'vitest';
import { explainFailure, maskPhones, runXapiCheck } from '../src/xapi/check.ts';
import { renderXapiReport } from '../src/xapi/markdown.ts';
import { discover, parseCsdl } from '../src/xapi/metadata.ts';
import { evaluateQueue, toQueueRecord, type UserStatus } from '../src/xapi/queue-availability.ts';
import { XapiClient, XapiHttpError, odataQuery, odataString, safeJwtClaims } from '../src/xapi/xapi-client.ts';

// Synthetic CSDL shaped like an OData v4 configuration API (names are assumptions, not 3CX's real schema).
const CSDL = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Pbx" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EnumType Name="QueueStatusType">
        <Member Name="LoggedOut" Value="0"/>
        <Member Name="LoggedIn" Value="1"/>
      </EnumType>
      <EntityType Name="Peer">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Number" Type="Edm.String"/>
        <Property Name="Name" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Queue" BaseType="Pbx.Peer">
        <Property Name="ForwardNoAnswer" Type="Pbx.Destination"/>
        <Property Name="MasterTimeout" Type="Edm.Int32"/>
        <NavigationProperty Name="Agents" Type="Collection(Pbx.QueueAgent)"/>
        <NavigationProperty Name="Managers" Type="Collection(Pbx.QueueManager)"/>
      </EntityType>
      <EntityType Name="QueueAgent">
        <Key><PropertyRef Name="Id"/></Key>
        <Property Name="Id" Type="Edm.Int32"/>
        <Property Name="Number" Type="Edm.String"/>
        <Property Name="SkillGroup" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="User" BaseType="Pbx.Peer">
        <Property Name="QueueStatus" Type="Pbx.QueueStatusType"/>
        <Property Name="IsRegistered" Type="Edm.Boolean"/>
        <Property Name="EmailAddress" Type="Edm.String"/>
      </EntityType>
      <EntityContainer Name="Container">
        <EntitySet Name="Queues" EntityType="Pbx.Queue"/>
        <EntitySet Name="Users" EntityType="Pbx.User"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

function jwt(payload: Record<string, unknown>): string {
    const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
}

describe('xapi helpers', () => {
    it('keeps only non-secret JWT claims', () => {
        const claims = safeJwtClaims(jwt({ scope: 'mcp xapi', email: 'x@y', sub: '42', role: 'admin' }));
        expect(claims).toEqual({ scope: 'mcp xapi', role: 'admin' });
        expect(safeJwtClaims('not-a-jwt')).toEqual({});
    });

    it('builds OData queries and literals', () => {
        expect(odataQuery({ $select: 'Number,Name', $filter: undefined })).toBe('?$select=Number%2CName');
        expect(odataQuery({})).toBe('');
        expect(odataString("O'Brien")).toBe("'O''Brien'");
    });

    it('masks phone numbers in nested values', () => {
        expect(maskPhones({ To: 'External', External: '+39 02 1234567', Number: '800', Nested: ['3331234567'] })).toEqual({
            To: 'External',
            External: '***567',
            Number: '800',
            Nested: ['***567'],
        });
    });

    it('explains authorization failures', () => {
        expect(explainFailure(new XapiHttpError('/xapi/v1/Queues', 403, ''))).toContain('Configuration API Access');
    });
});

describe('CSDL discovery', () => {
    it('finds queues, agents, user status and registration fields', () => {
        const d = discover(parseCsdl(CSDL));
        expect(d.queueSet).toBe('Queues');
        expect(d.agentsNav).toBe('Agents');
        expect(d.agentType).toBe('Pbx.QueueAgent');
        expect(d.queueProperties.map((p) => p.name)).toContain('Number'); // inherited from Peer
        expect(d.userSet).toBe('Users');
        expect(d.statusField).toBe('QueueStatus');
        expect(d.statusEnum?.members).toEqual(['LoggedOut', 'LoggedIn']);
        expect(d.loggedInValue).toBe('LoggedIn');
        expect(d.registeredField).toBe('IsRegistered');
        expect(d.agentStatusFields).toEqual([]);
        expect(d.queueFallbackFields).toEqual(['ForwardNoAnswer', 'MasterTimeout']);
    });
});

describe('queue availability rule', () => {
    const users = new Map<string, UserStatus>([
        ['101', { number: '101', status: 'LoggedIn', registered: true }],
        ['102', { number: '102', status: 'LoggedIn', registered: false }],
        ['103', { number: '103', status: 'LoggedOut', registered: true }],
        ['104', { number: '104', status: null, registered: true }],
    ]);
    const queue = (agents: string[]) => toQueueRecord({ Number: '800', Name: 'Sales', Agents: agents.map((n) => ({ Number: n })) }, 'Agents', []);

    it('is available with one logged-in agent on a registered device', () => {
        expect(evaluateQueue(queue(['101', '103']), users, 'LoggedIn').verdict).toBe('available');
    });

    it('is unavailable when every agent is known to be ineligible', () => {
        const v = evaluateQueue(queue(['102', '103']), users, 'LoggedIn');
        expect(v.verdict).toBe('unavailable');
        expect(v).toMatchObject({ loggedIn: 1, registered: 1, eligible: 0 });
        expect(evaluateQueue(queue([]), users, 'LoggedIn').verdict).toBe('unavailable');
    });

    it('is unknown when data is missing (fail-closed for the caller)', () => {
        expect(evaluateQueue(queue(['104']), users, 'LoggedIn').verdict).toBe('unknown');
        expect(evaluateQueue(queue(['999']), users, 'LoggedIn').verdict).toBe('unknown');
        expect(evaluateQueue(queue(['101']), users, null).verdict).toBe('unknown');
    });
});

describe('runXapiCheck', () => {
    const clock = { now: (() => { let t = 0; return () => (t += 5); })() };
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    function fakePbx(opts: { rejectFilter?: boolean; tokenStatus?: number } = {}): { fetchImpl: typeof fetch; requests: string[] } {
        const requests: string[] = [];
        const fetchImpl: typeof fetch = (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
            const path = decodeURIComponent(url.pathname + url.search);
            requests.push(`${init?.method ?? 'GET'} ${path}`);
            if (url.pathname === '/connect/token') {
                if (opts.tokenStatus !== undefined) return Promise.resolve(json({ error: 'invalid_client' }, opts.tokenStatus));
                return Promise.resolve(json({ access_token: jwt({ scope: 'mcp xapi' }), expires_in: 3600 }));
            }
            if (url.pathname === '/xapi/v1/$metadata') return Promise.resolve(new Response(CSDL, { status: 200 }));
            if (url.pathname === '/xapi/v1/SystemStatus') return Promise.resolve(json({ Version: '20.0.1', FQDN: 'secret.example' }));
            if (url.pathname === '/xapi/v1/Queues') {
                return Promise.resolve(json({ value: [
                    { Id: 1, Number: '800', Name: 'Sales', MasterTimeout: 60, ForwardNoAnswer: { To: 'External', External: '+390212345678' }, Agents: [{ Number: '101' }, { Number: '102' }] },
                    { Id: 2, Number: '801', Name: 'Support', MasterTimeout: 60, Agents: [{ Number: '103' }] },
                ] }));
            }
            if (url.pathname === '/xapi/v1/Users') {
                if (opts.rejectFilter && url.searchParams.has('$filter')) return Promise.resolve(json({ error: { message: 'filter' } }, 400));
                return Promise.resolve(json({ value: [
                    { Number: '101', QueueStatus: 'LoggedIn', IsRegistered: true },
                    { Number: '102', QueueStatus: 'LoggedOut', IsRegistered: true },
                    { Number: '103', QueueStatus: 'LoggedIn', IsRegistered: false },
                    { Number: '200', QueueStatus: 'LoggedIn', IsRegistered: true },
                ] }));
            }
            return Promise.resolve(json({ error: 'not found' }, 404));
        };
        return { fetchImpl, requests };
    }

    const client = (fetchImpl: typeof fetch): XapiClient =>
        new XapiClient({ pbxBase: 'https://pbx.example/', clientId: 'app', clientSecret: 's3cret', timeoutMs: 1000, clock, fetchImpl });

    it('runs every step read-only and evaluates queues', async () => {
        const pbx = fakePbx();
        const report = await runXapiCheck({ client: client(pbx.fetchImpl), clock, credentials: 'test', repeat: 3 });
        expect(report.checks.map((c) => `${c.name}:${c.status}`)).toEqual([
            'token:pass', 'version:pass', 'metadata:pass', 'queues:pass', 'users:pass', 'verdict:pass', 'latency:pass',
        ]);
        expect(report.queues.map((q) => [q.number, q.verdict])).toEqual([['800', 'available'], ['801', 'unavailable']]);
        expect(report.queues[0]?.fallback).toEqual({ ForwardNoAnswer: { To: 'External', External: '***678' }, MasterTimeout: 60 });
        expect(report.latency?.total.samples).toBe(3);
        expect(pbx.requests.filter((r) => !r.startsWith('GET ') && r !== 'POST /connect/token')).toEqual([]);
        expect(pbx.requests).toContain("GET /xapi/v1/Queues?$expand=Agents($select=Number)");

        const md = renderXapiReport(report);
        expect(md).toContain('**available**');
        expect(md).not.toContain('s3cret');
        expect(md).not.toContain('secret.example');
        expect(md).not.toContain('+390212345678');
    });

    it('falls back to reading all users when $filter is rejected', async () => {
        const pbx = fakePbx({ rejectFilter: true });
        const report = await runXapiCheck({ client: client(pbx.fetchImpl), clock, credentials: 'test', repeat: 0 });
        expect(report.checks.find((c) => c.name === 'users')?.detail).toContain('mode=all');
        expect(report.queues.map((q) => q.verdict)).toEqual(['available', 'unavailable']);
    });

    it('stops after a rejected token and skips the dependent steps', async () => {
        const pbx = fakePbx({ tokenStatus: 401 });
        const report = await runXapiCheck({ client: client(pbx.fetchImpl), clock, credentials: 'test', repeat: 3 });
        expect(report.checks[0]?.status).toBe('fail');
        expect(report.checks.slice(1).every((c) => c.status === 'skip')).toBe(true);
        expect(pbx.requests).toEqual(['POST /connect/token']);
    });
});
