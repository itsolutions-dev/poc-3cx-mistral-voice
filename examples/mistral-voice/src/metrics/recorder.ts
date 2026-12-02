import { createWriteStream, mkdirSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { MetricEvent } from './events.ts';

/** Sink for metric events. */
export interface MetricRecorder {
    record(event: MetricEvent): void;
    close(): Promise<void>;
}

/**
 * Appends events as JSON Lines to `<dir>/<prefix>-<timestamp>-<pid>.jsonl`.
 * Writes are buffered by the stream; `close()` flushes.
 */
export class JsonlRecorder implements MetricRecorder {
    readonly path: string;
    private readonly stream: WriteStream;
    private closed = false;

    constructor(dir: string, prefix: string) {
        mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        this.path = join(dir, `${prefix}-${stamp}-${process.pid}.jsonl`);
        this.stream = createWriteStream(this.path, { flags: 'a' });
    }

    record(event: MetricEvent): void {
        if (this.closed) return;
        this.stream.write(`${JSON.stringify(event)}\n`);
    }

    close(): Promise<void> {
        if (this.closed) return Promise.resolve();
        this.closed = true;
        return new Promise((resolve, reject) => {
            this.stream.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
    }
}

/** In-memory recorder for tests. */
export class MemoryRecorder implements MetricRecorder {
    readonly events: MetricEvent[] = [];

    record(event: MetricEvent): void {
        this.events.push(event);
    }

    close(): Promise<void> {
        return Promise.resolve();
    }

    ofType<T extends MetricEvent['type']>(type: T): Extract<MetricEvent, { type: T }>[] {
        return this.events.filter((e): e is Extract<MetricEvent, { type: T }> => e.type === type);
    }
}
