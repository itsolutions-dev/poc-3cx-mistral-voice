import { pino } from 'pino';
import type { Logger } from 'pino';

export type { Logger } from 'pino';

/**
 * Masks a phone number keeping only the last 3 digits ("+39 333 1234567" -> "***567").
 * Short internal extensions (<= 4 digits) are not personal data and are kept.
 */
export function maskPhone(value: string | null | undefined): string | undefined {
    if (value === null || value === undefined || value === '') return undefined;
    const digits = value.replace(/\D/g, '');
    if (digits.length <= 4) return value;
    return `***${digits.slice(-3)}`;
}

/** Masks free text (transcripts): keeps only the length. */
export function maskText(value: string): string {
    return `<${value.length} chars>`;
}

export interface LoggerOptions {
    name: string;
    level?: string;
}

export function createLogger(opts: LoggerOptions): Logger {
    return pino({
        name: opts.name,
        level: opts.level ?? process.env['LOG_LEVEL'] ?? 'info',
        // Defence in depth: these keys must never be logged in clear.
        redact: {
            paths: ['apiKey', 'appSecret', 'authorization', '*.apiKey', '*.appSecret', '*.authorization', 'participantToken', '*.participantToken'],
            censor: '[redacted]',
        },
    });
}
