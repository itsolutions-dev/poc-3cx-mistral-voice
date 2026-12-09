import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import { z } from 'zod';
import { WEEKDAYS, validateOpeningHours } from './engine/cascade/opening-hours.ts';
import type { Weekday } from './engine/cascade/opening-hours.ts';
import { PocError } from './errors.ts';

/**
 * Configuration: non-secret settings come from YAML, secrets only from
 * environment variables (never from the file).
 */

const appSchema = z.object({
    // YAML parses numeric client IDs as numbers; the SDK compares DNs with ===.
    appId: z.union([z.string(), z.number()]).transform(String),
});

const vadSchema = z.object({
    thresholdDbfs: z.number().max(0).default(-45),
    minSpeechMs: z.number().int().positive().default(100),
    hangoverMs: z.number().int().positive().default(300),
});

const sampleRateSchema = z.union([z.literal(8000), z.literal(16000), z.literal(24000), z.literal(48000)]);

/** Cascade engine: realtime transcription + chat completions + realtime speech, orchestrated by the bridge. */
function validTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat('it-IT', { timeZone });
        return true;
    } catch {
        return false;
    }
}

/** cascade.llm.phoneStyle default (also used by llm-bench). */
export const PHONE_STYLE = 'Stai parlando al telefono: rispondi in frasi brevi e in testo semplice, senza elenchi, markdown, emoji o abbreviazioni. '
    + 'Di solito bastano una o due frasi, al massimo tre, salvo quando le istruzioni chiedono altro. '
    + 'Se la risposta completa sarebbe più lunga (per esempio un elenco di servizi), dai una sintesi in due o tre frasi e chiedi su cosa vuole sapere di più. '
    + 'Parla dell\'azienda in prima persona plurale («facciamo», «siamo», «offriamo»), anche quando il cliente le dà del voi («fate», «siete»). '
    + 'Rispondi solo a quello che il cliente chiede e fermati: non offrire altro aiuto e non chiedere se ha bisogno di altro '
    + '(niente frasi come «se ha bisogno di altro chieda pure» o «posso aiutarla in altro?»), anche se lo hai fatto prima. '
    + 'Puoi chiederlo una sola volta, quando il cliente ti ringrazia o dice di aver finito.';

/**
 * cascade.endCall.prompt default; `{name}` is the function name. F2 phone test (2026-12-09): with
 * "Un semplice «grazie» non chiude la telefonata" both models still hung up on "Ah, ok, grazie."
 * (Small 1 of 4, Ministral 14B 4 of 4): the rule now says what to answer instead, word for word
 * (with "chiedi se può esserti utile in altro" Small said "Può esserti utile in altro?").
 */
export const END_CALL_PROMPT = 'Chiama la funzione {name} solo quando il cliente si congeda (per esempio «arrivederci», «buona giornata», «a posto così», «è tutto»): rispondi con un breve saluto e chiama la funzione nella stessa risposta. '
    + 'Se il cliente dice solo «grazie», «ok» o «perfetto», senza congedarsi, la telefonata non è finita: non chiamare {name}, rispondi «{thanks}».';

/** cascade.endCall.thanksReply default: the answer to a plain "grazie" ({thanks} in the end-call prompt). */
export const THANKS_REPLY = 'Prego. Posso esserle utile in altro?';

/** cascade.endCall.prompt with its placeholders: `{name}` the function, `{thanks}` the answer to a plain thanks. */
export function endCallPrompt(prompt: string, name: string, thanks: string): string {
    return prompt.replaceAll('{name}', name).replaceAll('{thanks}', thanks);
}

/**
 * cascade.takeMessage.prompt default ({name}: the function). F2 rules (llm-bench variant f2, user's
 * decision of 5 December): a message needs no phone number; a callback needs name, number and time
 * slot, and the function is never called with them empty.
 */
export const TAKE_MESSAGE_PROMPT = 'Quando il cliente vuole lasciare un messaggio o essere richiamato, chiama la funzione {name}. '
    + 'Servono il nome del cliente e il messaggio: chiedi quello che manca prima di chiamarla. '
    + 'Per un messaggio il numero di telefono è facoltativo: mettilo se il cliente lo dà, ma non chiederlo. '
    + 'Se il cliente vuole essere richiamato servono anche il numero di telefono e la fascia oraria, tutti e due obbligatori: '
    + 'chiedi quello che manca prima di chiamarla, e non chiamarla mai con il numero o la fascia vuoti o inventati.';

/**
 * cascade.endCall.farewells default: words of a caller who is leaving. Without one in the caller's
 * last turn, a hang-up asked by the model waits longer (unconfirmedWaitMs) for the caller to go on.
 */
export const FAREWELLS = [
    'arrivederci', 'arrivederla', 'buona giornata', 'buona serata', 'buona sera', 'buonasera', 'buona notte', 'buonanotte', 'buon lavoro',
    'buon pomeriggio', 'buona domenica', 'buon fine settimana', 'buon weekend', 'ciao', 'a presto', 'alla prossima', 'a posto così',
    'apposto così', 'è tutto', 'nient\'altro', 'niente altro', 'basta così', 'la saluto', 'saluti', 'può chiudere', 'chiudo',
];

/** cascade.sttRecovery texts. */
export const STT_RECOVERY = {
    apology: 'Mi scusi, ho un piccolo problema tecnico. Un attimo, per favore.',
    resumed: 'Eccomi, mi scusi per l\'attesa. Può ripetere, per favore?',
    repeat: 'Mi scusi, non ho sentito bene. Può ripetere, per favore?',
    goodbye: 'Mi scusi, in questo momento ho un problema tecnico e non riesco a sentirla. La preghiamo di richiamare tra qualche minuto. Arrivederci.',
} as const;

/** One language of cascade.phrases. */
const phraseSetSchema = z.object({
    idlePrompt: z.string().min(1).optional(),
    idleGoodbye: z.string().min(1).optional(),
    goodbye: z.string().min(1).optional(),
    filler: z.string().min(1).optional(),
    thanksReply: z.string().min(1).optional(),
    sttApology: z.string().min(1).optional(),
    sttResumed: z.string().min(1).optional(),
    sttRepeat: z.string().min(1).optional(),
    sttGoodbye: z.string().min(1).optional(),
    farewells: z.array(z.string().min(1)).optional(),
});

export type PhraseSet = z.infer<typeof phraseSetSchema>;

const openingHoursSchema = z.object({
    weekly: z.object(Object.fromEntries(WEEKDAYS.map((d) => [d, z.array(z.string()).optional()])) as Record<Weekday, z.ZodOptional<z.ZodArray<z.ZodString>>>),
    closedDates: z.array(z.string()).optional(),
    /** it: closed on the Italian national holidays (Easter Monday included); local patron saints go in closures. */
    holidays: z.enum(['it', 'none']).optional(),
    /** Closures decided by the business: from/to "YYYY-MM-DD", or "MM-DD" for every year; reason said to the caller. */
    closures: z.array(z.object({ from: z.string(), to: z.string().optional(), reason: z.string().min(1).optional() })).optional(),
    /** Feminine singular noun used in the sentences: «la filiale» (default), «la sede». */
    subject: z.string().min(1).optional(),
}).superRefine((hours, ctx) => {
    try {
        validateOpeningHours(hours);
    } catch (err) {
        ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
    }
});

const cascadeSchema = z.object({
    stt: z.object({
        model: z.string().min(1).default('voxtral-mini-transcribe-realtime-3'),
        /** Rate sent to transcription; caller audio is 8 kHz and is upsampled (8000 = sent as is). */
        sampleRate: sampleRateSchema.default(16000),
        /**
         * Transcription streaming delay (documented range 80-2400 ms): lower is faster, less accurate.
         * 160: phase 0b tuning (160 better than 240, 120 not) and F2 phone test (2026-12-09, config A,
         * kept over 80 ms with "ready" thresholds, which was not faster end to end and cut a dictated number).
         */
        targetStreamingDelayMs: z.number().int().min(80).max(2400).default(160),
        /** Turn detection thresholds; omitted fields keep the provider defaults. */
        turnDetection: z.object({
            startThreshold: z.number().min(0).max(1).optional(),
            eagerEndThreshold: z.number().min(0).max(1).optional(),
            endThreshold: z.number().min(0).max(1).optional(),
            minSilenceMs: z.number().int().positive().optional(),
            endTimeoutMs: z.number().int().positive().optional(),
        }).prefault({}),
        /**
         * Words and phrases the transcription should prefer (sector terms, product and company names),
         * sent with the session before the first audio. F2 fix check call 2: "medico" heard instead of
         * "tecnico". Keep it short: the entries share the model's context window with the audio, and a
         * list over the limit makes the session fail (Mistral, Voxtral 3 migration guide). Empty = not sent.
         */
        contextBias: z.array(z.string().min(1).max(100)).max(100).default([]),
    }).prefault({}),
    /** eager_end: start the LLM on the eager end (speech waits for the confirmed end); end: wait for the end. */
    startOn: z.enum(['eager_end', 'end']).default('eager_end'),
    /**
     * Speculative synthesis (with startOn eager_end): an answer started on the eager end is
     * also synthesized before the turn is confirmed. Its audio is held and played as soon as
     * the turn is confirmed; if the answer is discarded, so is its audio (a generation in
     * progress cannot be cancelled: the speech connection is reopened). Functions still run
     * only after the confirmation. Off by default: it costs the characters of discarded answers.
     */
    speculativeTts: z.boolean().default(false),
    /** After `turn.end`, wait this long for transcript words that lag the turn events (50: phase 0b tuning, F2 config A). */
    endSettleMs: z.number().int().min(0).default(50),
    llm: z.object({
        /** Defaults to mistral.llmModel, then mistral-small-2603 (pinned: F2 config A; -latest can change under us). */
        model: z.string().min(1).optional(),
        temperature: z.number().min(0).max(1.5).default(0.3),
        maxTokens: z.number().int().positive().default(300),
        /**
         * Appended to mistral.instructions: the reply is spoken, not read. The rest stops the model
         * from ending every reply with an offer of more help (heard on the calls of 2026-12-04; the
         * managed engine, without these rules, did not do it). "Only if the caller seems to have
         * finished" was not enough: on call S1 of 2026-12-04 evening the model still offered help
         * at every answer. The exception is now an explicit event (thanks, goodbye).
         * The first person plural: on the F2 calls Small answered "Fate orario continuato" twice, taking the
         * verb of the question. The length rule: F2 phone test, the answer to "Che servizi offrite alle aziende?" took
         * 166-792 characters (up to 53 s of voice). It gives way to explicit instructions (the test
         * prompt asks for four or five sentences on a detailed description, for the barge-in test).
         */
        phoneStyle: z.string().default(PHONE_STYLE),
        /**
         * Appended after phoneStyle: what the agent cannot do. Without it the model promised a
         * female assistant and then answered with the same voice as "Lisa" (call of 2026-12-03).
         */
        limits: z.string().default("Sei l'unico assistente di questa chiamata e la tua voce non si può cambiare: non puoi passare la chiamata ad altri assistenti o operatori, cambiare voce o nome, né fare cose per cui non hai una funzione. Se te lo chiedono, spiega con gentilezza che non è possibile e offri il tuo aiuto."),
        /** Time zone of the date and time written in the system prompt at each request. */
        timeZone: z.string().refine(validTimeZone, 'unknown time zone').default('Europe/Rome'),
        /**
         * Branch opening hours: when set, the system prompt also says whether the branch is open
         * now and when it reopens, computed at each request (E2: no chat model compared the time
         * with the hours reliably). Absent: nothing is added.
         */
        openingHours: openingHoursSchema.optional(),
        /**
         * Products and brands the business works with, by category. When set, the system prompt lists
         * them and asks the model to name only these (F2 fix check call 3: asked about Fortinet, the
         * agent also talked about Palo Alto). Absent: nothing is added.
         */
        catalog: z.array(z.object({
            category: z.string().min(1),
            brands: z.array(z.string().min(1)).min(1),
        })).optional(),
        /** Conversation messages kept (system prompt excluded). */
        maxHistoryMessages: z.number().int().positive().default(24),
    }).prefault({}),
    tts: z.object({
        /** Defaults to mistral.tts.model. */
        model: z.string().min(1).optional(),
        /** Rate of the raw PCM (float32) returned by the realtime speech endpoint. */
        sampleRate: sampleRateSchema.default(24000),
        streamingMode: z.enum(['responsive', 'long_form']).default('responsive'),
        /**
         * Numbers written in words before the synthesis ("365" -> "trecentosessantacinque", phone
         * numbers digit by digit): F2 phone test, Voxtral read "365" as "tre sessantacinque".
         */
        spokenNumbers: z.boolean().default(true),
        /**
         * A long reply is spoken as several generations, each closed at the first sentence end after
         * this many characters (about two or three sentences). F2 phone test: in 3 of 6 replies longer
         * than 35 s the voice faded by 8-10 dB from start to end. 0 = one generation per reply.
         */
        chunkChars: z.number().int().min(0).default(220),
        /**
         * Voice per conversation language (cascade.languages), e.g. { en: <voice id> }. A language
         * without an entry uses mistral.tts.voiceId. The voice changes between two replies, never
         * in the middle of one: the speech connection is reopened with the new voice.
         */
        voices: z.record(z.string(), z.string().min(1)).default({}),
    }).prefault({}),
    /**
     * Barge-in while the agent speaks: the speech is paused at once and cancelled only when
     * the transcription confirms it with words; otherwise it resumes where it stopped.
     */
    bargeIn: z.object({
        /** Words needed to cancel an answer the caller was hearing (1 word, e.g. "sì", is not an interruption). */
        minWords: z.number().int().min(1).default(2),
        /** With no turn from the transcription (only the local VAD heard something), resume after this long. */
        resumeAfterMs: z.number().int().min(0).default(1500),
    }).prefault({}),
    /**
     * Records each transcription event as `stt_trace` (kind and length, never the text),
     * to study turn taking on real calls.
     */
    traceStt: z.boolean().default(false),
    /** A function with a fixed delay, to measure a turn that calls a tool. */
    fakeTool: z.object({
        enabled: z.boolean().default(false),
        name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default('cerca_informazioni_filiale'),
        description: z.string().min(1).default('Cerca orari, indirizzo e servizi della filiale. Usala quando il cliente chiede informazioni sulla filiale.'),
        delayMs: z.number().int().min(0).default(300),
        result: z.string().min(1).default('{"orari":"lun-ven 9-13 e 14:30-18","indirizzo":"Via Roma 1, Cremona"}'),
        /** Spoken before running the tool (e.g. "Un attimo, verifico."); omitted = no filler. */
        fillerText: z.string().min(1).optional(),
    }).prefault({}),
    /** A function the model calls to hang up once the conversation is over. */
    endCall: z.object({
        enabled: z.boolean().default(true),
        name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default('termina_chiamata'),
        description: z.string().min(1).default('Chiude la telefonata. Usala quando la conversazione è finita: il cliente saluta, ringrazia e non ha altre domande, o chiede di chiudere. Prima saluta il cliente, poi chiama la funzione.'),
        /**
         * Added to the system prompt when the function is enabled; `{name}` is the function name.
         * E2: Small and Ministral 8B said goodbye without calling the function (the call stayed
         * open) despite its description; the user's decision (2026-12-05) is a spoken goodbye
         * and the function in the same answer.
         */
        prompt: z.string().min(1).default(END_CALL_PROMPT),
        /** Spoken when the model hangs up without saying anything. */
        goodbye: z.string().min(1).default('Arrivederci.'),
        /** The answer to a plain "grazie" written in the prompt ({thanks}); translated in phrases.<lang>.thanksReply. */
        thanksReply: z.string().min(1).default(THANKS_REPLY),
        /**
         * After the last word, so the end of the goodbye is played by 3CX before the drop. If the
         * caller starts talking meanwhile, the call stays open and their turn is answered.
         */
        afterSpeechMs: z.number().int().min(0).default(800),
        /** Words or phrases (lower case) that make the caller's last turn a farewell. */
        farewells: z.array(z.string().min(1)).default([...FAREWELLS]),
        /**
         * The model hung up but the caller's last turn had no farewell ("Ah, ok, grazie."): wait
         * this long after the goodbye for the caller to go on (F2 phone test, call 7 bis: hung up while
         * the caller said "Un'ultima cosa"). Used when longer than afterSpeechMs.
         */
        unconfirmedWaitMs: z.number().int().min(0).default(2500),
        /** The longest extra wait for a caller who started talking during the wait to finish the turn. */
        maxTalkWaitMs: z.number().int().min(0).default(4000),
        /**
         * The caller took leave (a farewell), the agent answered without hanging up, and nobody
         * speaks for this long: hang up. F2 bench check: Small said "Buona giornata." without the
         * function in 7 of 15 farewells. 0 = never.
         */
        farewellSilenceMs: z.number().int().min(0).default(4000),
    }).prefault({}),
    /**
     * The transcription connection lost during a call (F2 phone test, call 7: "the streaming
     * transcription engine is unavailable", the call dropped silently). The agent reconnects; if it
     * takes longer than apologyAfterMs it tells the caller; after giveUpMs it says goodbye and hangs up.
     */
    sttRecovery: z.object({
        /** 0 = no reconnection: the call ends at once, as before. */
        giveUpMs: z.number().int().min(0).default(15000),
        apologyAfterMs: z.number().int().min(0).default(1500),
        /** The longest wait for one connection attempt. */
        connectTimeoutMs: z.number().int().positive().default(4000),
        apology: z.string().min(1).default(STT_RECOVERY.apology),
        /** After an apology, once the transcription is back. */
        resumed: z.string().min(1).default(STT_RECOVERY.resumed),
        /** Back without an apology, but the caller was talking when it was lost. */
        repeat: z.string().min(1).default(STT_RECOVERY.repeat),
        goodbye: z.string().min(1).default(STT_RECOVERY.goodbye),
    }).prefault({}),
    /**
     * A function that takes a message for the branch (phase 0c: to check that its arguments are
     * written in Italian whatever the caller's language). It does nothing but record a
     * `function_call` event with the length and the estimated language of each argument.
     */
    takeMessage: z.object({
        enabled: z.boolean().default(false),
        name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default('take_message'),
        description: z.string().min(1).default('Registra un messaggio per la filiale, con o senza richiesta di essere richiamato. Per un richiamo servono anche numero di telefono e fascia oraria.'),
        /** Added to the system prompt with the closing rules; `{name}` is the function name. */
        prompt: z.string().min(1).default(TAKE_MESSAGE_PROMPT),
        /** Answer when the arguments are complete (nothing is sent anywhere). */
        result: z.string().min(1).default('{"esito":"messaggio registrato"}'),
    }).prefault({}),
    /**
     * Languages of the conversation (phase 0c). With one language (the default) nothing changes.
     * With more, each caller turn is checked locally (function words, no network) and the
     * conversation switches language with hysteresis (`switch`); the language picks the voice
     * (tts.voices), the fixed phrases (phrases) and is written in the system prompt. The welcome
     * message is always in the default language.
     */
    languages: z.object({
        enabled: z.array(z.string().regex(/^[a-z]{2}$/)).min(1).default(['it']),
        default: z.string().regex(/^[a-z]{2}$/).default('it'),
        switch: z.object({
            /** One turn with at least this many words in another language switches at once... */
            minWords: z.number().int().min(1).default(4),
            /** ...if its function words outnumber the runner-up's by at least this much. */
            minMargin: z.number().int().min(1).default(2),
            /** Or this many turns in a row in that language... */
            consecutiveTurns: z.number().int().min(1).default(2),
            /** ...each with at least this many words ("yes" alone never counts). */
            minWordsConsecutive: z.number().int().min(1).default(2),
        }).prefault({}),
        /** Open the speech connection of the new voice as soon as a switch is near, so the reply does not wait for it. */
        preopenVoice: z.boolean().default(true),
        /**
         * With a fixed mistral.stt.language (not auto): on a language switch, open a transcription
         * stream in the new language next to the current one and move the caller audio to it when it
         * is ready and the caller is not speaking. Preflight 2026-12-05: auto adds turn.resume on
         * Italian prompts, a fixed language does not.
         */
        reopenStt: z.boolean().default(true),
        /** Added to the system prompt when more than one language is enabled, before the current language. */
        instruction: z.string().default(
            "Il cliente può parlare in un'altra lingua. Rispondi sempre nella lingua della conversazione indicata alla fine di queste istruzioni, "
                + 'anche se sopra è scritto di rispondere in italiano; se non è indicata, rispondi in italiano. '
                + 'Lo stile telefonico, i limiti e la data valgono in ogni lingua. '
                + 'Gli argomenti delle funzioni scrivili sempre in italiano, qualunque sia la lingua della conversazione, perché li legge la filiale: '
                + 'traduci in italiano quello che dice il cliente, anche la fascia oraria del ricontatto. Il numero di telefono riportalo con le cifre dette dal cliente.',
        ),
    }).prefault({}).refine((l) => l.enabled.includes(l.default), 'languages.default must be one of languages.enabled'),
    /**
     * Fixed phrases per language, e.g. { en: { idlePrompt: "Are you still there?" } }. A missing
     * phrase takes the built-in translation (English: src/engine/cascade/phrases.ts), then the
     * Italian one: idle.prompt, idle.goodbye, endCall.goodbye, endCall.thanksReply, the
     * sttRecovery texts, fakeTool.fillerText. `farewells` are added to endCall.farewells while the
     * language is enabled.
     */
    phrases: z.record(z.string(), phraseSetSchema).default({}),
    /** Caller silent for long (gone, or forgot the call): ask, then say goodbye and hang up. */
    idle: z.object({
        /** Silence before asking whether the caller is still there; 0 = never hang up for silence. */
        promptAfterMs: z.number().int().min(0).default(10000),
        prompt: z.string().min(1).default('È ancora in linea?'),
        /** Further silence after the question before hanging up. */
        hangupAfterMs: z.number().int().min(0).default(10000),
        goodbye: z.string().min(1).default('Non la sento più, chiudo la chiamata. Arrivederci.'),
    }).prefault({}),
});

export const configSchema = z.object({
    pbxBase: z.url(),
    agent: appSchema,
    /** managed: Mistral Voice Agents session (phase 0). cascade: our own STT -> LLM -> TTS pipeline (phase 0b). */
    engine: z.enum(['managed', 'cascade']).default('managed'),
    mistral: z.object({
        // SDK server keys: global = api.mistral.ai, eu = api.eu.mistral.ai, us = api.us.mistral.ai.
        server: z.enum(['global', 'eu', 'us']).default('eu'),
        instructions: z.string().min(1),
        welcomeMessage: z.string().optional(),
        llmModel: z.string().optional(),
        tts: z.object({
            voiceId: z.string().min(1),
            model: z.string().optional(),
        }),
        stt: z.object({
            /** ISO 639-1 code; `auto` = omitted, the model detects the language (cascade engine and preflight only). */
            language: z.string().default('it'),
            model: z.string().optional(),
        }).prefault({}),
        allowInterruptions: z.boolean().default(true),
    }),
    bridge: z.object({
        maxConcurrentCalls: z.number().int().positive().default(25),
        /** Writer buffer cap; above it the buffer is cleared before writing (counted as overflow). */
        maxOutputBufferMs: z.number().int().positive().default(500),
        /**
         * Agent frames below this RMS level count as silence. The Mistral mixer does not send
         * all-zero frames while the agent is silent but low-level noise, so "non-zero" is not "speaking".
         */
        outputSilenceDbfs: z.number().max(0).default(-45),
        /** Drop silent agent frames (after `agentSilenceGapMs` of silence): the 3CX writer generates its own silence. */
        dropSilentFrames: z.boolean().default(true),
        /** After a detected interruption, drop agent audio for this long unless the agent starts speaking again. 0 disables. */
        postInterruptMuteMs: z.number().int().min(0).default(0),
        /** >0: on a barge-in heard by the local VAD, clear the 3CX buffer and mute the agent for up to this long. */
        localBargeInMuteMs: z.number().int().min(0).default(0),
        /**
         * Level (dBFS) a caller voice must reach to count as a local barge-in; quieter, distant voices
         * do not stop the agent. Absent: the measurement VAD (vad.thresholdDbfs) decides, as in phase 0.
         * Applies to both engines; the measurement is not affected.
         */
        localBargeInDbfs: z.number().max(0).optional(),
        /** Caller audio kept while Mistral is not consuming it yet (before the agent joins). Older audio is dropped. */
        maxInputBacklogMs: z.number().int().positive().default(200),
        /** How long after a barge-in we wait for the agent to go silent before giving up on the trial. */
        interruptionWindowMs: z.number().int().positive().default(3000),
        /** Agent output gap that counts as "agent went silent" for the interruption measurement. */
        agentSilenceGapMs: z.number().int().positive().default(400),
    }).prefault({}),
    cascade: cascadeSchema.prefault({}),
    /** Optional unit prices to estimate the cost of each cascade call (call_usage.estimatedCost). */
    pricing: z.object({
        currency: z.string().min(1).default('EUR'),
        sttPerMinute: z.number().min(0),
        llmInputPerMillionTokens: z.number().min(0),
        llmOutputPerMillionTokens: z.number().min(0),
        ttsPerMillionChars: z.number().min(0),
    }).optional(),
    vad: vadSchema.prefault({}),
    metrics: z.object({
        dir: z.string().default('./results'),
        sampleIntervalMs: z.number().int().positive().default(1000),
    }).prefault({}),
    bot: z.object({
        appId: z.union([z.string(), z.number()]).transform(String),
        /** Number dialled by the bot; defaults to the agent appId. */
        agentDestination: z.union([z.string(), z.number()]).transform(String).optional(),
        promptsDir: z.string().default('./prompts'),
        turnPrompts: z.array(z.string().min(1)).min(1),
        longAnswerPrompt: z.string().min(1),
        bargeInPrompt: z.string().min(1),
        answerTimeoutMs: z.number().int().positive().default(15_000),
        welcomeTimeoutMs: z.number().int().positive().default(15_000),
        /** Agent silence that marks the end of an agent turn. */
        agentEndSilenceMs: z.number().int().positive().default(900),
        maxAgentTurnMs: z.number().int().positive().default(60_000),
        bargeInDelayMinMs: z.number().int().positive().default(1500),
        bargeInDelayMaxMs: z.number().int().positive().default(3000),
        callSetupTimeoutMs: z.number().int().positive().default(20_000),
    }).optional(),
    probe: z.object({
        instructions: z.string().default('Sei un assistente di test. Rispondi brevemente.'),
        /** Spoken at join: its first audio frame proves the whole pipeline (LLM-free TTS path) works. */
        welcomeMessage: z.string().min(1).default('Pronto.'),
        agentReadyTimeoutMs: z.number().int().positive().default(15_000),
    }).prefault({}),
});

export type PocConfig = z.infer<typeof configSchema>;
export type BotConfig = NonNullable<PocConfig['bot']>;
export type CascadeConfig = PocConfig['cascade'];
export type PricingConfig = NonNullable<PocConfig['pricing']>;

/** Transcription language to send: undefined for `auto` (the model detects it). */
export function sttLanguage(language: string): string | undefined {
    return language === 'auto' ? undefined : language;
}

export function parseConfig(raw: unknown): PocConfig {
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
        throw new PocError('config_invalid', `Invalid configuration: ${issues}`);
    }
    return parsed.data;
}

/** Reads `POC_CONFIG` or `./config.yaml` relative to the working directory. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): PocConfig {
    const path = resolve(process.cwd(), env['POC_CONFIG'] ?? 'config.yaml');
    let text: string;
    try {
        text = readFileSync(path, 'utf-8');
    } catch (err) {
        throw new PocError('config_invalid', `Cannot read configuration file ${path}`, { cause: err });
    }
    return parseConfig(load(text));
}

export type SecretName = 'MISTRAL_API_KEY' | 'TCX_AGENT_APP_SECRET' | 'TCX_BOT_APP_SECRET' | 'TCX_XAPI_APP_SECRET';

/** An optional secret (e.g. MISTRAL_SA_API_KEY for `yarn preflight`): undefined when not set. */
export function optionalSecret(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const value = env[name];
    return value === undefined || value.trim() === '' ? undefined : value;
}

export function requireSecret(name: SecretName, env: NodeJS.ProcessEnv = process.env): string {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
        throw new PocError('config_missing_secret', `Environment variable ${name} is not set`);
    }
    return value;
}
