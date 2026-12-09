import { describe, expect, it } from 'vitest';
import { openingState, parseRange, validateOpeningHours } from '../src/engine/cascade/opening-hours.ts';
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
