const BIN_DB = 5;
const FLOOR_DB = -100;
const TOP_BIN_DB = -BIN_DB;

/**
 * Per-frame level distribution in 5 dB bins, keyed by the bin's lower edge
 * (e.g. "-50" = [-50, -45) dBFS). All-zero frames are counted under "zero".
 * Used to check the output silence threshold against real provider audio.
 */
export class LevelHistogram {
    private readonly bins = new Map<string, number>();

    add(levelDbfs: number): void {
        let key: string;
        if (levelDbfs === Number.NEGATIVE_INFINITY) {
            key = 'zero';
        } else {
            const edge = Math.floor(levelDbfs / BIN_DB) * BIN_DB;
            key = String(Math.min(TOP_BIN_DB, Math.max(FLOOR_DB, edge)));
        }
        this.bins.set(key, (this.bins.get(key) ?? 0) + 1);
    }

    toJSON(): Record<string, number> {
        return Object.fromEntries(this.bins);
    }
}
