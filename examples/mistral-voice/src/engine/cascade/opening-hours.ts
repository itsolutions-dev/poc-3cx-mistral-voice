/**
 * Opening state of the branch, computed at each request and written in the system prompt.
 * Experiment E2 (docs/poc-0b-experiments.md): asked «are you open now?» on Saturday at 13:15,
 * with the branch closed since 12:30, all three chat models got it wrong 5 times out of 5. The
 * model is told the answer instead of comparing the time with the hours itself.
 */

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface OpeningHours {
    /** Opening ranges per weekday, "HH:MM-HH:MM", in order; a missing day is closed. */
    weekly: Partial<Record<Weekday, string[] | undefined>>;
    /** Extra closed days (holidays, closures), "YYYY-MM-DD" in the branch's time zone. */
    closedDates?: string[] | undefined;
}

interface Range {
    from: number;
    to: number;
}

const RANGE = /^([01]?\d|2[0-3]):([0-5]\d)-([01]?\d|2[0-3]):([0-5]\d)$/;

/** "09:00-13:00" -> minutes from midnight; throws on a malformed or empty range. */
export function parseRange(text: string): Range {
    const m = RANGE.exec(text.trim());
    if (m === null) throw new Error(`orario non valido: "${text}" (atteso HH:MM-HH:MM)`);
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    if (to <= from) throw new Error(`orario non valido: "${text}" (la fine deve seguire l'inizio)`);
    return { from, to };
}

const DAY_NAMES: Record<Weekday, string> = { mon: 'lunedì', tue: 'martedì', wed: 'mercoledì', thu: 'giovedì', fri: 'venerdì', sat: 'sabato', sun: 'domenica' };
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];

/** "9:00", "14:30": as said on the phone, no leading zero. */
const clock = (minutes: number): string => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;

interface LocalDay {
    /** YYYY-MM-DD */
    date: string;
    weekday: Weekday;
    day: number;
    month: number;
}

/** Calendar day `offset` days after the local date of `now`, and the local minutes of `now`. */
function localParts(now: Date, timeZone: string): { day: LocalDay; minutes: number } {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(now).map((p) => [p.type, p.value]));
    const y = Number(parts['year']);
    const mo = Number(parts['month']);
    const d = Number(parts['day']);
    return { day: dayAt(y, mo, d, 0), minutes: Number(parts['hour']) * 60 + Number(parts['minute']) };
}

function dayAt(y: number, month: number, d: number, offset: number): LocalDay {
    // Calendar arithmetic at noon UTC: no time zone or daylight saving shift can change the day.
    const t = new Date(Date.UTC(y, month - 1, d + offset, 12));
    const weekday = WEEKDAYS[(t.getUTCDay() + 6) % 7] ?? 'mon';
    const date = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
    return { date, weekday, day: t.getUTCDate(), month: t.getUTCMonth() + 1 };
}

function rangesOf(hours: OpeningHours, day: LocalDay): Range[] {
    if ((hours.closedDates ?? []).includes(day.date)) return [];
    return (hours.weekly[day.weekday] ?? []).map(parseRange).sort((a, b) => a.from - b.from);
}

/** «dalle 9:00 alle 13:00 e dalle 14:30 alle 18:00, chiusa dalle 13:00 alle 14:30»: the pause said explicitly. */
function describeRanges(ranges: readonly Range[]): string {
    const open = ranges.map((r) => `dalle ${clock(r.from)} alle ${clock(r.to)}`).join(' e ');
    const gaps = ranges.slice(1).map((r, i) => `dalle ${clock(ranges[i]?.to ?? 0)} alle ${clock(r.from)}`);
    return gaps.length === 0 ? open : `${open}, chiusa ${gaps.join(' e ')}`;
}

/** Checks every range once, so a bad configuration fails at start-up and not during a call. */
export function validateOpeningHours(hours: OpeningHours): void {
    for (const ranges of Object.values(hours.weekly)) for (const r of ranges ?? []) parseRange(r);
    for (const d of hours.closedDates ?? []) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`data non valida: "${d}" (attesa YYYY-MM-DD)`);
}

/**
 * One or two Italian sentences for the system prompt, e.g. «Adesso la filiale è chiusa: oggi
 * ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.»
 */
export function openingState(hours: OpeningHours, now: Date, timeZone: string): string {
    const { day: today, minutes } = localParts(now, timeZone);
    const ranges = rangesOf(hours, today);
    const todayText = ranges.length === 0 ? 'Oggi la filiale è chiusa.' : `Orari di oggi: ${describeRanges(ranges)}.`;
    const current = ranges.find((r) => minutes >= r.from && minutes < r.to);
    if (current !== undefined) {
        const later = ranges.find((r) => r.from >= current.to);
        const then = later === undefined ? '' : `, poi riapre alle ${clock(later.from)}`;
        return `${todayText} Adesso la filiale è aperta, fino alle ${clock(current.to)}${then}.`;
    }
    const laterToday = ranges.find((r) => r.from > minutes);
    if (laterToday !== undefined) {
        const pause = ranges.some((r) => r.to <= minutes);
        const why = pause ? 'per la pausa: riapre' : 'perché non ha ancora aperto: apre';
        return `${todayText} Adesso la filiale è chiusa ${why} oggi alle ${clock(laterToday.from)}.`;
    }
    const closedAt = ranges.at(-1);
    const closedNow = closedAt === undefined ? 'Adesso la filiale è chiusa.' : `Adesso la filiale è chiusa: oggi ha chiuso alle ${clock(closedAt.to)}.`;
    const [y, m, d] = today.date.split('-').map(Number);
    for (let offset = 1; offset <= 31; offset++) {
        const next = dayAt(y ?? 0, m ?? 1, d ?? 1, offset);
        const first = rangesOf(hours, next)[0];
        if (first === undefined) continue;
        const when = offset === 1 ? `domani, ${DAY_NAMES[next.weekday]},` : `${DAY_NAMES[next.weekday]} ${next.day} ${MONTHS[next.month - 1] ?? ''}`;
        return `${todayText} ${closedNow} Riapre ${when} alle ${clock(first.from)}.`;
    }
    return `${todayText} ${closedNow}`;
}
