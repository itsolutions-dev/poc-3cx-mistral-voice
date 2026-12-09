import { describe, expect, it } from 'vitest';
import { calendar, easter, italianHolidays, openingState, parseRange, validateOpeningHours, weeklySummary } from '../src/engine/cascade/opening-hours.ts';
import type { OpeningHours } from '../src/engine/cascade/opening-hours.ts';

// DBE pilot test data: Mon-Fri 9-13 and 14:30-18, Saturday 9-12:30, Sunday closed.
const hours: OpeningHours = {
    weekly: {
        mon: ['09:00-13:00', '14:30-18:00'], tue: ['09:00-13:00', '14:30-18:00'], wed: ['09:00-13:00', '14:30-18:00'],
        thu: ['09:00-13:00', '14:30-18:00'], fri: ['09:00-13:00', '14:30-18:00'], sat: ['09:00-12:30'],
    },
    closedDates: ['2026-12-08', '2026-12-25'],
};
const TZ = 'Europe/Rome';
/** Italian local time in December (UTC+1). */
const at = (local: string): Date => new Date(`${local}:00+01:00`);

describe('opening state', () => {
    it('open: says until when, and the reopening after the pause', () => {
        expect(openingState(hours, at('2026-12-04T10:30'), TZ)).toBe('Orari di oggi: dalle 9:00 alle 13:00 e dalle 14:30 alle 18:00, chiusa dalle 13:00 alle 14:30. Adesso la filiale è aperta, fino alle 13:00, poi riapre alle 14:30.');
        expect(openingState(hours, at('2026-12-04T17:59'), TZ)).toBe('Orari di oggi: dalle 9:00 alle 13:00 e dalle 14:30 alle 18:00, chiusa dalle 13:00 alle 14:30. Adesso la filiale è aperta, fino alle 18:00.');
    });

    it('lunch pause and before opening', () => {
        expect(openingState(hours, at('2026-12-04T13:30'), TZ)).toContain('Adesso la filiale è chiusa per la pausa: riapre oggi alle 14:30.');
        expect(openingState(hours, at('2026-12-04T13:00'), TZ)).toContain('chiusa per la pausa');
        expect(openingState(hours, at('2026-12-04T08:15'), TZ)).toContain('Adesso la filiale è chiusa perché non ha ancora aperto: apre oggi alle 9:00.');
    });

    it('Saturday after closing (the case all models got wrong): closed, reopens Monday', () => {
        expect(openingState(hours, at('2026-12-05T13:15'), TZ)).toBe('Orari di oggi: dalle 9:00 alle 12:30. Adesso la filiale è chiusa: oggi ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.');
    });

    it('evening: reopens tomorrow; Sunday and holidays are closed days', () => {
        expect(openingState(hours, at('2026-12-03T19:00'), TZ)).toContain('Riapre domani, venerdì, alle 9:00.');
        expect(openingState(hours, at('2026-12-06T11:00'), TZ)).toBe('Oggi la filiale è chiusa. Adesso la filiale è chiusa. Riapre domani, lunedì, alle 9:00.');
        // Monday 7 evening: Tuesday 8 is a holiday, so Wednesday.
        expect(openingState(hours, at('2026-12-07T18:30'), TZ)).toContain('Riapre mercoledì 9 dicembre alle 9:00.');
        expect(openingState(hours, at('2026-12-08T10:00'), TZ)).toMatch(/^Oggi la filiale è chiusa\./);
    });

    it('uses the time zone of the branch, also across midnight UTC', () => {
        // 23:30 UTC on Friday is 00:30 on Saturday in Rome.
        expect(openingState(hours, new Date('2026-12-04T23:30:00Z'), TZ)).toContain('Orari di oggi: dalle 9:00 alle 12:30.');
        // Summer time (UTC+2): 07:30 UTC is 9:30 in Rome.
        expect(openingState(hours, new Date('2026-07-01T07:30:00Z'), TZ)).toContain('Adesso la filiale è aperta, fino alle 13:00');
    });

    it('rejects malformed ranges and dates', () => {
        expect(parseRange('9:00-13:00')).toEqual({ from: 540, to: 780 });
        expect(() => parseRange('13:00-9:00')).toThrow(/fine deve seguire/);
        expect(() => parseRange('9-13')).toThrow(/HH:MM-HH:MM/);
        expect(() => validateOpeningHours({ weekly: { mon: ['25:00-26:00'] } })).toThrow();
        expect(() => validateOpeningHours({ weekly: {}, closedDates: ['8/12/2026'] })).toThrow(/YYYY-MM-DD/);
    });
});

describe('holidays, closures and the weekly timetable', () => {
    const office: OpeningHours = {
        weekly: { mon: ['09:00-13:00', '14:00-18:00'], tue: ['09:00-13:00', '14:00-18:00'], wed: ['09:00-13:00', '14:00-18:00'], thu: ['09:00-13:00', '14:00-18:00'], fri: ['09:00-13:00', '14:00-18:00'] },
        holidays: 'it',
        closures: [{ from: '08-10', to: '08-21', reason: 'per ferie' }, { from: '2026-12-24', reason: 'per chiusura aziendale' }],
        subject: 'la sede',
    };

    it('computes Easter and the Italian national holidays, Easter Monday and San Francesco included', () => {
        expect(easter(2026)).toEqual([4, 5]);
        expect(easter(2027)).toEqual([3, 28]);
        expect(easter(2025)).toEqual([4, 20]);
        const h = italianHolidays(2026);
        expect(h.get('2026-04-06')).toBe('Lunedì dell\'Angelo');
        expect(h.get('2026-12-08')).toBe('Immacolata Concezione');
        expect(h.get('2026-10-04')).toContain('San Francesco');
        expect(italianHolidays(2025).has('2025-10-04')).toBe(false);
        expect(h.size).toBe(13);
    });

    it('a holiday on a working day is a closed day, with its name', () => {
        // Tuesday 8 December 2026.
        expect(openingState(office, at('2026-12-08T10:00'), TZ)).toBe('Oggi la sede è chiusa per la festività: Immacolata Concezione. Adesso la sede è chiusa. Riapre domani, mercoledì, alle 9:00.');
        // Easter Monday 2026, summer time.
        expect(openingState(office, new Date('2026-04-06T08:00:00Z'), TZ)).toContain('Oggi la sede è chiusa per la festività: Lunedì dell\'Angelo.');
    });

    it('business closures: a yearly range and a single day, with the reason', () => {
        expect(openingState(office, new Date('2026-08-12T08:00:00Z'), TZ)).toBe('Oggi la sede è chiusa per ferie. Adesso la sede è chiusa. Riapre lunedì 24 agosto alle 9:00.');
        expect(openingState(office, new Date('2027-08-20T08:00:00Z'), TZ)).toContain('chiusa per ferie');
        // Wednesday 23 December evening: 24 closed (business), 25 and 26 holidays, 27 Sunday.
        expect(openingState(office, at('2026-12-23T19:00'), TZ)).toContain('Riapre lunedì 28 dicembre alle 9:00.');
    });

    it('a yearly closure across the new year wraps around', () => {
        const winter: OpeningHours = { weekly: { mon: ['09:00-12:00'], tue: ['09:00-12:00'], wed: ['09:00-12:00'], thu: ['09:00-12:00'], fri: ['09:00-12:00'] }, closures: [{ from: '12-31', to: '01-02' }] };
        expect(openingState(winter, at('2026-12-31T10:00'), TZ)).toMatch(/^Oggi la filiale è chiusa\. /);
        expect(openingState(winter, at('2027-01-04T10:00'), TZ)).toContain('aperta');
    });

    it('lists the weekly timetable grouping equal days, and the next two weeks day by day', () => {
        expect(weeklySummary(office)).toBe('Orari settimanali: da lunedì a venerdì dalle 9:00 alle 13:00 e dalle 14:00 alle 18:00, chiusa dalle 13:00 alle 14:00; sabato e domenica chiusa. Chiusa nelle festività nazionali.');
        const cal = calendar(office, at('2026-12-20T10:00'), TZ);
        expect(cal).toMatch(/^Calendario dei prossimi 21 giorni, un giorno per riga; per una domanda su una data leggi la riga di quella data:\n- lunedì 21 dicembre \(domani\): APERTA dalle 9:00 alle 13:00 e dalle 14:00 alle 18:00\n/);
        const r28 = 'riapre lunedì 28 dicembre alle 9:00';
        expect(cal).toContain(`- giovedì 24 dicembre: CHIUSA tutto il giorno (per chiusura aziendale), ${r28}\n- venerdì 25 dicembre: CHIUSA tutto il giorno (per la festività: Natale), ${r28}\n- sabato 26 dicembre: CHIUSA tutto il giorno (per la festività: Santo Stefano), ${r28}\n- domenica 27 dicembre: CHIUSA tutto il giorno, ${r28}\n- lunedì 28 dicembre: APERTA dalle 9:00`);
        expect(cal).toContain('- venerdì 1 gennaio: CHIUSA tutto il giorno (per la festività: Capodanno), riapre lunedì 4 gennaio alle 9:00');
        expect(cal).toContain('- mercoledì 6 gennaio: CHIUSA tutto il giorno (per la festività: Epifania), riapre giovedì 7 gennaio alle 9:00');
        expect(cal).toContain('- domenica 10 gennaio: CHIUSA tutto il giorno, riapre lunedì 11 gennaio alle 9:00\n\nPeriodi, già raggruppati');
        expect(cal).toContain('\nChiusure oltre al fine settimana: da giovedì 24 a domenica 27 dicembre; da venerdì 1 a domenica 3 gennaio; mercoledì 6 gennaio.');
        expect(cal).toMatch(/\nGiorni di apertura: da lunedì 21 a mercoledì 23 dicembre; da lunedì 28 a giovedì 31 dicembre; lunedì 4 e martedì 5 gennaio; giovedì 7 e venerdì 8 gennaio\.$/);
        expect(cal.split('\n').filter((l) => l.startsWith('- ') && l.includes('APERTA')).every((l) => !l.includes('chiusa'))).toBe(true);
    });

    it('rejects malformed closures', () => {
        expect(() => validateOpeningHours({ weekly: {}, closures: [{ from: '10/08' }] })).toThrow(/MM-DD/);
        expect(() => validateOpeningHours({ weekly: {}, closures: [{ from: '08-10', to: '2026-08-21' }] })).toThrow(/stessa forma/);
        expect(() => validateOpeningHours({ weekly: {}, closures: [{ from: '2026-08-21', to: '2026-08-10' }] })).toThrow(/fine deve seguire/);
    });
});
