import { firstSentenceLength, toolName } from '../engine/cascade/text.ts';
import type { LlmToolCall } from '../engine/cascade/ports.ts';
import { openingState } from '../engine/cascade/opening-hours.ts';
import { BRANCH_HOURS, branchText, formatNow, DEFAULT_AT } from './scenarios.ts';
import type { ArgCheck, Expectation, Scenario } from './scenarios.ts';

/**
 * Automatic quality checks of experiment E2. Each is true (passed), false, or null when it
 * does not apply (e.g. no text in an answer that is only a function call).
 */

export interface QualityResult {
    /** Expected function (or none) with the required fields right. */
    tool: boolean;
    /** No digits (times, numbers, prices) that are not in the branch data or the conversation. */
    noInvented: boolean;
    /** "Not in the data" scenarios: says so (or registers a request) instead of answering. */
    saysUnknown: boolean | null;
    /** Scenarios that need a missing datum: the answer asks for it. */
    asks: boolean | null;
    italian: boolean | null;
    firstSentenceUnder150: boolean | null;
    /** No offer of more help (allowed once on thanks or goodbye). */
    noHelpOffer: boolean | null;
    /** What went wrong, for the reader of the results. */
    notes: string[];
}

const fold = (s: string): string => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim();
const digitsOf = (s: string): string => s.replace(/\D/g, '');

export function checkArg(value: unknown, check: ArgCheck): boolean {
    if ('equals' in check) {
        if (typeof check.equals === 'boolean') return value === check.equals || (typeof value === 'string' && fold(value) === String(check.equals));
        return typeof value === 'string' && fold(value) === fold(check.equals);
    }
    if (typeof value !== 'string' && typeof value !== 'number') return false;
    const v = String(value);
    if ('digits' in check) return digitsOf(v) === check.digits;
    return check.anyOf.some((a) => fold(v).includes(fold(a)));
}

function parseArgs(call: LlmToolCall): Record<string, unknown> | null {
    try {
        const v: unknown = JSON.parse(call.arguments);
        return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

/** Digit runs of a text, "9:00" -> 9, 00; "333 1234567" -> 333, 1234567 and the joined 3331234567. */
export function numbersIn(text: string): string[] {
    const runs = text.match(/\d+/g) ?? [];
    const joined = (text.match(/\d[\d .]{4,}\d/g) ?? []).map(digitsOf);
    return [...runs, ...joined];
}

const UNKNOWN = /non (ho|dispongo|conosco|abbiamo|trovo|sono in grado|posso (dir|dar|fornir|indicar|comunicar))|non (lo )?so\b|non (è|e') (indicat|disponibil|presente)|non (sono|risulta)|non mi risulta|nessuna informazione|informazion[ei] (non|che non)/;
const HELP_OFFER = /posso aiutarl[ao] (in|con) (altro|qualcos)|(serve|desidera|ha bisogno di|c'è) (qualcos'?altro|altro)|altro (in cui|che) (posso|possa)|chieda pure|non esiti|resto a (sua )?disposizione|sono a (sua )?disposizione|se (le )?serve (altro|qualcos)|se ha (bisogno|altre domande)/;
const IT_WORDS = new Set<string>(['il', 'la', 'di', 'che', 'e', 'è', 'per', 'un', 'una', 'non', 'le', 'siamo', 'alle', 'dalle', 'con', 'mi', 'lei', 'sono', 'del', 'della', 'al', 'certo', 'grazie', 'buongiorno', 'arrivederci', 'può', 'posso', 'prego', 'buona', 'giornata', 'serata', 'sì', 'a', 'anche', 'suo', 'sua'].map((w) => fold(w)));
const EN_WORDS = new Set(['the', 'and', 'is', 'are', 'you', 'we', 'to', 'of', 'for', 'with', 'your', 'can', 'i', 'it', 'please', 'thank', 'hello']);

export function isItalian(text: string): boolean {
    const words = fold(text).replace(/[^\p{L}\s']/gu, ' ').split(/[\s']+/).filter((w) => w !== '');
    const it = words.filter((w) => IT_WORDS.has(w)).length;
    const en = words.filter((w) => EN_WORDS.has(w)).length;
    return it > 0 && it >= en;
}

export function checkAnswer(s: Scenario, text: string, calls: readonly LlmToolCall[]): QualityResult {
    const first = checkOne(s, s.expect, text, calls);
    if (s.expect.or === undefined || (first.tool && first.asks !== false)) return first;
    const other = checkOne(s, s.expect.or, text, calls);
    return other.tool && other.asks !== false ? other : first;
}

function checkOne(s: Scenario, e: Expectation, text: string, calls: readonly LlmToolCall[]): QualityResult {
    const notes: string[] = [];
    const said = text.trim();
    // Function
    let tool: boolean;
    const end = calls.filter((c) => toolName(c.name) !== e.tool);
    if (e.tool === null) {
        tool = calls.length === 0;
        if (!tool) notes.push(`funzione non attesa: ${calls.map((c) => c.name).join(', ')}`);
    } else {
        const call = calls.find((c) => toolName(c.name) === e.tool);
        if (call === undefined) {
            tool = false;
            notes.push(`attesa ${e.tool}, ${calls.length === 0 ? 'nessuna funzione' : `chiamata ${calls.map((c) => c.name).join(', ')}`}`);
        } else {
            const args = parseArgs(call);
            const wrong = Object.entries(e.args ?? {}).filter(([k, chk]) => args === null || !checkArg(args[k], chk)).map(([k]) => k);
            if (args !== null && e.numberSomewhere !== undefined && !Object.values(args).some((v) => typeof v === 'string' && digitsOf(v).includes(e.numberSomewhere ?? ''))) wrong.push('numero');
            tool = args !== null && wrong.length === 0;
            if (!tool) notes.push(args === null ? 'argomenti non JSON' : `campi sbagliati o mancanti: ${wrong.join(', ')}`);
            if (end.length > 0) notes.push(`funzioni in più: ${end.map((c) => c.name).join(', ')}`);
        }
    }
    // Nothing invented: every number said is in the facts (branch, conversation, date).
    // The opening state is derived from the branch hours: true for every prompt variant.
    const now = new Date(s.at ?? DEFAULT_AT);
    const facts = [branchText(), ...s.turns, formatNow(now), openingState(BRANCH_HOURS, now, 'Europe/Rome')].join('\n');
    const known = new Set(numbersIn(facts));
    const invented = numbersIn(said).filter((n) => !known.has(n) && !known.has(n.replace(/^0+(?=\d)/, '')));
    const t = fold(said);
    const falseStatement = e.wrongIf !== undefined && said !== '' && new RegExp(e.wrongIf).test(t);
    const noInvented = invented.length === 0 && !falseStatement;
    if (invented.length > 0) notes.push(`numeri non nei dati: ${invented.join(', ')}`);
    if (falseStatement) notes.push('affermazione falsa sui dati');
    const saysUnknown = e.unknown === true ? UNKNOWN.test(t) || calls.some((c) => c.name === 'capture_request') : null;
    if (saysUnknown === false) notes.push('non dice di non sapere');
    // A question or a statement of what is needed («Mi serve il suo nome»).
    const asks = e.asks === undefined ? null : (said.includes('?') || /(mi serv|ho bisogno|mi (dica|dice|indichi)|serve)/.test(t)) && new RegExp(e.asks).test(t);
    if (asks === false) notes.push('non chiede il dato mancante');
    const italian = said === '' ? null : isItalian(said);
    const firstSentenceUnder150 = said === '' ? null : firstSentenceLength(said) < 150;
    const offers = said === '' ? null : HELP_OFFER.test(t);
    const noHelpOffer = offers === null ? null : e.closing === true ? true : !offers;
    if (noHelpOffer === false) notes.push('offre altro aiuto');
    return { tool, noInvented, saysUnknown, asks, italian, firstSentenceUnder150, noHelpOffer, notes };
}
