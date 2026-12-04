import dc from 'node:diagnostics_channel';
import type { Clock } from '../metrics/clock.ts';
import type { AgentTxStreamEvent } from '../metrics/events.ts';
import type { MetricRecorder } from '../metrics/recorder.ts';
import { percentile } from '../metrics/stats.ts';

/**
 * Diagnostic of the agent → caller audio path inside the agent process.
 *
 * The SDK's AudioWriter paces one 20 ms chunk (silence included) into a
 * PassThrough from the moment it is created, and hands the PassThrough to an
 * HTTP POST. Until that POST is really connected, and whenever the socket is
 * slower than real time, the chunks wait in the process: that wait is heard by
 * the caller. This probe watches the POST through `diagnostics_channel` (no
 * change to the SDK or to the audio path) and samples the queued bytes: the
 * PassThrough's readable buffer plus the request's writable buffer (which
 * includes the socket's).
 */

/** Sampling step during the first seconds of each POST session. */
export const TX_DETAIL_STEP_MS = 100;
/** Length of the detailed series. */
export const TX_DETAIL_WINDOW_MS = 15_000;
/** Sampling step afterwards (only summarised). */
export const TX_STEADY_STEP_MS = 1_000;
/** 8 kHz, 16-bit mono. */
const BYTES_PER_MS = 16;

const STREAM_PATH = /\/participants\/(\d+)\/stream(?:\?|$)/;

export interface TxSocketLike {
    readonly connecting: boolean;
    readonly bytesWritten: number;
    once(event: 'connect' | 'secureConnect', cb: () => void): unknown;
}

export interface TxRequestLike {
    readonly method?: string;
    readonly path?: string;
    readonly writableLength: number;
    readonly socket?: TxSocketLike | null;
    once(event: 'socket', cb: (socket: TxSocketLike) => void): unknown;
    once(event: 'close', cb: () => void): unknown;
}

/** The parts of the SDK's AudioWriter the probe reads (never writes). */
export interface TxWriterLike {
    readonly stream?: { readonly readableLength: number };
    readonly bufferedBytes?: number;
}

export interface TxProbeDeps {
    clock: Clock;
    recorder: MetricRecorder;
    /** Subscribes to created HTTP client requests; returns the unsubscribe. Default: diagnostics_channel. */
    subscribe?: (onRequest: (request: TxRequestLike) => void) => () => void;
    /** Repeating timer; returns its cancel. Default: setInterval (unref). */
    every?: (ms: number, fn: () => void) => () => void;
}

interface Watch {
    callId: string;
    participantId: number;
    writer: TxWriterLike;
    writerAt: number;
    sessions: number;
    open: Set<Session>;
}

function defaultSubscribe(onRequest: (request: TxRequestLike) => void): () => void {
    const handler = (message: unknown): void => {
        const request = (message as { request?: TxRequestLike } | null)?.request;
        if (request !== undefined) onRequest(request);
    };
    dc.subscribe('http.client.request.created', handler);
    return () => dc.unsubscribe('http.client.request.created', handler);
}

function defaultEvery(ms: number, fn: () => void): () => void {
    const timer = setInterval(fn, ms);
    timer.unref();
    return () => clearInterval(timer);
}

function toMs(bytes: number): number {
    return Math.round(bytes / BYTES_PER_MS);
}

class Session {
    private readonly startedAt: number;
    private socket: TxSocketLike | null = null;
    private socketAt: number | null = null;
    private socketReused: boolean | null = null;
    private connectAt: number | null = null;
    private secureAt: number | null = null;
    private backlogAtSecureMs: number | null = null;
    private readonly backlogMs: number[] = [];
    private readonly sentBytes: number[] = [];
    private readonly steady: number[] = [];
    private backlogMax = 0;
    private pcmMax = 0;
    private last = 0;
    private cancel: () => void;
    private done = false;
    private readonly watch: Watch;
    private readonly number: number;
    private readonly request: TxRequestLike;
    private readonly deps: Required<Pick<TxProbeDeps, 'every'>> & TxProbeDeps;

    constructor(watch: Watch, number: number, request: TxRequestLike, deps: Required<Pick<TxProbeDeps, 'every'>> & TxProbeDeps) {
        this.watch = watch;
        this.number = number;
        this.request = request;
        this.deps = deps;
        this.startedAt = deps.clock.now();
        const onSocket = (socket: TxSocketLike): void => {
            this.socket = socket;
            this.socketAt = deps.clock.now();
            this.socketReused = !socket.connecting;
            if (socket.connecting) {
                socket.once('connect', () => {
                    this.connectAt = deps.clock.now();
                });
                socket.once('secureConnect', () => {
                    this.secureAt = deps.clock.now();
                    this.backlogAtSecureMs = toMs(this.queuedBytes());
                });
            }
        };
        if (request.socket) onSocket(request.socket);
        else request.once('socket', onSocket);
        request.once('close', () => this.finish('request_closed'));
        this.sample();
        this.cancel = deps.every(TX_DETAIL_STEP_MS, () => this.tick());
    }

    private queuedBytes(): number {
        let bytes = this.request.writableLength;
        try {
            bytes += this.watch.writer.stream?.readableLength ?? 0;
        } catch {
            // The SDK throws when no POST stream is active (between reconnects).
        }
        return bytes;
    }

    private sample(): void {
        const backlog = toMs(this.queuedBytes());
        this.last = backlog;
        if (backlog > this.backlogMax) this.backlogMax = backlog;
        const pcm = toMs(this.watch.writer.bufferedBytes ?? 0);
        if (pcm > this.pcmMax) this.pcmMax = pcm;
    }

    private tick(): void {
        if (this.done) return;
        this.sample();
        if (this.backlogMs.length < TX_DETAIL_WINDOW_MS / TX_DETAIL_STEP_MS) {
            this.backlogMs.push(this.last);
            this.sentBytes.push(this.socket?.bytesWritten ?? 0);
            if (this.backlogMs.length === TX_DETAIL_WINDOW_MS / TX_DETAIL_STEP_MS) {
                this.cancel();
                this.cancel = this.deps.every(TX_STEADY_STEP_MS, () => this.tick());
            }
        } else {
            this.steady.push(this.last);
        }
    }

    finish(reason: AgentTxStreamEvent['endReason']): void {
        if (this.done) return;
        this.sample();
        this.done = true;
        this.cancel();
        this.watch.open.delete(this);
        const steadyMax = this.steady.length === 0 ? null : Math.max(...this.steady);
        this.deps.recorder.record({
            type: 'agent_tx_stream',
            ts: this.deps.clock.now(),
            callId: this.watch.callId,
            participantId: this.watch.participantId,
            session: this.number,
            writerAt: this.watch.writerAt,
            requestAt: this.startedAt,
            socketAt: this.socketAt,
            socketReused: this.socketReused,
            connectAt: this.connectAt,
            secureAt: this.secureAt,
            endedAt: this.deps.clock.now(),
            endReason: reason,
            stepMs: TX_DETAIL_STEP_MS,
            backlogMs: this.backlogMs,
            sentBytes: this.sentBytes,
            backlogMaxMs: this.backlogMax,
            backlogAtSecureMs: this.backlogAtSecureMs,
            steadyBacklogP50Ms: percentile(this.steady, 50),
            steadyBacklogMaxMs: steadyMax,
            backlogFinalMs: this.last,
            pcmQueueMaxMs: this.pcmMax,
        });
    }
}

/** One per agent process; calls register their writer with `watch`. */
export class TxStreamProbe {
    private readonly deps: Required<Pick<TxProbeDeps, 'every'>> & TxProbeDeps;
    private readonly watches = new Map<number, Watch>();
    private readonly unsubscribe: () => void;

    constructor(deps: TxProbeDeps) {
        this.deps = { ...deps, every: deps.every ?? defaultEvery };
        this.unsubscribe = (deps.subscribe ?? defaultSubscribe)((request) => this.onRequest(request));
    }

    /**
     * Starts watching the POST sessions of one participant's writer. Call it
     * right after `getAudioWriter()`: the SDK creates the request in a later
     * tick. Returns the stop, which records the sessions still open.
     */
    watch(participantId: number, callId: string, writer: TxWriterLike): () => void {
        const w: Watch = { callId, participantId, writer, writerAt: this.deps.clock.now(), sessions: 0, open: new Set() };
        this.watches.set(participantId, w);
        return () => {
            for (const s of [...w.open]) s.finish('call_ended');
            if (this.watches.get(participantId) === w) this.watches.delete(participantId);
        };
    }

    close(): void {
        this.unsubscribe();
        for (const w of this.watches.values()) for (const s of [...w.open]) s.finish('call_ended');
        this.watches.clear();
    }

    private onRequest(request: TxRequestLike): void {
        if (request.method !== 'POST' || request.path === undefined) return;
        const m = STREAM_PATH.exec(request.path);
        if (m === null) return;
        const w = this.watches.get(Number(m[1]));
        if (w === undefined) return;
        w.sessions += 1;
        w.open.add(new Session(w, w.sessions, request, this.deps));
    }
}
