import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createMistralClient } from '../bridge/mistral-session.ts';
import { loadConfig, requireSecret } from '../config.ts';
import { cascadeModels } from '../engine/cascade/mistral-adapters.ts';
import { errorMessage } from '../errors.ts';
import { encodeWav, readWav } from '../loadtest/wav.ts';
import { restSpeechWav } from './live.ts';
import { MULTILINGUAL_PROMPTS, VOICE_SAMPLE_TEXT, joinWithSilence, wavToTcxSamples } from './prompts.ts';

const USAGE = 'Usage: yarn make-prompts [--en-voice <voice id>] [--samples name=id,name=id] [--only prompts,samples]';

/** Preset voices (GET /v2/audio/voices on eu, 2026-12-05). */
const JAMES = '01a14675-dc30-778a-8d01-b5dead5a522a';
const DEFAULT_SAMPLES = 'Margaret=01a0f6db-3084-701a-b61c-b6b755947e7f,Hugo=01a14675-dc1f-7473-9675-43fb05d7d230';
/** Silence between the parts of a joined prompt: longer than the 500 ms that ends a turn. */
const JOIN_GAP_MS = 1500;

/**
 * Generates the multilingual preflight prompts (prompts/*.wav, PCM 16-bit mono 8 kHz) with the
 * REST speech endpoint, and the voice samples to listen to (recordings/voices-0c/, not in git).
 * Billed: about 350 characters for the prompts, about 330 per sample voice.
 */
async function main(): Promise<void> {
    const { values } = parseArgs({ options: { 'en-voice': { type: 'string' }, samples: { type: 'string' }, only: { type: 'string' }, help: { type: 'boolean' } } });
    if (values.help) {
        console.log(USAGE);
        return;
    }
    const only = new Set((values.only ?? 'prompts,samples').split(','));
    const config = loadConfig();
    const mistral = createMistralClient(requireSecret('MISTRAL_API_KEY'), config.mistral.server);
    const model = cascadeModels(config).tts;
    const voices = { it: config.mistral.tts.voiceId, en: values['en-voice'] ?? JAMES };
    const promptsDir = resolve(process.cwd(), config.bot?.promptsDir ?? './prompts');
    let chars = 0;

    if (only.has('prompts')) {
        for (const p of MULTILINGUAL_PROMPTS) {
            const wav = await restSpeechWav(mistral, model, voices[p.voice], p.text);
            chars += p.text.length;
            const samples = wavToTcxSamples(wav);
            writeFileSync(resolve(promptsDir, p.file), encodeWav(samples));
            console.log(`${p.file}: ${p.text.length} chars, ${Math.round(samples.length / 8)} ms`);
        }
        // Several turns in one stream, to see whether the detected language follows the speech.
        const read = (f: string): Int16Array => readWav(resolve(promptsDir, f));
        const joined: [string, string[]][] = [
            ['seq-it.wav', ['orari.wav', 'indirizzo.wav']],
            ['seq-en.wav', ['en-orari.wav', 'en-messaggio.wav']],
            ['seq-it-en-it.wav', ['orari.wav', 'en-orari.wav', 'it-email.wav']],
        ];
        for (const [file, parts] of joined) {
            if (!parts.every((f) => existsSync(resolve(promptsDir, f)))) {
                console.log(`${file}: skipped, missing one of ${parts.join(', ')}`);
                continue;
            }
            writeFileSync(resolve(promptsDir, file), encodeWav(joinWithSilence(parts.map(read), JOIN_GAP_MS)));
            console.log(`${file}: ${parts.join(' + ')}`);
        }
    }

    if (only.has('samples')) {
        const dir = resolve(process.cwd(), 'recordings', 'voices-0c');
        mkdirSync(dir, { recursive: true });
        const list = `Lorenzo=${voices.it},${values.samples ?? DEFAULT_SAMPLES}`;
        for (const entry of list.split(',')) {
            const [name, id] = entry.split('=');
            if (name === undefined || id === undefined) throw new Error(`--samples: "${entry}" is not name=id`);
            const wav = await restSpeechWav(mistral, model, id, VOICE_SAMPLE_TEXT);
            chars += VOICE_SAMPLE_TEXT.length;
            writeFileSync(resolve(dir, `${name}-en.wav`), wav);
            writeFileSync(resolve(dir, `${name}-en-8k.wav`), encodeWav(wavToTcxSamples(wav)));
            console.log(`${name}: ${dir}`);
        }
    }
    console.log(`characters synthesized: ${chars}`);
}

main().catch((err: unknown) => {
    console.error('Fatal error:', errorMessage(err));
    console.error(USAGE);
    process.exit(1);
});
