/** Nearest-rank percentile (p in [0, 100]); returns null for an empty input. */
export function percentile(values: readonly number[], p: number): number | null {
    if (values.length === 0) return null;
    if (p < 0 || p > 100) throw new RangeError(`percentile out of range: ${p}`);
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
    return sorted[rank - 1] ?? null;
}

export function mean(values: readonly number[]): number | null {
    if (values.length === 0) return null;
    let sum = 0;
    for (const v of values) sum += v;
    return sum / values.length;
}

export function max(values: readonly number[]): number | null {
    if (values.length === 0) return null;
    let m = Number.NEGATIVE_INFINITY;
    for (const v of values) if (v > m) m = v;
    return m;
}

export function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const item of items) {
        const k = key(item);
        counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
}
