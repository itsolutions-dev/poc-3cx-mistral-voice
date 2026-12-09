import type { CascadeConfig, PhraseSet } from '../../config.ts';

/**
 * Built-in translations of the agent's fixed phrases, used when cascade.phrases has none for a
 * language. Italian is not here: its texts are the config fields themselves (idle.prompt, ...),
 * so an Italian call is unchanged.
 */
export const BUILTIN_PHRASES: Readonly<Record<string, PhraseSet>> = {
    en: {
        idlePrompt: 'Are you still there?',
        idleGoodbye: "I can't hear you anymore, so I'll end the call. Goodbye.",
        goodbye: 'Goodbye.',
        thanksReply: "You're welcome. Is there anything else I can help you with?",
        sttApology: "I'm sorry, I have a small technical problem. One moment, please.",
        sttResumed: "I'm back, sorry for the wait. Could you repeat that, please?",
        sttRepeat: "I'm sorry, I didn't catch that. Could you repeat it, please?",
        sttGoodbye: "I'm sorry, I have a technical problem right now and I can't hear you. Please call back in a few minutes. Goodbye.",
        // Matched as whole words anywhere in the caller's turn: "Thank you, bye." matches "bye".
        farewells: [
            'bye', 'goodbye', 'good bye', 'bye bye', 'have a nice day', 'have a good day', 'have a great day', 'have a good one',
            'have a nice evening', 'have a good evening', 'good night', 'see you', 'take care', "that's all", 'that is all',
            'nothing else', 'you can hang up',
        ],
    },
};

/** Fixed phrases of the agent that have an Italian text in the config (filler and farewells apart). */
export type PhraseKind = 'idlePrompt' | 'idleGoodbye' | 'goodbye' | 'thanksReply' | 'sttApology' | 'sttResumed' | 'sttRepeat' | 'sttGoodbye';

/** A fixed text and the language it is written in (it picks the voice). */
export interface Phrase {
    text: string;
    language: string;
}

/**
 * The phrase in `language`: cascade.phrases, else the built-in translation, else the Italian text
 * of the config, marked with the default language so that it is spoken with that voice.
 */
export function phraseFor(cascade: CascadeConfig, kind: PhraseKind, language: string): Phrase {
    const translated = cascade.phrases[language]?.[kind] ?? BUILTIN_PHRASES[language]?.[kind];
    if (translated !== undefined) return { text: translated, language };
    const base: Record<PhraseKind, string> = {
        idlePrompt: cascade.idle.prompt,
        idleGoodbye: cascade.idle.goodbye,
        goodbye: cascade.endCall.goodbye,
        thanksReply: cascade.endCall.thanksReply,
        sttApology: cascade.sttRecovery.apology,
        sttResumed: cascade.sttRecovery.resumed,
        sttRepeat: cascade.sttRecovery.repeat,
        sttGoodbye: cascade.sttRecovery.goodbye,
    };
    return { text: base[kind], language: cascade.languages.default };
}

/**
 * Phrases that make a caller's turn a farewell: endCall.farewells (Italian) plus those of every
 * other enabled language (cascade.phrases, else the built-in ones). All of them in any
 * conversation language: an English caller may say «arrivederci», an Italian one «ok, bye».
 * With one language this is endCall.farewells alone, as before.
 */
export function farewellsFor(cascade: CascadeConfig): string[] {
    const others = cascade.languages.enabled.filter((l) => l !== cascade.languages.default);
    const extra = others.flatMap((l) => cascade.phrases[l]?.farewells ?? BUILTIN_PHRASES[l]?.farewells ?? []);
    return [...new Set([...cascade.endCall.farewells, ...extra])];
}
