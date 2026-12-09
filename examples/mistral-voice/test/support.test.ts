import { describe, expect, it } from 'vitest';
import { parseConfig, requireSecret } from '../src/config.ts';
import { PocError } from '../src/errors.ts';
import { maskPhone, maskText } from '../src/log.ts';
import { BotEar, WaitTimeoutError } from '../src/loadtest/bot-ear.ts';
import { encodeWav, parseWav } from '../src/loadtest/wav.ts';
import { percentile } from '../src/metrics/stats.ts';

const minimalConfig = {
    pbxBase: 'https://pbx.example.com',
    agent: { appId: 123 },
    mistral: { instructions: 'Sei un assistente.', tts: { voiceId: 'voice-1' } },
};

describe('config', () => {
    it('applies defaults and normalises numeric app ids', () => {
        const cfg = parseConfig(minimalConfig);
        expect(cfg.agent.appId).toBe('123');
        expect(cfg.mistral.server).toBe('eu');
        expect(cfg.mistral.stt.language).toBe('it');
        expect(cfg.bridge.maxConcurrentCalls).toBe(25);
        expect(cfg.bridge.outputSilenceDbfs).toBe(-45);
        expect(cfg.bridge.dropSilentFrames).toBe(true);
        expect(cfg.bridge.localBargeInMuteMs).toBe(0);
        expect(cfg.vad.hangoverMs).toBe(300);
        expect(cfg.probe.welcomeMessage).toBe('Pronto.');
        expect(cfg.bot).toBeUndefined();
    });

    it('the cascade phone style asks not to offer more help after every reply', () => {
        const cfg = parseConfig(minimalConfig);
        expect(cfg.cascade.llm.phoneStyle).toMatch(/^Stai parlando al telefono: rispondi in frasi brevi/);
        expect(cfg.cascade.llm.phoneStyle).toContain('non offrire altro aiuto e non chiedere se ha bisogno di altro');
        expect(cfg.cascade.llm.phoneStyle).toContain('quando il cliente ti ringrazia o dice di aver finito');
        // A config.yaml value still replaces the default.
        expect(() => parseConfig({ ...minimalConfig, cascade: { llm: { openingHours: { weekly: { mon: ['18:00-09:00'] } } } } })).toThrow(/fine deve seguire/);
        expect(parseConfig({ ...minimalConfig, cascade: { llm: { openingHours: { weekly: { mon: ['09:00-13:00'] }, closedDates: ['2026-12-25'] } } } }).cascade.llm.openingHours?.weekly.mon).toEqual(['09:00-13:00']);
        const custom = parseConfig({ ...minimalConfig, cascade: { llm: { phoneStyle: 'Breve.' } } });
        expect(custom.cascade.llm.phoneStyle).toBe('Breve.');
    });

    it('accepts the global Mistral endpoint (EU has no /v1/audio/sessions route)', () => {
        const cfg = parseConfig({ ...minimalConfig, mistral: { ...minimalConfig.mistral, server: 'global' } });
        expect(cfg.mistral.server).toBe('global');
    });

    it('reports every invalid field with a typed error', () => {
        try {
            parseConfig({ ...minimalConfig, pbxBase: 'not-a-url', mistral: { instructions: '' } });
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(PocError);
            expect((err as PocError).code).toBe('config_invalid');
            expect((err as PocError).message).toMatch(/pbxBase/);
            expect((err as PocError).message).toMatch(/mistral\.tts/);
        }
    });

    it('reads secrets only from the environment', () => {
        expect(requireSecret('MISTRAL_API_KEY', { MISTRAL_API_KEY: 'k' })).toBe('k');
        expect(() => requireSecret('MISTRAL_API_KEY', { MISTRAL_API_KEY: ' ' })).toThrow(/MISTRAL_API_KEY/);
    });
});

describe('masking', () => {
    it('keeps only the last 3 digits of phone numbers and short extensions as is', () => {
        expect(maskPhone('+39 333 1234567')).toBe('***567');
        expect(maskPhone('101')).toBe('101');
        expect(maskPhone(null)).toBeUndefined();
        expect(maskText('ciao')).toBe('<4 chars>');
    });
});

describe('wav', () => {
    it('round-trips 8 kHz mono PCM', () => {
        const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
        expect([...parseWav(encodeWav(samples), 't.wav')]).toEqual([...samples]);
    });

    it('rejects other sample rates with a conversion hint', () => {
        expect(() => parseWav(encodeWav(new Int16Array(4), 16000), 't.wav')).toThrow(/sox/);
        expect(() => parseWav(Buffer.from('nope'), 't.wav')).toThrow(PocError);
    });
});

describe('percentile', () => {
    it('uses the nearest-rank method', () => {
        const v = [5, 1, 4, 2, 3, 6, 7, 8, 9, 10];
        expect(percentile(v, 50)).toBe(5);
        expect(percentile(v, 95)).toBe(10);
        expect(percentile([], 50)).toBeNull();
    });
});

describe('BotEar', () => {
    const loud = Int16Array.from({ length: 160 }, (_, i) => (i % 2 ? 9000 : -9000));
    const quiet = new Int16Array(160);
    const vad = { thresholdDbfs: -40, minSpeechMs: 40, hangoverMs: 100, frameMs: 20 };

    it('resolves speech start and silence waits from frames', async () => {
        const ear = new BotEar(vad);
        const signal = new AbortController().signal;
        const start = ear.waitForSpeechStart(0, 1000, signal);
        ear.onFrame(loud, 20);
        ear.onFrame(loud, 40);
        await expect(start).resolves.toMatchObject({ lastSpeechStartAt: 0, speaking: true });

        const silence = ear.waitForSilence(200, 1000, signal);
        for (let t = 60; t <= 260; t += 20) ear.onFrame(quiet, t);
        await expect(silence).resolves.toMatchObject({ speaking: false, lastVoicedAt: 40 });
    });

    it('times out and honours abort', async () => {
        const ear = new BotEar(vad);
        await expect(ear.waitForSpeechStart(0, 10, new AbortController().signal)).rejects.toBeInstanceOf(WaitTimeoutError);
        const ctrl = new AbortController();
        const pending = ear.waitForSpeechStart(0, 10_000, ctrl.signal);
        ctrl.abort(new Error('stop'));
        await expect(pending).rejects.toThrow('stop');
    });
});
