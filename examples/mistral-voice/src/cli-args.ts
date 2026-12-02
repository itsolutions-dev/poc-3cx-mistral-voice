import { PocError } from './errors.ts';

/** Parses a positive integer CLI option, with a default when absent. */
export function intOption(value: string | undefined, name: string, fallback: number): number {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw new PocError('config_invalid', `--${name} must be a positive integer, got "${value}"`);
    }
    return n;
}

export function oneOf<T extends string>(value: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
    if (value === undefined) return fallback;
    if ((allowed as readonly string[]).includes(value)) return value as T;
    throw new PocError('config_invalid', `--${name} must be one of ${allowed.join(', ')}, got "${value}"`);
}
