/**
 * Transcript comparison for turn taking. Voxtral often sends the final
 * punctuation after `turn.eager_end` (preflight 2026-12-03: 3 prompts out of 4),
 * so texts are compared on their words only.
 */

function words(text: string): string[] {
    return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w !== '');
}

export function countWords(text: string): number {
    return words(text).length;
}

/** Same words, ignoring case, punctuation and spacing. */
export function sameWords(a: string, b: string): boolean {
    const x = words(a);
    const y = words(b);
    return x.length === y.length && x.every((w, i) => w === y[i]);
}

/**
 * Characters up to the end of the first sentence (., !, ? or … followed by a space or
 * the end), or the whole text: what speech synthesis needs before its first audio.
 */
export function firstSentenceLength(text: string): number {
    const trimmed = text.trimStart();
    const m = /[.!?…](?=\s|$)/u.exec(trimmed);
    return m === null ? trimmed.trimEnd().length : m.index + 1;
}

/** A function name as the model wrote it, up to the first character a name cannot have. */
export function toolName(raw: string): string {
    return /^[a-zA-Z0-9_-]*/.exec(raw.trim())?.[0] ?? '';
}
