import type { CallControlClient, Participant } from '@3cx/call-control-sdk';
import { PocError, errorMessage } from '../errors.ts';

const CONNECTED = 'Connected';

interface Pending {
    /** Participant id returned by makeCall, or null when the PBX answered 202 without an id. */
    id: number | null;
    destination: string;
    resolve: (p: Participant) => void;
    reject: (err: Error) => void;
}

/**
 * Places outbound calls from the bot's programmable extension and resolves
 * each one with its participant handle once the leg is `Connected`.
 *
 * The SDK emits `participantConnected` when a leg first appears (it may still
 * be dialling) and `participantUpdated` on status changes, so both are watched.
 */
export class OutboundCallTracker {
    private readonly client: CallControlClient;
    private readonly pending = new Set<Pending>();
    private readonly claimed = new Set<number>();
    private readonly onSeen = (p: Participant): void => this.handleSeen(p);
    private readonly onGone = (id: number): void => this.handleGone(id);

    constructor(client: CallControlClient) {
        this.client = client;
    }

    start(): void {
        this.client.on('participantConnected', this.onSeen);
        this.client.on('participantUpdated', this.onSeen);
        this.client.on('participantDisconnected', this.onGone);
    }

    stop(): void {
        this.client.off('participantConnected', this.onSeen);
        this.client.off('participantUpdated', this.onSeen);
        this.client.off('participantDisconnected', this.onGone);
        for (const p of this.pending) p.reject(new PocError('call_setup_failed', 'tracker stopped'));
        this.pending.clear();
    }

    /** Releases a participant id once its call has ended. */
    release(id: number): void {
        this.claimed.delete(id);
    }

    async place(destination: string, timeoutMs: number, signal: AbortSignal): Promise<Participant> {
        let id: number | undefined;
        try {
            id = await this.client.makeCall(destination);
        } catch (err) {
            throw new PocError('call_setup_failed', `makeCall(${destination}) failed: ${errorMessage(err)}`, { cause: err });
        }
        return new Promise<Participant>((resolve, reject) => {
            const entry: Pending = {
                id: id ?? null,
                destination,
                resolve: (p) => {
                    cleanup();
                    resolve(p);
                },
                reject: (err) => {
                    cleanup();
                    reject(err);
                },
            };
            const timer = setTimeout(
                () => entry.reject(new PocError('call_setup_failed', `call to ${destination} not connected within ${timeoutMs} ms`)),
                timeoutMs,
            );
            const onAbort = (): void => entry.reject(new PocError('call_setup_failed', 'aborted'));
            const cleanup = (): void => {
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                this.pending.delete(entry);
            };
            signal.addEventListener('abort', onAbort, { once: true });
            this.pending.add(entry);
            // The leg may already be connected before we started listening for it.
            const existing = id === undefined ? undefined : this.client.getParticipantHandle(id);
            if (existing) this.handleSeen(existing);
        });
    }

    private handleSeen(p: Participant): void {
        if (p.info.status !== CONNECTED || this.claimed.has(p.id)) return;
        const byId = [...this.pending].find((e) => e.id === p.id);
        const entry = byId ?? [...this.pending].find((e) => e.id === null && p.info.party_dn === e.destination);
        if (!entry) return;
        this.claimed.add(p.id);
        entry.resolve(p);
    }

    private handleGone(id: number): void {
        for (const entry of this.pending) {
            if (entry.id === id) entry.reject(new PocError('call_setup_failed', `participant ${id} disconnected before connecting`));
        }
    }
}
