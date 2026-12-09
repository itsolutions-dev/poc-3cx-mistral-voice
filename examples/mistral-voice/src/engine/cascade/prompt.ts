import type { CascadeConfig } from '../../config.ts';

/** The pieces of the cascade system prompt, already resolved for one request. */
export interface SystemPromptParts {
    /** mistral.instructions. */
    instructions: string;
    phoneStyle: string;
    limits: string;
    /** Current date and time, with the time zone. */
    now: string;
    /** cascade.llm.openingHours: weekly summary and state now, then the day-by-day calendar ('' = none). */
    opening: { summary: string; calendar: string } | null;
    catalog: CascadeConfig['llm']['catalog'];
    /** Function rules (take_message, then the closing rule), placeholders already replaced. */
    rules: string[];
    /** The welcome message already spoken, if any. */
    welcome: string | null;
    /** More than one language enabled: the multilingual instruction and the conversation language. */
    language: { instruction: string; code: string; name: string } | null;
}

/**
 * The system prompt, in this order:
 * 1. instructions (mistral.instructions);
 * 2. phone style and limits;
 * 3. date, opening state and calendar;
 * 4. catalog;
 * 5. function and closing rules (take_message, end call);
 * 6. the welcome already spoken;
 * 7. last, with more than one language, the multilingual instruction and the conversation language.
 *
 * With more than one language, a sentence of the instructions that says to answer in Italian is
 * taken out (withoutItalianRule), so that it does not contradict the language line.
 */
export function systemPrompt(p: SystemPromptParts): string {
    const instructions = p.language === null ? p.instructions : withoutItalianRule(p.instructions);
    const opening = p.opening === null ? '' : ` ${p.opening.summary}${p.opening.calendar === '' ? '' : `\n\n${p.opening.calendar}`}`;
    const rules = p.rules.length === 0 ? '' : `\n\n${p.rules.join(' ')}`;
    const welcome = p.welcome === null ? '' : `\n\nHai già salutato il cliente dicendo: "${p.welcome}"`;
    const language = p.language === null
        ? ''
        : `\n\n${p.language.instruction}\nLingua della conversazione: ${p.language.name} (${p.language.code}). Rispondi in ${p.language.name}.`;
    return `${instructions}\n\n${p.phoneStyle} ${p.limits}\n\nData e ora attuali: ${p.now}.${opening}${catalogText(p.catalog)}${rules}${welcome}${language}`;
}

/** "Rispondi in italiano", "Parla sempre in italiano", with the optional words in between. */
const ITALIAN_RULE = String.raw`\b(Rispondi|Rispondere|Parla|Parlare)((?:\s+(?:sempre|solo|soltanto|e|unicamente))*)\s+in\s+(?:lingua\s+)?italiano`;

/**
 * Takes out of the instructions what says to answer in Italian (with the multilingual instruction
 * the language line decides): a sentence that says only that is removed; inside a longer sentence
 * only the words "in italiano" go («Rispondi in italiano, in modo cordiale» → «Rispondi in modo
 * cordiale»). Other mentions of Italian are left: the multilingual instruction says that the
 * language line prevails over them.
 */
export function withoutItalianRule(instructions: string): string {
    const whole = new RegExp(`(^|(?<=[.!?:]\\s*))\\s*${ITALIAN_RULE}\\s*[.!]`, 'gimu');
    const inline = new RegExp(`${ITALIAN_RULE}\\s*,?`, 'gimu');
    return instructions
        .replace(whole, '')
        .replace(inline, (_m: string, verb: string, extra: string) => `${verb}${extra}`)
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * cascade.llm.catalog in the system prompt: one line per category, and the rule to name only
 * these brands. Empty when not configured.
 */
export function catalogText(catalog: CascadeConfig['llm']['catalog']): string {
    if (catalog === undefined || catalog.length === 0) return '';
    const lines = catalog.map((c) => `- ${c.category}: ${c.brands.join(', ')}`).join('\n');
    return `\n\nProdotti e marchi che trattiamo, per categoria:\n${lines}\n`
        + 'Nomina solo questi marchi e prodotti. Ogni marchio vale solo per la sua categoria: se il cliente chiede un marchio per una categoria in cui non è elencato '
        + '(per esempio stampanti di un marchio che trattiamo solo per i computer), di\' che per quella categoria non lo trattiamo. '
        + 'Se il cliente chiede un marchio o un prodotto che non è nell\'elenco, di\' che non lo trattiamo e, se c\'è, proponi quello che trattiamo nella stessa categoria. '
        + 'Se chiede di un marchio dell\'elenco, parla solo di quello.';
}
