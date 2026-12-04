import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { TX_DETAIL_STEP_MS, TX_DETAIL_WINDOW_MS, TxStreamProbe } from '../src/bridge/tx-stream-probe.ts';
import type { TxRequestLike, TxSocketLike } from '../src/bridge/tx-stream-probe.ts';
import type { AgentTxStreamEvent, MetricEvent } from '../src/metrics/events.ts';

class FakeSocket extends EventEmitter {
    connecting = true;
    bytesWritten = 0;
}

class FakeRequest extends EventEmitter {
    writableLength = 0;
    socket: TxSocketLike | null = null;
    readonly method: string;
    readonly path: string;
    constructor(method: string, path: string) {
        super();
        this.method = method;
        this.path = path;
    }
}

function harness() {
    let now = 1_000;
    let onRequest: (r: TxRequestLike) => void = () => {};
    const timers: { ms: number; fn: () => void; live: boolean }[] = [];
    const events: MetricEvent[] = [];
    const probe = new TxStreamProbe({
        clock: { now: () => now },
        recorder: { record: (e: MetricEvent) => events.push(e), close: () => Promise.resolve(), path: '' } as never,
        subscribe: (cb) => {
            onRequest = cb;
            return () => {};
        },
        every: (ms, fn) => {
            const t = { ms, fn, live: true };
            timers.push(t);
            return () => {
                t.live = false;
            };
        },
    });
    /** Advances the clock by one step of the live timer and fires it. */
    const step = (): void => {
        const t = timers.find((x) => x.live);
        if (t === undefined) throw new Error('no live timer');
        now += t.ms;
        t.fn();
    };
    return {
        probe,
        events,
        step,
        request: (r: FakeRequest) => onRequest(r as unknown as TxRequestLike),
        advance: (ms: number) => {
            now += ms;
        },
        tx: () => events.filter((e): e is AgentTxStreamEvent => e.type === 'agent_tx_stream'),
    };
}

describe('TxStreamProbe', () => {
    it('measures the audio queued before the POST connects and after', () => {
        const h = harness();
        const pass = { readableLength: 0 };
        const stop = h.probe.watch(42, 'agent-7-42', { stream: pass, bufferedBytes: 0 });

        // Unrelated requests are ignored.
        h.request(new FakeRequest('GET', '/callcontrol/100/participants/42/stream'));
        h.request(new FakeRequest('POST', '/callcontrol/100/participants/43/stream'));

        const req = new FakeRequest('POST', '/callcontrol/100/participants/42/stream');
        h.request(req);
        const socket = new FakeSocket();
        req.emit('socket', socket);

        // 500 ms before the TLS handshake ends: the SDK keeps pacing 16 bytes/ms into the PassThrough.
        for (let i = 0; i < 5; i++) {
            pass.readableLength += 16 * TX_DETAIL_STEP_MS;
            h.step();
        }
        socket.emit('connect');
        socket.emit('secureConnect');
        // The backlog leaves the PassThrough for the request buffer, then the socket drains it.
        req.writableLength = pass.readableLength;
        pass.readableLength = 0;
        h.step();
        req.writableLength = 0;
        socket.bytesWritten = 9_000;
        h.step();

        stop();
        const [e] = h.tx();
        expect(h.tx()).toHaveLength(1);
        expect(e).toMatchObject({
            callId: 'agent-7-42',
            participantId: 42,
            session: 1,
            writerAt: 1_000,
            requestAt: 1_000,
            socketAt: 1_000,
            socketReused: false,
            connectAt: 1_500,
            secureAt: 1_500,
            endReason: 'call_ended',
            backlogMaxMs: 500,
            backlogAtSecureMs: 500,
            backlogFinalMs: 0,
            steadyBacklogP50Ms: null,
        });
        expect(e?.backlogMs).toEqual([100, 200, 300, 400, 500, 500, 0]);
        expect(e?.sentBytes).toEqual([0, 0, 0, 0, 0, 0, 9_000]);
    });

    it('a reused keep-alive socket, a reconnect, and the steady sampling after the window', () => {
        const h = harness();
        const pass = { readableLength: 0 };
        const writer = { stream: pass, bufferedBytes: 3_200 };
        const stop = h.probe.watch(5, 'agent-1-5', writer);

        const first = new FakeRequest('POST', '/callcontrol/100/participants/5/stream');
        const socket = new FakeSocket();
        socket.connecting = false;
        first.socket = socket;
        h.request(first);
        h.step();
        first.emit('close'); // 3CX ended the POST: the SDK reconnects.

        const second = new FakeRequest('POST', '/callcontrol/100/participants/5/stream');
        h.request(second);
        for (let i = 0; i < TX_DETAIL_WINDOW_MS / TX_DETAIL_STEP_MS; i++) h.step();
        pass.readableLength = 16 * 700; // a standing 700 ms backlog
        h.step();
        h.step();
        stop();

        const [a, b] = h.tx();
        expect(a).toMatchObject({ session: 1, socketReused: true, connectAt: null, endReason: 'request_closed', pcmQueueMaxMs: 200 });
        expect(b).toMatchObject({ session: 2, socketAt: null, endReason: 'call_ended', steadyBacklogP50Ms: 700, steadyBacklogMaxMs: 700, backlogFinalMs: 700 });
        expect(b?.backlogMs).toHaveLength(TX_DETAIL_WINDOW_MS / TX_DETAIL_STEP_MS);
    });

    it('a writer whose stream getter throws between reconnects', () => {
        const h = harness();
        const writer = {
            get stream(): { readableLength: number } {
                throw new Error('AudioWriter: no active POST stream');
            },
        };
        const stop = h.probe.watch(9, 'agent-2-9', writer);
        const req = new FakeRequest('POST', '/callcontrol/100/participants/9/stream');
        req.writableLength = 320;
        h.request(req);
        h.step();
        stop();
        expect(h.tx()[0]?.backlogMs).toEqual([20]);
    });
});
