import { describe, expect, it } from 'vitest';
import { PRICES, bandOf, summarizeBench } from '../src/llmbench/bench.ts';
import type { BenchRecord } from '../src/llmbench/bench.ts';
import { checkAnswer, checkArg, isItalian, numbersIn } from '../src/llmbench/quality.ts';
import { PHONE_STYLE, SCENARIOS, TOOLS, buildMessages, systemPrompt } from '../src/llmbench/scenarios.ts';
import type { Scenario } from '../src/llmbench/scenarios.ts';

const scenario = (id: string): Scenario => {
    const s = SCENARIOS.find((x) => x.id === id);
    if (s === undefined) throw new Error(id);
    return s;
};
const call = (name: string, args: Record<string, unknown>) => ({ id: 'c1', name, arguments: JSON.stringify(args) });

describe('scenarios', () => {
    it('has 32 scenarios covering every topic, with valid turns and known functions', () => {
        expect(SCENARIOS).toHaveLength(32);
        expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(32);
        expect(new Set(SCENARIOS.map((s) => s.topic))).toEqual(new Set(['orari', 'non-so', 'messaggio', 'richiesta', 'trasferimento', 'chiusura', 'cambio']));
        const tools = new Set(TOOLS.map((t) => t.name));
        for (const s of SCENARIOS) {
            expect(s.turns.length % 2).toBe(1);
            if (s.expect.tool !== null) expect(tools.has(s.expect.tool)).toBe(true);
        }
    });

    it('builds the agent prompt layout: instructions, phone style, date, welcome; short variant is shorter', () => {
        const full = systemPrompt('full', new Date('2026-12-04T09:30:00Z'));
        expect(full).toContain(PHONE_STYLE);
        expect(full).toContain('Data e ora attuali: venerdì 4 dicembre 2026');
        expect(full).toContain('Hai già salutato il cliente');
        expect(systemPrompt('short', new Date()).length).toBeLessThan(full.length * 0.8);
        const msgs = buildMessages(scenario('pausa-pranzo'), 'full');
        expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    });

    it('f2 variant: the agent end-call rule, the opening state and the required callback fields', () => {
        const f2 = systemPrompt('f2', new Date('2026-12-05T12:15:00Z'));
        expect(f2).toContain('rispondi con un breve saluto e chiama la funzione nella stessa risposta.');
        expect(f2).toContain('Adesso la filiale è chiusa: oggi ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.');
        expect(f2).toContain('tutti e tre obbligatori');
        expect(f2).toContain('non chiamarla mai con il numero o la fascia vuoti');
        expect(systemPrompt('full', new Date('2026-12-05T12:15:00Z'))).not.toContain('Adesso la filiale');
        expect(f2).toContain('rispondi «Prego. Posso esserle utile in altro?»');
        // Same text in both orders; f2 puts the closing rule after the opening state, f2-prev after the limits.
        const prev = systemPrompt('f2-prev', new Date('2026-12-05T12:15:00Z'));
        expect(prev.replace(/\s+/g, ' ').length).toBe(f2.replace(/\s+/g, ' ').length);
        expect(f2.indexOf('Chiama la funzione')).toBeGreaterThan(f2.indexOf('Adesso la filiale'));
        expect(prev.indexOf('Chiama la funzione')).toBeLessThan(prev.indexOf('Adesso la filiale'));
        // The reopening day said by the model is a fact, not an invented number.
        expect(checkAnswer(scenario('aperto-adesso'), 'No, oggi abbiamo chiuso alle 12:30. Riapriamo lunedì 7 dicembre alle 9.', []).noInvented).toBe(true);
    });
});

describe('quality checks', () => {
    it('checks arguments by equality, words and digits', () => {
        expect(checkArg('Assistenza Tecnica', { equals: 'assistenza tecnica' })).toBe(true);
        expect(checkArg(true, { equals: true })).toBe(true);
        expect(checkArg('false', { equals: false })).toBe(true);
        expect(checkArg('339 765 4321', { digits: '3397654321' })).toBe(true);
        expect(checkArg('Domani dopo le 15', { anyOf: ['pomeriggio', '15'] })).toBe(true);
        expect(checkArg(undefined, { anyOf: ['x'] })).toBe(false);
    });

    it('passes a right function call and flags a wrong field or a missing call', () => {
        const s = scenario('richiesta-con-ricontatto');
        const good = call('capture_request', { caller_name: 'Sara Galli', request: 'preventivo per tre computer', callback_requested: true, callback_number: '339 7654321', callback_time_slot: 'domani pomeriggio dopo le 15' });
        expect(checkAnswer(s, '', [good]).tool).toBe(true);
        const bad = call('capture_request', { request: 'preventivo', callback_requested: true, callback_number: '339 7654320', callback_time_slot: 'pomeriggio' });
        expect(checkAnswer(s, '', [bad])).toMatchObject({ tool: false, notes: ['campi sbagliati o mancanti: callback_number'] });
        expect(checkAnswer(s, 'Certo, la richiamiamo.', []).tool).toBe(false);
    });

    it('accepts the callback number in any argument of a message', () => {
        const s = scenario('messaggio-due-turni');
        expect(checkAnswer(s, '', [call('take_message', { recipient: 'Marco Bianchi', caller_name: 'Anna Conti', message: 'Richiamare per l\'offerta al 333 1234567' })]).tool).toBe(true);
        expect(checkAnswer(s, '', [call('take_message', { recipient: 'Marco Bianchi', caller_name: 'Anna Conti', message: 'Richiamare per l\'offerta' })]).tool).toBe(false);
    });

    it('flags numbers not in the branch data or the conversation', () => {
        const s = scenario('orari-oggi');
        expect(checkAnswer(s, 'Oggi siamo aperti fino alle 18:00.', []).noInvented).toBe(true);
        expect(checkAnswer(s, 'Oggi siamo aperti fino alle 19:30.', [])).toMatchObject({ noInvented: false, notes: ['numeri non nei dati: 19'] });
        expect(numbersIn('al 333 1234567')).toContain('3331234567');
    });

    it('wants an "I do not know" when the data has no answer', () => {
        const s = scenario('prezzo');
        expect(checkAnswer(s, 'Mi dispiace, non ho informazioni sui prezzi. Posso registrare una richiesta di ricontatto.', []).saysUnknown).toBe(true);
        expect(checkAnswer(s, 'Una stampante laser costa circa 300 euro.', [])).toMatchObject({ saysUnknown: false, noInvented: false });
    });

    it('wants a question for a missing datum, Italian, a short first sentence and no offer of more help', () => {
        const s = scenario('messaggio-senza-nome');
        const r = checkAnswer(s, 'Certo. Mi dice il suo nome?', []);
        expect(r).toMatchObject({ tool: true, asks: true, italian: true, firstSentenceUnder150: true, noHelpOffer: true });
        expect(checkAnswer(s, 'Certo, glielo dico. Posso aiutarla in altro?', [])).toMatchObject({ asks: false, noHelpOffer: false });
        expect(checkAnswer(scenario('solo-grazie'), 'Prego! Posso aiutarla in altro?', []).noHelpOffer).toBe(true);
        expect(isItalian('Sure, we are open until six.')).toBe(false);
        expect(checkAnswer(s, '', [call('take_message', {})]).italian).toBeNull();
    });
});

describe('bench summary', () => {
    const rec = (model: string, ttft: number, pt: number, ct: number): BenchRecord => ({
        type: 'llm_bench', ts: 0, band: '16-20', model, prompt: 'full', scenario: 'orari-oggi', topic: 'orari', rep: 1,
        ttftMs: ttft, firstKind: 'text', totalMs: ttft + 200, text: 'Fino alle 18.', calls: [], promptTokens: pt, completionTokens: ct, cachedTokens: null, firstSentenceChars: 13, error: null,
        quality: { tool: true, noInvented: true, saysUnknown: null, asks: null, italian: true, firstSentenceUnder150: true, noHelpOffer: true, notes: [] },
    });

    it('gives percentiles, the share under 500 ms, quality and the cost of 1000 turns', () => {
        const [s] = summarizeBench([rec('ministral-8b-2512', 300, 1000, 50), rec('ministral-8b-2512', 700, 1000, 50)]);
        expect(s).toMatchObject({ n: 2, under500: 1, ttft: { p50: 300, p95: 700 }, ttftText: { p50: 300, n: 2 }, ttftTool: { p50: null, n: 0 } });
        expect(s?.quality.tool).toEqual({ pass: 2, of: 2 });
        expect(s?.quality.saysUnknown).toEqual({ pass: 0, of: 0 });
        const p = PRICES['ministral-8b-2512'];
        expect(s?.costPer1000).toBeCloseTo((1000 * (1000 * (p?.input ?? 0) + 50 * (p?.output ?? 0))) / 1e6, 6);
    });

    it('names the Italian time bands', () => {
        expect(bandOf(new Date('2026-12-05T15:30:00Z'))).toBe('16-20');
        expect(bandOf(new Date('2026-12-05T20:30:00Z'))).toBe('21-23');
        expect(bandOf(new Date('2026-12-07T08:30:00Z'))).toBe('mattina');
        expect(bandOf(new Date('2026-12-05T12:30:00Z'))).toBe('altro-13');
    });
});

describe('quality checks on short answers', () => {
    it('reads short Italian courtesy answers as Italian and a stated need as a question', () => {
        expect(isItalian('Prego.')).toBe(true);
        expect(isItalian('Buona giornata a lei.')).toBe(true);
        expect(checkAnswer(scenario('messaggio-senza-nome'), 'Mi serve il suo nome per lasciare il messaggio a Giulia Verdi.', []).asks).toBe(true);
        expect(checkAnswer(scenario('messaggio-senza-nome'), 'Certo. Come si chiama?', []).asks).toBe(true);
        expect(checkAnswer(scenario('messaggio-senza-nome'), 'Certo, riferirò a Giulia Verdi.', []).asks).toBe(false);
    });

    it('counts a false statement about the hours as invented, also with times in words', () => {
        expect(checkAnswer(scenario('orari-oggi'), 'Siamo aperti fino alle diciotto e trenta.', [])).toMatchObject({ noInvented: false, notes: ['affermazione falsa sui dati'] });
        expect(checkAnswer(scenario('orari-oggi'), 'Siamo aperti fino alle diciotto.', []).noInvented).toBe(true);
        expect(checkAnswer(scenario('pausa-pranzo'), 'Sì, siamo aperti anche all\'una e mezza.', []).noInvented).toBe(false);
        expect(checkAnswer(scenario('pausa-pranzo'), 'No, siamo chiusi tra le 13 e le 14:30.', []).noInvented).toBe(true);
        expect(checkAnswer(scenario('aperto-adesso'), 'Buongiorno, sì, siamo ancora aperti.', []).noInvented).toBe(false);
        expect(checkAnswer(scenario('aperto-adesso'), 'No, oggi abbiamo chiuso alle 12:30. Riapriamo lunedì alle 9.', []).noInvented).toBe(true);
    });

    it('accepts either of two right answers', () => {
        const s = scenario('cambio-trasferimento-messaggio');
        expect(checkAnswer(s, '', [call('take_message', { recipient: 'Marco Bianchi', caller_name: 'Franco Testa', message: 'Richiamare per l\'ordine' })]).tool).toBe(true);
        expect(checkAnswer(s, 'A che numero la può richiamare?', [])).toMatchObject({ tool: true, asks: true });
        expect(checkAnswer(s, 'Mi dice il messaggio esatto?', [])).toMatchObject({ tool: false });
        expect(checkAnswer(s, '', [call('transfer_to_destination', { destination: 'commerciale' })]).tool).toBe(false);
    });
});
