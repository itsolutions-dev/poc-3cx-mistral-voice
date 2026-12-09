import { describe, expect, it } from 'vitest';
import { LanguageTracker, estimateLanguage, languageName } from '../src/engine/cascade/language.ts';
import { encodeWav } from '../src/loadtest/wav.ts';
import { joinWithSilence, wavToTcxSamples } from '../src/preflight/prompts.ts';

const SWITCH = { minWords: 4, minMargin: 2, consecutiveTurns: 2, minWordsConsecutive: 2 };

describe('estimateLanguage', () => {
    it('keeps Italian sentences with English words Italian', () => {
        for (const text of [
            "Mi mandate una email con la password dell'home banking?",
            'Ho cambiato banca, vi devo comunicare il nuovo IBAN.',
            "Buongiorno, sono John Smith, vorrei parlare con l'ufficio commerciale.",
            'Il link del meeting su Teams non funziona.',
        ]) {
            expect(estimateLanguage(text).language, text).toBe('it');
        }
    });

    it('recognizes English questions and messages', () => {
        expect(estimateLanguage('Hello, could you tell me your opening hours tomorrow, please?')).toMatchObject({ language: 'en', words: 10 });
        expect(estimateLanguage("I'd like to leave a message for the sales office.").language).toBe('en');
    });

    it('leaves undecided what has no function words', () => {
        expect(estimateLanguage('Ok.').language).toBeNull();
        expect(estimateLanguage('John Smith').language).toBeNull();
        expect(estimateLanguage('3 4 7 1 2 9').language).toBeNull();
        expect(estimateLanguage('').words).toBe(0);
    });

    it('never picks a language without a word list', () => {
        expect(estimateLanguage('Guten Tag, ich möchte', ['it', 'de']).language).toBeNull();
    });

    it('names languages in Italian for the prompt', () => {
        expect(languageName('en')).toBe('inglese');
        expect(languageName('xx')).toBe('xx');
    });
});

describe('LanguageTracker (language switch with hysteresis)', () => {
    it('switches at once on one long turn in the other language', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        const r = t.commit('Hello, could you tell me your opening hours tomorrow, please?');
        expect(r.switched).toEqual({ from: 'it', to: 'en', reason: 'long_turn' });
        expect(t.language).toBe('en');
    });

    it('does not switch for English words in Italian sentences', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        for (const text of ["Mi mandate una email con la password dell'home banking?", 'Il mio IBAN è cambiato.', 'Sì, ok, va bene.']) {
            expect(t.commit(text).switched).toBeNull();
        }
        expect(t.language).toBe('it');
    });

    it('does not switch for one short answer ("yes", "ok, thanks")', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        expect(t.commit('Yes.')).toMatchObject({ switched: null, candidate: null });
        expect(t.commit('Ok, thanks.')).toMatchObject({ switched: null, candidate: 'en' });
        expect(t.commit('Perfetto, grazie mille per il suo aiuto.').candidate).toBeNull();
        expect(t.commit('Ok, thanks.').switched).toBeNull();
        expect(t.language).toBe('it');
    });

    it('switches on two short turns in a row in the other language; a neutral turn in between keeps the streak', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        expect(t.commit('Thank you.').candidate).toBe('en');
        expect(t.commit('Ok.').candidate).toBe('en'); // no function words: neutral
        expect(t.commit('Yes, please.').switched).toEqual({ from: 'it', to: 'en', reason: 'consecutive' });
    });

    it('evaluates without changing the state (speculative replies)', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        expect(t.evaluate('Thank you.').candidate).toBe('en');
        expect(t.evaluate('Thank you.').candidate).toBe('en');
        expect(t.commit('Thank you.').switched).toBeNull();
        expect(t.evaluate('Yes, please.').language).toBe('en');
        expect(t.language).toBe('it');
    });

    it('comes back to Italian with the same rule', () => {
        const t = new LanguageTracker(['it', 'en'], 'it', SWITCH);
        t.commit('Hello, do you speak English?');
        expect(t.language).toBe('en');
        expect(t.commit('Grazie.').switched).toBeNull();
        expect(t.commit('Allora parlo in italiano, mi scusi.').switched).toEqual({ from: 'en', to: 'it', reason: 'long_turn' });
    });

    it('stays put with one language', () => {
        const t = new LanguageTracker(['it'], 'it', SWITCH);
        expect(t.commit('Hello, could you tell me your opening hours tomorrow, please?').switched).toBeNull();
        expect(t.language).toBe('it');
    });
});

describe('preflight prompts', () => {
    it('converts a 24 kHz 16-bit WAV to 8 kHz', () => {
        const tone = Int16Array.from({ length: 2400 }, (_, i) => Math.round(Math.sin((2 * Math.PI * i) / 60) * 8000));
        const out = wavToTcxSamples(encodeWav(tone, 24_000));
        expect(out.length).toBe(800);
    });

    it('converts a 24 kHz float32 WAV to 8 kHz and refuses other formats', () => {
        const n = 2400;
        const buf = Buffer.alloc(44 + n * 4);
        buf.write('RIFF', 0, 'ascii');
        buf.writeUInt32LE(36 + n * 4, 4);
        buf.write('WAVEfmt ', 8, 'ascii');
        buf.writeUInt32LE(16, 16);
        buf.writeUInt16LE(3, 20);
        buf.writeUInt16LE(1, 22);
        buf.writeUInt32LE(24_000, 24);
        buf.writeUInt32LE(96_000, 28);
        buf.writeUInt16LE(4, 32);
        buf.writeUInt16LE(32, 34);
        buf.write('data', 36, 'ascii');
        buf.writeUInt32LE(n * 4, 40);
        for (let i = 0; i < n; i++) buf.writeFloatLE(0.25 * Math.sin((2 * Math.PI * i) / 60), 44 + i * 4);
        const out = wavToTcxSamples(buf);
        expect(out.length).toBe(800);
        expect(Math.max(...out.subarray(200))).toBeGreaterThan(6000);
        expect(() => wavToTcxSamples(encodeWav(new Int16Array(10), 22_050))).toThrow(/multiple/);
    });

    it('joins prompts with silence between them', () => {
        const out = joinWithSilence([Int16Array.from([1, 1]), Int16Array.from([2])], 1);
        expect(Array.from(out)).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2]);
    });
});
