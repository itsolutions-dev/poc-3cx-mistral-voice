import { TCX_SAMPLE_RATE } from '../audio/pcm.ts';
import { createDownsampler } from '../audio/resampler.ts';
import { readWavFormat } from './checks.ts';

/**
 * Caller prompts of the multilingual preflight (phase 0c), generated with the REST speech
 * endpoint and converted to what the bot plays to 3CX: PCM 16-bit mono 8 kHz.
 * `voice` is a language key of `yarn make-prompts` (it = config voice, en = --en-voice).
 */
export interface PromptSpec {
    file: string;
    voice: 'it' | 'en';
    text: string;
    /** Language a correct transcription is in; what the caller means, not the loanwords. */
    language: 'it' | 'en';
}

export const MULTILINGUAL_PROMPTS: readonly PromptSpec[] = [
    { file: 'en-orari.wav', voice: 'en', language: 'en', text: 'Hello, could you tell me your opening hours tomorrow, please?' },
    { file: 'en-messaggio.wav', voice: 'en', language: 'en', text: "I'd like to leave a message for the sales office. Please call me back this afternoon." },
    { file: 'en-yes.wav', voice: 'en', language: 'en', text: 'Yes.' },
    { file: 'en-ok-thanks.wav', voice: 'en', language: 'en', text: 'Ok, thanks.' },
    { file: 'it-email.wav', voice: 'it', language: 'it', text: "Mi mandate una email con la password dell'home banking?" },
    { file: 'it-iban.wav', voice: 'it', language: 'it', text: 'Ho cambiato banca, vi devo comunicare il nuovo IBAN.' },
    { file: 'it-nome.wav', voice: 'it', language: 'it', text: "Buongiorno, sono John Smith, vorrei parlare con l'ufficio commerciale." },
];

/** Three customer-service sentences read by each voice, to judge a voice in English. */
export const VOICE_SAMPLE_TEXT = 'Good morning, thank you for calling IT Solutions. How can I help you today? '
    + 'Our offices are open Monday to Friday, from nine to one and from two thirty to six. '
    + "I'm sorry, the person you are looking for is not available right now. Can I take a message and have them call you back?";

/**
 * Samples of a WAV (16-bit integer or 32-bit float, mono, 8 kHz times an integer ratio),
 * resampled to 8 kHz 16-bit. Throws on anything else. Streamed WAV headers may carry a
 * placeholder size: the bytes actually received are used.
 */
export function wavToTcxSamples(bytes: Uint8Array): Int16Array {
    const fmt = readWavFormat(bytes);
    if (fmt === null) throw new Error('not a RIFF/WAVE buffer');
    if (fmt.channels !== 1) throw new Error(`expected mono, got ${fmt.channels} channels`);
    const ratio = fmt.sampleRate / TCX_SAMPLE_RATE;
    if (!Number.isInteger(ratio) || ratio < 1) throw new Error(`rate ${fmt.sampleRate} is not a multiple of ${TCX_SAMPLE_RATE}`);
    const view = new DataView(bytes.buffer, bytes.byteOffset + fmt.dataOffset, fmt.receivedDataBytes);
    let samples: Int16Array;
    if (fmt.audioFormat === 1 && fmt.bitsPerSample === 16) {
        samples = Int16Array.from({ length: Math.floor(fmt.receivedDataBytes / 2) }, (_, i) => view.getInt16(i * 2, true));
    } else if (fmt.audioFormat === 3 && fmt.bitsPerSample === 32) {
        samples = Int16Array.from({ length: Math.floor(fmt.receivedDataBytes / 4) }, (_, i) => {
            const v = view.getFloat32(i * 4, true);
            return Number.isFinite(v) ? Math.round(Math.max(-1, Math.min(1, v)) * 32767) : 0;
        });
    } else {
        throw new Error(`unsupported WAV format ${fmt.audioFormat}/${fmt.bitsPerSample} bit`);
    }
    return createDownsampler(ratio).process(samples);
}

/** Prompts joined with `gapMs` of digital silence between them (one stream, several turns). */
export function joinWithSilence(parts: readonly Int16Array[], gapMs: number): Int16Array {
    const gap = (TCX_SAMPLE_RATE * gapMs) / 1000;
    const total = parts.reduce((n, p) => n + p.length, 0) + gap * Math.max(0, parts.length - 1);
    const out = new Int16Array(total);
    let o = 0;
    parts.forEach((p, i) => {
        out.set(p, o);
        o += p.length + (i < parts.length - 1 ? gap : 0);
    });
    return out;
}
