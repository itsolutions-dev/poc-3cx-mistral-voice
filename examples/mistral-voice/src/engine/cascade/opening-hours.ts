/**
 * Opening state of the branch, computed at each request and written in the system prompt.
 * Experiment E2 (docs/poc-0b-experiments.md): asked «are you open now?» on Saturday at 13:15,
 * with the branch closed since 12:30, all three chat models got it wrong 5 times out of 5. The
 * model is told the answer instead of comparing the time with the hours itself.
 */

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface Closure {
    /** "YYYY-MM-DD", or "MM-DD" for every year (a patron saint, a yearly closing day). */
    from: string;
    /** Last closed day, same form as `from` (a range: summer holidays); omitted = one day. */
    to?: string | undefined;
    /** Said to the caller: «per ferie», «per la festa del patrono». */
    reason?: string | undefined;
}

export interface OpeningHours {
    /** Opening ranges per weekday, "HH:MM-HH:MM", in order; a missing day is closed. */
    weekly: Partial<Record<Weekday, string[] | undefined>>;
    /** Extra closed days (holidays, closures), "YYYY-MM-DD" in the branch's time zone. */
    closedDates?: string[] | undefined;
    /** it: closed on the Italian national holidays (feste comandate), Easter Monday included. */
    holidays?: 'it' | 'none' | undefined;
    /** Closures decided by the business, with a reason. */
    closures?: Closure[] | undefined;
    /** Feminine singular noun used in the sentences: «la filiale» (default), «la sede». */
    subject?: string | undefined;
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

/** Easter Sunday of `year` (Gregorian calendar, anonymous algorithm): [month, day]. */
export function easter(year: number): [number, number] {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return [month, day];
}

/**
 * Italian national holidays of `year`, "YYYY-MM-DD" -> name. San Francesco (4 October) is a
 * national holiday again from 2026. Local patron saints are not included:
 * add them as closures ("MM-DD").
 */
export function italianHolidays(year: number): Map<string, string> {
    const fixed: [string, string][] = [
        ['01-01', 'Capodanno'], ['01-06', 'Epifania'], ['04-25', 'Festa della Liberazione'], ['05-01', 'Festa dei Lavoratori'],
        ['06-02', 'Festa della Repubblica'], ['08-15', 'Ferragosto'], ['11-01', 'Ognissanti'], ['12-08', 'Immacolata Concezione'],
        ['12-25', 'Natale'], ['12-26', 'Santo Stefano'],
    ];
    if (year >= 2026) fixed.push(['10-04', 'San Francesco, patrono d\'Italia']);
    const out = new Map(fixed.map(([md, name]) => [`${year}-${md}`, name]));
    const [em, ed] = easter(year);
    out.set(dayAt(year, em, ed, 0).date, 'Pasqua');
    out.set(dayAt(year, em, ed, 1).date, 'Lunedì dell\'Angelo');
    return out;
}

/** Why `day` is a closed day, or null when its weekly hours apply. '' = closed, no reason given. */
function closedReason(hours: OpeningHours, day: LocalDay): string | null {
    for (const c of hours.closures ?? []) {
        if (inClosure(c, day.date)) return c.reason === undefined ? '' : c.reason;
    }
    if (hours.holidays === 'it') {
        const name = italianHolidays(Number(day.date.slice(0, 4))).get(day.date);
        if (name !== undefined) return `per la festività: ${name}`;
    }
    if ((hours.closedDates ?? []).includes(day.date)) return '';
    return null;
}

function inClosure(c: Closure, date: string): boolean {
    const yearly = c.from.length === 5;
    const key = yearly ? date.slice(5) : date;
    const to = c.to ?? c.from;
    // A yearly range across the new year ("12-24".."01-06") wraps around.
    return yearly && to < c.from ? key >= c.from || key <= to : key >= c.from && key <= to;
}

function rangesOf(hours: OpeningHours, day: LocalDay): Range[] {
    if (closedReason(hours, day) !== null) return [];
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
    for (const c of hours.closures ?? []) {
        const form = /^\d{4}-\d{2}-\d{2}$/.test(c.from) ? 'full' : /^\d{2}-\d{2}$/.test(c.from) ? 'yearly' : null;
        if (form === null) throw new Error(`chiusura non valida: "${c.from}" (attesa YYYY-MM-DD, o MM-DD per ogni anno)`);
        if (c.to !== undefined && (c.to.length !== c.from.length || !/^(\d{4}-)?\d{2}-\d{2}$/.test(c.to))) {
            throw new Error(`chiusura non valida: "${c.to}" (stessa forma di "${c.from}")`);
        }
        if (c.to !== undefined && form === 'full' && c.to < c.from) throw new Error(`chiusura non valida: "${c.from}".."${c.to}" (la fine deve seguire l'inizio)`);
    }
}

const WEEK_ORDER: Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/**
 * The weekly timetable in one sentence, consecutive days with the same hours grouped:
 * «Orari settimanali: da lunedì a venerdì dalle 9:00 alle 13:00 e dalle 14:00 alle 18:00; sabato e domenica chiusa.»
 */
export function weeklySummary(hours: OpeningHours): string {
    const key = (d: Weekday): string => (hours.weekly[d] ?? []).join(',');
    const groups: Weekday[][] = [];
    for (const d of WEEK_ORDER) {
        const last = groups.at(-1);
        if (last !== undefined && key(last[0] ?? 'mon') === key(d)) last.push(d);
        else groups.push([d]);
    }
    const days = (g: Weekday[]): string => {
        const first = DAY_NAMES[g[0] ?? 'mon'];
        const last = DAY_NAMES[g.at(-1) ?? 'mon'];
        if (g.length === 1) return first;
        if (g.length === 2) return `${first} e ${last}`;
        return `da ${first} a ${last}`;
    };
    const parts = groups.map((g) => {
        const ranges = (hours.weekly[g[0] ?? 'mon'] ?? []).map(parseRange).sort((a, b) => a.from - b.from);
        return ranges.length === 0 ? `${days(g)} chiusa` : `${days(g)} ${describeRanges(ranges)}`;
    });
    const holidays = hours.holidays === 'it' ? ` Chiusa nelle festività nazionali.` : '';
    return `Orari settimanali: ${parts.join('; ')}.${holidays}`;
}

/**
 * The next `days` days one by one, one line each, with their hours or why they are closed: the
 * model reads the answer to «il 24 siete aperti?» instead of working out the date. F2 bench
 * checks: with only the weekly hours and the closures, questions on a given date were wrong 4
 * times out of 5; with the days in one sentence, where open days also said «chiusa dalle 13:00
 * alle 14:00», «il 24 e il 28?» was still wrong 5 of 5 (28 open, said closed). Open days now
 * carry no «chiusa», closed days say CHIUSA, and 21 days reach the reopening after the holidays.
 * Then «tra Natale e Capodanno quando siete aperti?» was still «chiusi dal 23 dicembre al 1
 * gennaio» 5 of 5 (28-30 open) and «il 31?» reopened on 1 January 3 of 5: each closed day now
 * says when the office reopens. With that, the period question was still 0 of 5 (Small merged
 * the two closures): the calendar ends with the periods already grouped.
 */
export function calendar(hours: OpeningHours, now: Date, timeZone: string, days = 21): string {
    const { day: today } = localParts(now, timeZone);
    const [y, m, d] = today.date.split('-').map(Number);
    const lines: string[] = [];
    const span: { day: LocalDay; open: boolean; special: boolean }[] = [];
    for (let offset = 1; offset <= days; offset++) {
        const next = dayAt(y ?? 0, m ?? 1, d ?? 1, offset);
        span.push({
            day: next,
            open: rangesOf(hours, next).length > 0,
            special: closedReason(hours, next) !== null && (hours.weekly[next.weekday] ?? []).length > 0,
        });
        const ranges = rangesOf(hours, next);
        const reason = closedReason(hours, next);
        const open = ranges.map((r) => `dalle ${clock(r.from)} alle ${clock(r.to)}`).join(' e ');
        const reopens = ranges.length > 0 ? '' : nextOpening(hours, next);
        const state = ranges.length > 0
            ? `APERTA ${open}`
            : `CHIUSA tutto il giorno${reason === null || reason === '' ? '' : ` (${reason})`}${reopens === '' ? '' : `, riapre ${reopens}`}`;
        lines.push(`- ${DAY_NAMES[next.weekday]} ${next.day} ${MONTHS[next.month - 1] ?? ''}${offset === 1 ? ' (domani)' : ''}: ${state}`);
    }
    return `Calendario dei prossimi ${days} giorni, un giorno per riga; per una domanda su una data leggi la riga di quella data:\n${lines.join('\n')}${periods(span)}`;
}

/**
 * The calendar's days grouped: closures longer than a weekend (runs of closed days with at least
 * one holiday or business closure on a working day) and the runs of open days.
 */
function periods(span: readonly { day: LocalDay; open: boolean; special: boolean }[]): string {
    const runs: { open: boolean; special: boolean; days: LocalDay[] }[] = [];
    for (const s of span) {
        const last = runs.at(-1);
        if (last !== undefined && last.open === s.open) {
            last.days.push(s.day);
            last.special ||= s.special;
        } else {
            runs.push({ open: s.open, special: s.special, days: [s.day] });
        }
    }
    const closed = runs.filter((r) => !r.open && r.special).map((r) => dayRange(r.days));
    const open = runs.filter((r) => r.open).map((r) => dayRange(r.days));
    const closedText = closed.length === 0 ? '' : `\nChiusure oltre al fine settimana: ${closed.join('; ')}.`;
    const openText = open.length === 0 ? '' : `\nGiorni di apertura: ${open.join('; ')}.`;
    return closed.length === 0 ? '' : `\n\nPeriodi, già raggruppati: per una domanda su più giorni o su un periodo usa queste righe.${closedText}${openText}`;
}

/** «mercoledì 6 gennaio», «lunedì 21 e martedì 22 dicembre», «da mercoledì 23 a domenica 27 dicembre», «da giovedì 31 dicembre a domenica 3 gennaio». */
function dayRange(days: readonly LocalDay[]): string {
    const first = days[0];
    const last = days.at(-1);
    if (first === undefined || last === undefined) return '';
    const month = (x: LocalDay): string => MONTHS[x.month - 1] ?? '';
    const full = (x: LocalDay): string => `${DAY_NAMES[x.weekday]} ${x.day} ${month(x)}`;
    if (days.length === 1) return full(first);
    const head = first.month === last.month ? `${DAY_NAMES[first.weekday]} ${first.day}` : full(first);
    return days.length === 2 ? `${head} e ${full(last)}` : `da ${head} a ${full(last)}`;
}

/** «lunedì 28 dicembre alle 9:00»: the first opening after `day`, within 31 days; '' if none. */
function nextOpening(hours: OpeningHours, day: LocalDay): string {
    const [y, m, d] = day.date.split('-').map(Number);
    for (let offset = 1; offset <= 31; offset++) {
        const next = dayAt(y ?? 0, m ?? 1, d ?? 1, offset);
        const first = rangesOf(hours, next)[0];
        if (first !== undefined) return `${DAY_NAMES[next.weekday]} ${next.day} ${MONTHS[next.month - 1] ?? ''} alle ${clock(first.from)}`;
    }
    return '';
}

/**
 * One or two Italian sentences for the system prompt, e.g. «Adesso la filiale è chiusa: oggi
 * ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.»
 */
export function openingState(hours: OpeningHours, now: Date, timeZone: string): string {
    const text = openingSentences(hours, now, timeZone);
    const subject = hours.subject ?? 'la filiale';
    return subject === 'la filiale' ? text : text.replaceAll('la filiale', subject);
}

function openingSentences(hours: OpeningHours, now: Date, timeZone: string): string {
    const { day: today, minutes } = localParts(now, timeZone);
    const ranges = rangesOf(hours, today);
    const reason = closedReason(hours, today);
    const todayText = ranges.length === 0
        ? `Oggi la filiale è chiusa${reason === null || reason === '' ? '' : ` ${reason}`}.`
        : `Orari di oggi: ${describeRanges(ranges)}.`;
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
