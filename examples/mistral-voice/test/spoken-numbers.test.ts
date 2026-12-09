import { describe, expect, it } from 'vitest';
import { SpeakableText, italianNumber, speakableNumbers } from '../src/engine/cascade/spoken-numbers.ts';
import { isFarewell } from '../src/engine/cascade/text.ts';

describe('italianNumber', () => {
    it('writes Italian number words with the usual elisions and accents', () => {
        const cases: [number, string][] = [
            [0, 'zero'], [1, 'uno'], [3, 'tre'], [13, 'tredici'], [17, 'diciassette'], [21, 'ventuno'], [23, 'ventitré'],
            [28, 'ventotto'], [86, 'ottantasei'], [100, 'cento'], [103, 'centotré'], [108, 'centootto'], [180, 'centottanta'],
            [365, 'trecentosessantacinque'], [999, 'novecentonovantanove'], [1000, 'mille'], [1001, 'milleuno'],
            [2026, 'duemilaventisei'], [21_000, 'ventunmila'], [1_000_000, 'un milione'], [2_500_000, 'due milioni e cinquecentomila'],
        ];
        for (const [n, words] of cases) expect(italianNumber(n), String(n)).toBe(words);
    });
});

describe('speakableNumbers', () => {
    it('writes the numbers the F2 phone test heard badly in words', () => {
        expect(speakableNumbers('Microsoft 365 e i firewall Fortinet.')).toBe('Microsoft trecentosessantacinque e i firewall Fortinet.');
        expect(speakableNumbers('Siamo in Via Roma 86, a Cremona.')).toBe('Siamo in Via Roma ottantasei, a Cremona.');
    });

    it('reads times, thousands, decimals and percentages', () => {
        expect(speakableNumbers('Dalle 9:00 alle 13:00 e dalle 14.30 alle 18.')).toBe('Dalle nove alle tredici e dalle quattordici e trenta alle diciotto.');
        expect(speakableNumbers('Costa 1.500 euro, sconto del 20% o 3,5 per mille.')).toBe('Costa millecinquecento euro, sconto del venti per cento o tre virgola cinque per mille.');
    });

    it('spells phone numbers, codes and postcodes digit by digit, groups apart', () => {
        expect(speakableNumbers('Mi richiami al 345 998 8776.')).toBe('Mi richiami al tre quattro cinque, nove nove otto, otto sette sette sei.');
        expect(speakableNumbers('Il numero è 0372 123456.')).toBe('Il numero è zero tre sette due, uno due tre quattro cinque sei.');
        expect(speakableNumbers('Chiami il +39 02 1234 5678.')).toBe('Chiami il più tre nove, zero due, uno due tre quattro, cinque sei sette otto.');
        expect(speakableNumbers('CAP 26100.')).toBe('CAP due sei uno zero zero.');
    });

    it('leaves digits joined to letters and text without digits as they are', () => {
        expect(speakableNumbers('Usiamo 3CX, assistenza H24 e B2B.')).toBe('Usiamo 3CX, assistenza H24 e B2B.');
        expect(speakableNumbers('Buongiorno, come posso aiutarla?')).toBe('Buongiorno, come posso aiutarla?');
    });
});

describe('SpeakableText', () => {
    it('joins numbers split between streamed pieces and gives back the same text', () => {
        const t = new SpeakableText();
        const pieces = ['Usiamo Microsoft 3', '65 e la H', '24, dalle 9', ':', '30 alle 13.', ' Chiami lo 03', '72 1234', '56.'];
        const out = pieces.map((p) => t.push(p)).join('') + t.end();
        expect(out).toBe('Usiamo Microsoft trecentosessantacinque e la H24, dalle nove e trenta alle tredici. Chiami lo zero tre sette due, uno due tre quattro cinque sei.');
    });

    it('holds nothing when a piece ends without digits or a short word', () => {
        const t = new SpeakableText();
        expect(t.push('Siamo aperti ')).toBe('Siamo aperti ');
        expect(t.push('tutti i giorni.')).toBe('tutti i giorni.');
        expect(t.end()).toBe('');
    });
});

describe('isFarewell', () => {
    const farewells = ['arrivederci', 'buona giornata', 'è tutto', "nient'altro"];
    it('finds a farewell phrase as whole words, ignoring case and punctuation', () => {
        expect(isFarewell('Perfetto, grazie mille. Arrivederci!', farewells)).toBe(true);
        expect(isFarewell('Ok, è tutto, grazie.', farewells)).toBe(true);
        expect(isFarewell("No, nient'altro.", farewells)).toBe(true);
        expect(isFarewell('Buona giornata a lei.', farewells)).toBe(true);
    });

    it('does not take a plain thanks for a farewell', () => {
        expect(isFarewell('Ah, ok, grazie.', farewells)).toBe(false);
        expect(isFarewell('È tuttora aperto?', farewells)).toBe(false);
    });
});
