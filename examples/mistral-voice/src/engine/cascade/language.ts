/**
 * Local language estimate of a short text from its function words (articles, pronouns,
 * prepositions, auxiliaries). Loanwords such as "email", "password" or "home banking" are
 * content words: they do not count, so an Italian sentence full of English terms stays Italian.
 * No network, no model: it runs on every caller turn and on function arguments.
 */

/**
 * Function words per language. Words shared by Italian and English ("a", "in", "i", "no", "so")
 * are left out of both: they cannot tell the two apart.
 */
const FUNCTION_WORDS: Record<string, readonly string[]> = {
    it: [
        'il', 'lo', 'la', 'gli', 'le', 'un', 'uno', 'una', 'di', 'del', 'della', 'dei', 'delle', 'dello', 'degli', 'dell',
        'al', 'alla', 'ai', 'alle', 'allo', 'all', 'dal', 'dalla', 'nel', 'nella', 'nei', 'sul', 'sulla', 'con', 'per', 'tra', 'fra',
        'da', 'che', 'non', 'è', 'e', 'ed', 'ma', 'anche', 'come', 'sono', 'sei', 'siamo', 'ho', 'hai', 'ha', 'abbiamo', 'hanno',
        'mi', 'ti', 'ci', 'vi', 'si', 'ne', 'lei', 'lui', 'io', 'noi', 'voi', 'loro', 'mio', 'mia', 'suo', 'sua', 'questo', 'questa',
        'quello', 'quella', 'cosa', 'perché', 'quando', 'dove', 'quale', 'vorrei', 'posso', 'può', 'grazie', 'buongiorno',
        'buonasera', 'sì', 'più', 'molto', 'ancora', 'già', 'solo', 'mai', 'sempre', 'qui', 'ora', 'adesso', 'allora', 'però',
        'nostro', 'nostra', 'vostro', 'vostra', 'devo', 'deve', 'fare', 'essere', 'avere', 'pronto', 'salve', 'arrivederci',
    ],
    en: [
        'the', 'an', 'of', 'to', 'on', 'at', 'for', 'with', 'from', 'by', 'about', 'and', 'or', 'but', 'not',
        'is', 'are', 'was', 'were', 'be', 'been', 'am', 'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could',
        'should', 'may', 'might', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them', 'my', 'your',
        'his', 'our', 'their', 'this', 'that', 'these', 'those', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'there',
        'here', 'yes', 'please', 'thanks', 'thank', 'hello', 'hi', 'goodbye', 'bye', 'just', 'like', "i'm", "i'd", "it's",
        "don't", "can't", 'im', 'id', 'dont', 'cant', 'want', 'need', 'call', 'tell', 'know', 'some', 'any', 'all', 'if',
        'very', 'good', 'morning', 'afternoon', 'evening', 'speak', 'english', 'sorry',
    ],
};

const SETS: Record<string, ReadonlySet<string>> = Object.fromEntries(Object.entries(FUNCTION_WORDS).map(([k, v]) => [k, new Set(v)]));

export interface LanguageEstimate {
    /** Most likely language among those asked for; null when no function word decides. */
    language: string | null;
    /** Words in the text. */
    words: number;
    /** Function words of `language` minus those of the runner-up. */
    margin: number;
    /** Function words found, per language. */
    scores: Record<string, number>;
}

function tokens(text: string): string[] {
    // Apostrophes split Italian elisions ("dell'home" -> "dell", "home") but keep English contractions whole.
    return text.toLowerCase()
        .replace(/[’`]/g, "'")
        .replace(/\b(dell|dall|nell|sull|all|l|un|d|c|m|t|s|v)'/g, '$1 ')
        .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
        .split(/\s+/)
        .map((w) => w.replace(/^'+|'+$/g, ''))
        .filter((w) => w !== '');
}

/**
 * Estimates the language of `text` among `languages` (those without a word list never win).
 * A tie, or no function word at all, gives null: the caller keeps the current language.
 */
export function estimateLanguage(text: string, languages: readonly string[] = ['it', 'en']): LanguageEstimate {
    const words = tokens(text);
    const scores: Record<string, number> = {};
    for (const lang of languages) {
        const set = SETS[lang];
        scores[lang] = set === undefined ? 0 : words.filter((w) => set.has(w)).length;
    }
    const ranked = Object.entries(scores).sort(([, a], [, b]) => b - a);
    const [best, second] = ranked;
    const top = best?.[1] ?? 0;
    const margin = top - (second?.[1] ?? 0);
    return { language: top > 0 && margin > 0 ? (best?.[0] ?? null) : null, words: words.length, margin, scores };
}

/** Languages with a function-word list (the others can be configured but are never detected locally). */
export function locallyDetectable(language: string): boolean {
    return SETS[language] !== undefined;
}

export interface LanguageSwitchConfig {
    /** One caller turn with at least this many words in another language switches at once... */
    minWords: number;
    /** ...when its function words outnumber those of the runner-up by at least this much. */
    minMargin: number;
    /** Or this many turns in a row in the same other language... */
    consecutiveTurns: number;
    /** ...each with at least this many words. Shorter turns ("yes", "ok") never count. */
    minWordsConsecutive: number;
}

export type SwitchReason = 'long_turn' | 'consecutive';

export interface TurnLanguage {
    estimate: LanguageEstimate;
    /** Language of the conversation after this turn. */
    language: string;
    switched: { from: string; to: string; reason: SwitchReason } | null;
    /** Another language one turn from a switch (a streak has started): its voice is worth opening. */
    candidate: string | null;
}

/**
 * Language of the conversation, with hysteresis: a caller turn in another language switches
 * only if it is long enough (`minWords`, clear `minMargin`) or if it is the `consecutiveTurns`-th
 * in a row. A short answer ("yes", "ok") or English words in an Italian sentence never switch.
 * Turns without function words ("ok", a name, a number) are neutral: they keep a streak alive.
 */
export class LanguageTracker {
    private readonly languages: readonly string[];
    private readonly cfg: LanguageSwitchConfig;
    private current: string;
    private streakLanguage: string | null = null;
    private streak = 0;

    constructor(languages: readonly string[], initial: string, cfg: LanguageSwitchConfig) {
        this.languages = languages;
        this.current = initial;
        this.cfg = cfg;
    }

    get language(): string {
        return this.current;
    }

    /** What `commit` would decide for this turn, without changing the state (speculative replies). */
    evaluate(text: string): TurnLanguage {
        return this.decide(text).result;
    }

    /** Decides on a confirmed caller turn and updates the state. */
    commit(text: string): TurnLanguage {
        const { result, streakLanguage, streak } = this.decide(text);
        this.current = result.language;
        this.streakLanguage = streakLanguage;
        this.streak = streak;
        return result;
    }

    private decide(text: string): { result: TurnLanguage; streakLanguage: string | null; streak: number } {
        const estimate = estimateLanguage(text, this.languages);
        const from = this.current;
        const keep = (streakLanguage: string | null, streak: number): { result: TurnLanguage; streakLanguage: string | null; streak: number } => ({
            result: { estimate, language: from, switched: null, candidate: streak > 0 ? streakLanguage : null },
            streakLanguage,
            streak,
        });
        const to = estimate.language;
        if (to === null) return keep(this.streakLanguage, this.streak);
        if (to === from) return keep(null, 0);
        const { minWords, minMargin, consecutiveTurns, minWordsConsecutive } = this.cfg;
        const switchTo = (reason: SwitchReason): { result: TurnLanguage; streakLanguage: null; streak: number } => ({
            result: { estimate, language: to, switched: { from, to, reason }, candidate: null },
            streakLanguage: null,
            streak: 0,
        });
        if (estimate.words >= minWords && estimate.margin >= minMargin) return switchTo('long_turn');
        if (estimate.words < minWordsConsecutive) return keep(this.streakLanguage, this.streak);
        const streak = (this.streakLanguage === to ? this.streak : 0) + 1;
        if (streak >= consecutiveTurns) return switchTo('consecutive');
        return keep(to, streak);
    }
}

/** Italian names of the languages, for the system prompt; unknown codes are shown as they are. */
const LANGUAGE_NAMES: Record<string, string> = {
    it: 'italiano', en: 'inglese', de: 'tedesco', fr: 'francese', es: 'spagnolo', pt: 'portoghese', nl: 'olandese',
    ar: 'arabo', zh: 'cinese', ja: 'giapponese', ko: 'coreano', ru: 'russo', hi: 'hindi', pl: 'polacco', ro: 'rumeno',
};

export function languageName(code: string): string {
    return LANGUAGE_NAMES[code] ?? code;
}
