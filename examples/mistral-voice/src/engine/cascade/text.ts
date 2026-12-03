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
