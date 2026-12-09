/**
 * Numbers written as Italian words before speech synthesis. The F2 phone test (2026-12-09) heard
 * Voxtral read "365" as "tre sessantacinque" and a street number oddly: the synthesis gets
 * "trecentosessantacinque" instead. Only the text sent to synthesis changes; the conversation
 * history keeps the model's digits.
 *
 * - times "9:30", "14.30" -> "nove e trenta", "quattordici e trenta"; ":00" is dropped;
 * - "1.500", "3,5", "20%" -> "millecinquecento", "tre virgola cinque", "venti per cento";
 * - whole numbers of up to 4 digits -> words ("2026" -> "duemilaventisei");
 * - phone numbers, numbers with a leading 0 and of 5 or more digits (postcodes, codes) -> digit by
 *   digit, groups separated by a comma (a short pause);
 * - digits joined to letters ("3CX", "H24", "B2B") are left as they are.
 */

const UNITS = [
    'zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove',
    'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove',
];
const TENS = ['', '', 'venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
const HUNDREDS = ['', 'cento', 'duecento', 'trecento', 'quattrocento', 'cinquecento', 'seicento', 'settecento', 'ottocento', 'novecento'];

function below100(n: number): string {
    if (n < 20) return UNITS[n] ?? '';
    const tens = TENS[Math.floor(n / 10)] ?? '';
    const unit = n % 10;
    if (unit === 0) return tens;
    // venti + uno -> ventuno, trenta + otto -> trentotto.
    const stem = unit === 1 || unit === 8 ? tens.slice(0, -1) : tens;
    return stem + (unit === 3 ? 'tré' : UNITS[unit]);
}

function below1000(n: number): string {
    const h = Math.floor(n / 100);
    const rest = n % 100;
    if (h === 0) return below100(rest);
    if (rest === 0) return HUNDREDS[h] ?? '';
    // cento + ottanta -> centottanta (centootto stays).
    const tail = rest === 3 ? 'tré' : below100(rest);
    const head = HUNDREDS[h] ?? '';
    return Math.floor(rest / 10) === 8 ? head.slice(0, -1) + tail : head + tail;
}

/** A whole number from 0 to 999 999 999 in Italian words ("trecentosessantacinque"). */
export function italianNumber(n: number): string {
    if (!Number.isInteger(n) || n < 0 || n > 999_999_999) return String(n);
    if (n < 1000) return below1000(n);
    const millions = Math.floor(n / 1_000_000);
    const thousands = Math.floor((n % 1_000_000) / 1000);
    const rest = n % 1000;
    const parts: string[] = [];
    if (millions > 0) parts.push(millions === 1 ? 'un milione' : `${italianNumber(millions)} milioni`);
    let low = '';
    if (thousands > 0) low += thousands === 1 ? 'mille' : `${below1000(thousands).replace(/uno$/, 'un')}mila`;
    if (rest > 0) low += below1000(rest);
    if (low !== '') parts.push(low);
    return parts.join(' e ');
}

function digits(s: string): string {
    return [...s].filter((c) => c >= '0' && c <= '9').map((c) => UNITS[Number(c)]).join(' ');
}

/** Groups of a phone number or code, digit by digit, a comma between groups. */
function spelled(s: string): string {
    return s.trim().split(/[\s.\-/]+/).filter((g) => g !== '').map(digits).join(', ');
}

function wholeNumber(s: string): string {
    if (s.length > 1 && s.startsWith('0')) return spelled(s);
    if (s.length >= 5) return spelled(s);
    return italianNumber(Number(s));
}

/** Digits not joined to a letter (or to another digit) on either side. */
const B = '(?<![\\p{L}\\d])';
const E = '(?![\\p{L}\\d])';

const PATTERNS: [RegExp, (...m: string[]) => string][] = [
    // Phone numbers: +39, or a first group starting with 0 or 3, then groups; 8 or more digits in all.
    [new RegExp(`${B}(\\+\\d{2}[\\s.]?)?([03]\\d{1,3}(?:[\\s.\\-/]?\\d{2,5}){1,4})${E}`, 'gu'), (all, prefix = '', body = '') => {
        const n = (prefix + body).replace(/\D/g, '').length;
        if (n < 8) return all;
        return (prefix === '' ? '' : `più ${spelled(prefix.replace('+', ''))}, `) + spelled(body);
    }],
    // Times: 9:30, 14.30 (two digits after the separator; 1.500 has three).
    [new RegExp(`${B}([01]?\\d|2[0-3])[:.]([0-5]\\d)${E}`, 'gu'), (_all, h = '', m = '') => {
        const hour = italianNumber(Number(h));
        return m === '00' ? hour : `${hour} e ${italianNumber(Number(m))}`;
    }],
    // Thousands with dots, optional decimals: 1.500, 12.000,50.
    [new RegExp(`${B}(\\d{1,3}(?:\\.\\d{3})+)(?:,(\\d+))?(\\s?%)?${E}`, 'gu'), (_all, int = '', dec, pct) =>
        italianNumber(Number(int.replaceAll('.', ''))) + decimals(dec) + percent(pct)],
    // Decimals with a comma: 3,5.
    [new RegExp(`${B}(\\d+),(\\d+)(\\s?%)?${E}`, 'gu'), (_all, int = '', dec, pct) => wholeNumber(int) + decimals(dec) + percent(pct)],
    // Whole numbers, with an optional percent sign.
    [new RegExp(`${B}(\\d+)(\\s?%)?${E}`, 'gu'), (_all, int = '', pct) => wholeNumber(int) + percent(pct)],
];

function decimals(dec: string | undefined): string {
    if (dec === undefined) return '';
    return ` virgola ${dec.length <= 2 && !dec.startsWith('0') ? italianNumber(Number(dec)) : digits(dec)}`;
}

function percent(pct: string | undefined): string {
    return pct === undefined ? '' : ' per cento';
}

/** The whole text with its numbers in words. */
export function speakableNumbers(text: string): string {
    if (!/\d/.test(text)) return text;
    // Each pattern works on what the earlier ones left: their output has no digits.
    return PATTERNS.reduce((t, [re, fn]) => t.replace(re, (...args: unknown[]) => fn(...(args.slice(0, -2) as string[]))), text);
}

/**
 * The same conversion on text that arrives in pieces (the model streams it): a number may be
 * split between two pieces ("Microsoft 3" + "65"), so a tail that could still grow into a
 * number is held until the next piece, or until `end`.
 */
export class SpeakableText {
    private pending = '';

    push(text: string): string {
        const all = this.pending + text;
        // Letters right before the digits stay with them ("H" + "24" must not become "H ventiquattro"),
        // so a short word at the end is held too: it may be "H" waiting for its "24".
        const tail = /(?:\p{L}*[+\d][\d\s.,:%/\-+]*|(?<!\p{L})\p{L}{1,3})$/u.exec(all);
        const cut = tail === null ? all.length : tail.index;
        this.pending = all.slice(cut);
        return speakableNumbers(all.slice(0, cut));
    }

    /** The rest of the text, at the end of the reply. */
    end(): string {
        const rest = this.pending;
        this.pending = '';
        return speakableNumbers(rest);
    }
}
