import { Float32Carry } from '../../audio/pcm.ts';
import { endCallPrompt } from '../../config.ts';
import type { CascadeConfig, PricingConfig } from '../../config.ts';
import { errorMessage } from '../../errors.ts';
import { maskText } from '../../log.ts';
import type { CallUsageEvent, CascadeBargeInEvent, CascadeEndCallEvent, CascadeTurnEvent, FunctionCallEvent, SttRecoveryEvent, TtsUsageEvent } from '../../metrics/events.ts';
import { callerHangup, recordCallError, round2 } from '../voice-engine.ts';
import type { EngineCall, VoiceEngine } from '../voice-engine.ts';
import { SpeechOutput } from './speech-output.ts';
import { SpeakableText } from './spoken-numbers.ts';
import { calendar, openingState, weeklySummary } from './opening-hours.ts';
import { LanguageTracker, estimateLanguage, languageName } from './language.ts';
import type { TurnLanguage } from './language.ts';
import { farewellsFor, phraseFor } from './phrases.ts';
import type { Phrase, PhraseKind } from './phrases.ts';
import { systemPrompt } from './prompt.ts';
import { countWords, firstSentenceLength, isFarewell, sameWords, toolName } from './text.ts';
import type { ChatMessage, LlmClient, LlmToolCall, SttConnector, SttEvent, SttStream, ToolSpec, TtsConnector, TtsEvent, TtsStream } from './ports.ts';

export interface CascadeSettings {
    instructions: string;
    welcomeMessage?: string | undefined;
    allowInterruptions: boolean;
}

export interface CascadeEngineDeps {
    stt: SttConnector;
    tts: TtsConnector;
    llm: LlmClient;
    settings: CascadeSettings;
    cascade: CascadeConfig;
    pricing?: PricingConfig | undefined;
    /** Shown in session_ready.serverHost (the realtime endpoints have no per-session media host). */
    serverHost: string;
    /** Date and time written in the system prompt; defaults to the system clock. */
    wallClock?: (() => Date) | undefined;
    /** mistral.tts.voiceId: the voice of a language without an entry in cascade.tts.voices. */
    defaultVoiceId?: string | undefined;
    /** Fixed transcription language (mistral.stt.language); undefined = auto (detected by the model). */
    sttLanguage?: string | undefined;
}

/** Tool rounds per reply (a tool result can ask for another tool). */
const MAX_LLM_ROUNDS = 3;
/** Wait for the transcription usage (`done`) at hang-up. */
const STT_DONE_TIMEOUT_MS = 1000;
/** A paused reply resumes after this long even if the caller's turn never ends. */
const HOLD_MAX_MS = 3000;
/** ...and after this long if the open turn has no words yet (speech gives text within about 1.3 s). */
const HOLD_NO_WORDS_MS = 2000;
/**
 * Voxtral can end a short turn before its words arrive (phone call 2026-12-03: "non ho capito"
 * over the agent ended with no text): after an empty turn end, wait this long for them.
 */
const LATE_TEXT_MS = 600;
/** Words after an empty turn end make a turn of their own once they stop for this long. */
const LATE_TURN_SETTLE_MS = 400;
/** How often a paused reply checks whether it can resume. */
const HOLD_CHECK_MS = 100;
/** How often the caller's silence is checked (cascade.idle). */
const IDLE_CHECK_MS = 250;
/** How often a goodbye is checked for the end of its audio. */
const HANGUP_CHECK_MS = 50;
/**
 * A reply with this little audio left is ending: a short answer over its tail ("Sì.") is a
 * new turn, not a backchannel (the agent often ends with a question).
 */
const REPLY_TAIL_MS = 1000;
/** Waits before each transcription reconnection attempt (the last one repeats until cascade.sttRecovery.giveUpMs). */
const RECONNECT_DELAYS_MS = [0, 500, 1000, 2000];
/** Tool result left in the history when the caller goes on after a goodbye: the model knows the call is open. */
const KEPT_OPEN_RESULT = '{"esito":"il cliente ha ripreso a parlare: la chiamata resta aperta"}';

/**
 * Our own pipeline: Voxtral realtime transcription (with its turn detection) ->
 * chat completions with function calling -> Voxtral realtime speech, paced to 3CX.
 */
export class CascadeEngine implements VoiceEngine {
    readonly name = 'cascade';
    readonly inputRatio: number;
    readonly outputRatio: number;
    private readonly deps: CascadeEngineDeps;

    constructor(deps: CascadeEngineDeps) {
        this.deps = deps;
        this.inputRatio = deps.cascade.stt.sampleRate / 8000;
        this.outputRatio = deps.cascade.tts.sampleRate / 8000;
    }

    run(call: EngineCall): Promise<string> {
        return new CascadeCall(call, this.deps).run();
    }
}

interface Reply {
    id: number;
    turn: number;
    /** User text the reply answers; null for the welcome message. */
    userText: string | null;
    speculative: boolean;
    confirmed: boolean;
    onConfirmed: Promise<void>;
    confirm: () => void;
    abort: AbortController;
    /** Text generated while not confirmed: spoken at confirmation. */
    held: string[];
    agentText: string;
    /** Text handed to speech synthesis. */
    spokenChars: number;
    /** Assistant and tool messages of this reply (tool rounds). */
    messages: ChatMessage[];
    llmDone: boolean;
    ttsStarted: boolean;
    ttsDone: boolean;
    cancelled: boolean;
    /** cascade_turn already written. */
    recorded: boolean;
    /** Hang up once this reply has been played (end reason), unless it is interrupted. */
    hangupAfter: string | null;
    /** Synthesized before the turn was confirmed (cascade.speculativeTts). */
    specTts: boolean;
    /** Speculative audio received before the confirmation, played at the confirmation. */
    heldAudio: Int16Array[];
    /** Its speech generation was closed before the confirmation. */
    flushed: boolean;
    /** Numbers in words for the synthesis (cascade.tts.spokenNumbers); null = text as written. */
    speech: SpeakableText | null;
    /** Characters sent in the current speech generation (cascade.tts.chunkChars). */
    genChars: number;
    /** How the text sent so far ends: a sentence end, followed or not by a space. */
    genTail: 'none' | 'punct' | 'punct_space';
    /** Generations of this reply closed before its last one, whose `done` has not come yet. */
    chunksOpen: number;
    /** Conversation language the reply is generated and spoken in. */
    language: string;
    /** The speech connection was replaced with another voice for this reply. */
    voiceSwitch: VoiceSwitch | null;
    metrics: {
        startedOn: 'eager_end' | 'end';
        eagerEndAt: number | null;
        turnEndAt: number | null;
        llmStartAt: number;
        llmFirstTextAt: number | null;
        ttsStartAt: number | null;
        ttsFirstAudioAt: number | null;
        speculativeDiscarded: number;
        specDiscardedResume: number;
        specDiscardedText: number;
        toolCalls: number;
        toolMs: number;
        confirmedAt: number | null;
        audioReleasedAt: number | null;
        specTtsDiscarded: number;
        ttsReopened: number;
    };
}

type DiscardReason = 'resume' | 'text' | 'other';

interface VoiceSwitch {
    fromLanguage: string;
    toLanguage: string;
    preopened: boolean;
    /** The new connection started opening (in advance, or when the reply needed it). */
    openedAt: number;
    /** The reply asked for the new voice (its first text was ready). */
    requestedAt: number;
    readyAt: number | null;
    recorded: boolean;
}

/** A speech connection with another voice, opened before a reply needs it. */
interface Standby {
    voice: string;
    language: string;
    openedAt: number;
    connectMs: number | null;
    /** Null if it failed to open or was dropped. */
    promise: Promise<TtsStream | null>;
    /** Handed to a reply: no longer closed with the standby. */
    taken: boolean;
}



/**
 * A possible barge-in: the reply is paused (its audio kept), and cancelled only if
 * the transcription confirms the caller is talking to the agent.
 */
interface Hold {
    reply: Reply;
    at: number;
    source: 'local' | 'stt';
    /** The caller could hear the reply when it was paused. */
    audible: boolean;
    /** The transcription opened a turn: its end decides. */
    sttTurn: boolean;
    /** The turn ended without words: waiting `LATE_TEXT_MS` for words that lag the turn end. */
    lateTurnEndAt: number | null;
    timer: ReturnType<typeof setTimeout> | null;
}

interface PendingHangup {
    reply: Reply;
    reason: string;
    /** The caller's last turn had a farewell; null when the agent hangs up on its own (idle, failure). */
    farewell: boolean | null;
    waitMs: number;
    /** The end-call function's result in the history, rewritten if the call stays open. */
    toolMessage: ChatMessage | null;
}

interface SttDown {
    since: number;
    attempts: number;
    apologized: boolean;
    /** The caller was talking when the connection was lost. */
    turnLost: boolean;
    /** Apology check while reconnecting; safety drop after giving up. */
    timer: ReturnType<typeof setTimeout> | null;
}

/**
 * A transcription stream opened to replace the current one. A language switch
 * (cascade.languages.reopenStt) and a recovery after a loss (cascade.sttRecovery) share it:
 * at most one is open at a time, so the two cases never open two streams.
 */
interface SttOpening {
    /** undefined = auto (no language sent). */
    language: string | undefined;
    /** Caller turn whose language switch asked for it; null for a recovery. */
    turn: number | null;
    openedAt: number;
    readyAt: number | null;
    stream: SttStream | null;
    /** Replaced by another opening, or the call ended: a stream that opens later is closed. */
    dropped: boolean;
    /** true once the stream is open and handed to trySwapStt; false if it was dropped; rejects on failure. */
    settled: Promise<boolean>;
}

/** State of one call. Every handler runs on the event loop: no locking needed. */
class CascadeCall {
    private readonly call: EngineCall;
    private readonly deps: CascadeEngineDeps;
    private readonly cfg: CascadeConfig;
    private readonly output: SpeechOutput;
    private readonly carry = new Float32Carry();
    private readonly tools: ToolSpec[];
    private readonly history: ChatMessage[] = [];
    private stt: SttStream | null = null;
    /** Language of the current transcription stream (undefined = auto). */
    private sttStreamLanguage: string | undefined;
    /** A transcription stream being opened to replace the current one (language switch or recovery). */
    private sttOpening: SttOpening | null = null;
    /** Audio seconds of the transcription streams already replaced (from their `done`). */
    private sttSecondsBefore = 0;
    private tts: TtsStream | null = null;
    private ttsReady: Promise<TtsStream | null> = Promise.resolve(null);
    /** Bumped at each connection replacement: a connection that opens after a newer one is dropped. */
    private ttsEpoch = 0;
    /** More than one language enabled (phase 0c); otherwise nothing below changes the behaviour. */
    private readonly multilingual: boolean;
    private readonly languages: LanguageTracker;
    private readonly defaultVoice: string;
    /** Voice of the current (or opening) speech connection, and its language. */
    private ttsVoice: string;
    private ttsLanguage: string;
    private standby: Standby | null = null;
    private callStartedAt = 0;
    private ending = false;
    private welcomeSpoken: string | null = null;
    private fatal: ((reason: string) => void) | null = null;
    /** Ends the conversation from the agent side (goodbye played). */
    private endCall: ((reason: string) => void) | null = null;
    private hangupTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setInterval> | null = null;
    /** A hang-up waiting for its goodbye to be played; a caller turn confirmed meanwhile keeps the call open. */
    private pendingHangup: PendingHangup | null = null;
    /** The transcription opened a caller turn that has not ended yet. */
    private callerTurnOpen = false;
    /** The caller's last confirmed turn was a farewell (cascade.endCall.farewellSilenceMs). */
    private lastTurnFarewell = false;
    /** cascade.endCall.farewells plus those of the other enabled languages (cascade.phrases). */
    private readonly farewells: string[];
    /** The transcription connection is lost and being replaced (cascade.sttRecovery). */
    private sttDown: SttDown | null = null;
    /** Last time the caller or the agent was heard (cascade.idle). */
    private lastActivityAt = 0;
    /** The idle question was asked and the caller has not spoken since. */
    private idleAsked = false;
    private readonly dateFormat: Intl.DateTimeFormat;
    private nextReplyId = 1;
    private turn = 0;
    private userText = '';
    private eagerEndAt: number | null = null;
    private readonly discarded = { resume: 0, text: 0, other: 0 };
    private hold: Hold | null = null;
    /** A turn whose words came after its (empty) end: confirmed when they stop. */
    private lateTurnEndAt: number | null = null;
    private settleTimer: ReturnType<typeof setTimeout> | null = null;
    /** The reply being generated or spoken (at most one). */
    private active: Reply | null = null;
    /** Speculative reply started on the eager end, not yet confirmed. */
    private speculative: Reply | null = null;
    /** Unconfirmed reply whose speech is being generated on the connection (its audio is held). */
    private specTtsReply: Reply | null = null;
    /** Since the last confirmed caller turn: speculative syntheses discarded, connections reopened. */
    private readonly turnTts = { specDiscarded: 0, reopened: 0 };
    /** The speech generation in progress on the connection: characters sent, samples received (tts_usage). */
    private readonly ttsGen = { chars: 0, samples: 0 };
    /** Characters of the generations closed on the connection whose `done` has not come yet, in order. */
    private flushedChars: number[] = [];
    private sttDone: { resolve: () => void; promise: Promise<void> };
    private readonly usage = {
        sttBytes: 0, sttAudioSeconds: null as number | null, llmRequests: 0, promptTokens: 0, completionTokens: 0, ttsChars: 0, ttsSamples: 0,
        ttsCharsDiscarded: 0, specTtsGenerations: 0, specTtsDiscarded: 0, ttsReopened: 0, voiceSwitches: 0, ttsPreopened: 0, sttReopened: 0,
    };

    constructor(call: EngineCall, deps: CascadeEngineDeps) {
        this.call = call;
        this.deps = deps;
        this.cfg = deps.cascade;
        this.output = new SpeechOutput({
            frameSamples: (deps.cascade.tts.sampleRate * 20) / 1000,
            emit: (frame) => void call.audio.outputAudio(frame),
            now: () => call.clock.now(),
        });
        const fake = deps.cascade.fakeTool;
        const end = deps.cascade.endCall;
        this.tools = [];
        if (fake.enabled) {
            this.tools.push({
                name: fake.name,
                description: fake.description,
                parameters: { type: 'object', properties: { richiesta: { type: 'string', description: 'Cosa chiede il cliente' } }, required: [] },
            });
        }
        const message = deps.cascade.takeMessage;
        if (message.enabled) {
            this.tools.push({
                name: message.name,
                description: message.description,
                parameters: {
                    type: 'object',
                    properties: {
                        nome: { type: 'string', description: 'Nome del cliente' },
                        messaggio: { type: 'string', description: 'Il messaggio per la filiale, scritto in italiano' },
                        ricontatto: { type: 'boolean', description: 'true se il cliente vuole essere richiamato' },
                        telefono: { type: 'string', description: 'Numero di telefono del cliente, con le cifre dette da lui. Obbligatorio se ricontatto è true; altrimenti solo se il cliente lo dà' },
                        fascia_oraria: { type: 'string', description: 'Quando richiamarlo, scritto in italiano (per esempio «domani mattina»). Obbligatoria se ricontatto è true' },
                    },
                    required: ['nome', 'messaggio', 'ricontatto'],
                },
            });
        }
        if (end.enabled) this.tools.push({ name: end.name, description: end.description, parameters: { type: 'object', properties: {}, required: [] } });
        const langs = deps.cascade.languages;
        this.multilingual = langs.enabled.length > 1;
        this.languages = new LanguageTracker(langs.enabled, langs.default, langs.switch);
        this.defaultVoice = deps.defaultVoiceId ?? 'default';
        this.ttsLanguage = langs.default;
        this.sttStreamLanguage = deps.sttLanguage;
        this.ttsVoice = this.multilingual ? this.voiceFor(langs.default) : this.defaultVoice;
        this.farewells = farewellsFor(deps.cascade);
        this.dateFormat = new Intl.DateTimeFormat('it-IT', {
            timeZone: deps.cascade.llm.timeZone,
            weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
        });
        let resolveDone: () => void = () => undefined;
        const promise = new Promise<void>((r) => {
            resolveDone = r;
        });
        this.sttDone = { resolve: resolveDone, promise };
    }

    async run(): Promise<string> {
        const { call } = this;
        const startedAt = call.clock.now();
        this.callStartedAt = startedAt;
        if (call.callerGone.aborted) return 'caller_hangup_before_start';
        let reason = 'unknown';
        try {
            const setup = await this.connect();
            if (setup !== null) return setup;
            reason = await this.converse();
        } catch (err) {
            recordCallError(call, 'session', err, true);
            reason = 'error';
        } finally {
            await this.shutdown();
            this.recordUsage(call.clock.now() - startedAt);
        }
        return reason;
    }

    /** Opens both WebSockets in parallel. Returns an end reason on failure, null on success. */
    private async connect(): Promise<string | null> {
        const { clock } = this.call;
        const t0 = clock.now();
        const [stt, tts] = await Promise.allSettled([
            this.deps.stt().then((s) => ({ s, ms: clock.now() - t0 })),
            this.deps.tts(this.voiceArg(this.ttsVoice)).then((s) => ({ s, ms: clock.now() - t0 })),
        ]);
        if (stt.status === 'fulfilled') this.stt = stt.value.s;
        if (tts.status === 'fulfilled') this.setTts(tts.value.s);
        if (stt.status === 'rejected') {
            recordCallError(this.call, 'init', stt.reason, true);
            return 'init_failed';
        }
        if (tts.status === 'rejected') {
            recordCallError(this.call, 'connect', tts.reason, true);
            return 'connect_failed';
        }
        this.call.recorder.record({
            type: 'session_ready',
            ts: clock.now(),
            callId: this.call.callId,
            initMs: round2(stt.value.ms),
            connectMs: round2(tts.value.ms),
            serverHost: this.deps.serverHost,
            engine: 'cascade',
        });
        this.call.log.info('cascade connected');
        return null;
    }

    private async converse(): Promise<string> {
        const { call } = this;
        const fatal = new Promise<string>((resolve) => {
            this.fatal = resolve;
        });
        const agentHangup = new Promise<string>((resolve) => {
            this.endCall = resolve;
        });
        call.audio.setLocalBargeInHandler((at) => this.onLocalBargeIn(at));
        await call.audio.start();
        this.output.start();
        const pump = this.pumpAudio().then(() => 'audio_ended', (err: unknown) => {
            if (this.ending) return 'audio_ended';
            recordCallError(call, 'audio', err, true);
            return 'audio_failed';
        });
        // A lost transcription does not end the call: it is reconnected (cascade.sttRecovery).
        if (this.stt !== null) void this.listen(this.stt);
        const welcome = this.deps.settings.welcomeMessage;
        if (welcome !== undefined && welcome.trim() !== '') this.startReply(null, welcome);
        this.lastActivityAt = call.clock.now();
        if (this.cfg.idle.promptAfterMs > 0) this.idleTimer = setInterval(() => this.checkIdle(), IDLE_CHECK_MS);
        const hangup = callerHangup(call.callerGone).then(() => 'caller_hangup');
        return Promise.race([hangup, pump, fatal, agentHangup]);
    }

    private async pumpAudio(): Promise<void> {
        for await (const frame of this.call.audio.inputAudio()) {
            if (this.ending) return;
            const stt = this.stt;
            // Transcription reconnecting: the caller cannot be heard meanwhile.
            if (stt === null) continue;
            this.usage.sttBytes += frame.byteLength;
            try {
                await stt.sendAudio(frame);
            } catch (err) {
                this.onSttLost(stt, err);
            }
        }
    }

    /**
     * Reads one transcription stream. A stream replaced by another (language switch, recovery)
     * only gives its final usage; the current stream ending or failing is a loss (sttRecovery).
     */
    private async listen(stt: SttStream): Promise<void> {
        try {
            for await (const event of stt.events()) {
                if (stt !== this.stt) {
                    // Replaced: only its final usage counts.
                    if (event.kind === 'done') {
                        this.sttSecondsBefore += event.audioSeconds ?? 0;
                        return;
                    }
                    continue;
                }
                if (this.ending && event.kind !== 'done') continue;
                if (this.onSttEvent(event)) return;
            }
            this.onSttLost(stt, new Error('transcription connection closed'));
        } catch (err) {
            this.onSttLost(stt, err);
        }
    }

    /** Returns true when the stream is over (done, or lost). */
    private onSttEvent(event: SttEvent): boolean {
        if (this.cfg.traceStt) this.traceStt(event.kind, event.kind === 'text' ? event.text.length : 0);
        if (event.kind === 'turn_start' || event.kind === 'text') this.onCallerActivity();
        switch (event.kind) {
            case 'text':
                this.userText += event.text;
                this.onText();
                break;
            case 'turn_start':
                this.callerTurnOpen = true;
                this.onTurnStart();
                break;
            case 'eager_end':
                this.onEagerEnd();
                break;
            case 'resume':
                this.eagerEndAt = null;
                this.discardSpeculative('resume');
                break;
            case 'turn_end':
                this.callerTurnOpen = false;
                this.onTurnEnd();
                break;
            case 'done': {
                // Of the current connection, plus the streams it replaced (a lost one sends no usage).
                const before = this.sttSecondsBefore;
                this.usage.sttAudioSeconds = event.audioSeconds === null ? (before > 0 ? before : null) : event.audioSeconds + before;
                this.sttDone.resolve();
                return true;
            }
            case 'error': {
                this.call.recorder.record({
                    type: 'call_error', ts: this.call.clock.now(), side: 'agent', callId: this.call.callId,
                    stage: 'session', code: 'stt_error', message: event.message, fatal: false,
                });
                this.call.log.warn({ err: event.message }, 'transcription error');
                // F2 call 7: "the streaming transcription engine is unavailable", then the connection
                // closed a second later. Any error is taken as a lost connection: replacing it costs
                // about 0.3 s, waiting for the close lost the call.
                if (this.stt !== null) this.onSttLost(this.stt, new Error(event.message));
                return true;
            }
        }
        return false;
    }

    /* -------- transcription stream replacement: language switch (reopenStt) and recovery (sttRecovery) -------- */

    /**
     * Language of a new transcription stream: the conversation language when the transcription has
     * a fixed language and cascade.languages.reopenStt is on, otherwise the configured one
     * (undefined = auto). With one language it is always mistral.stt.language, as before.
     */
    private sttTargetLanguage(): string | undefined {
        const fixed = this.deps.sttLanguage;
        if (fixed === undefined) return undefined;
        return this.multilingual && this.cfg.languages.reopenStt ? this.languages.language : fixed;
    }

    /**
     * The only way a transcription stream is opened after the first one. An opening already in
     * progress in the same language is reused (a loss during a language switch does not open a
     * second stream); one in another language is dropped. contextBias goes with every connection
     * (sttSessionOptions).
     */
    private openStt(language: string | undefined, turn: number | null, timeoutMs: number): SttOpening {
        const current = this.sttOpening;
        if (current !== null) {
            if (current.language === language) return current;
            this.dropSttOpening();
        }
        const opening: SttOpening = {
            language, turn, openedAt: this.call.clock.now(), readyAt: null, stream: null, dropped: false, settled: Promise.resolve(false),
        };
        opening.settled = connectWithin(() => this.deps.stt(language), timeoutMs).then(
            (stream) => {
                if (this.ending || opening.dropped) {
                    void stream.close().catch(() => undefined);
                    return false;
                }
                opening.stream = stream;
                opening.readyAt = this.call.clock.now();
                this.trySwapStt();
                return true;
            },
            (err: unknown) => {
                if (this.sttOpening === opening) this.sttOpening = null;
                // A language switch only: the current stream keeps working, the switch is lost.
                if (this.sttDown === null && !this.ending) this.call.log.warn({ err: errorMessage(err), language }, 'transcription stream in the new language failed to open');
                throw err;
            },
        );
        // A failed language switch is only logged; a recovery attempt reads the error from `settled`.
        opening.settled.catch(() => undefined);
        this.sttOpening = opening;
        return opening;
    }

    private dropSttOpening(): void {
        const opening = this.sttOpening;
        if (opening === null) return;
        this.sttOpening = null;
        opening.dropped = true;
        if (opening.stream !== null) void opening.stream.close().catch(() => undefined);
    }

    /**
     * cascade.languages.reopenStt: after a language switch, a stream in the conversation language
     * is opened next to the current one; the audio moves to it once it is ready and the caller is
     * not speaking, so the caller is never left without transcription while it opens.
     */
    private reopenStt(turn: number): void {
        if (!this.multilingual || !this.cfg.languages.reopenStt || this.deps.sttLanguage === undefined || this.ending) return;
        // While the transcription is down, the recovery opens in the conversation language.
        if (this.sttDown !== null) return;
        const language = this.sttTargetLanguage();
        if (this.sttOpening?.language === language) return;
        this.dropSttOpening();
        if (language === this.sttStreamLanguage) return;
        this.openStt(language, turn, this.cfg.sttRecovery.connectTimeoutMs);
    }

    /**
     * Moves the audio to the opened stream: at once after a loss (nothing is listening), otherwise
     * when the caller is between turns.
     */
    private trySwapStt(): void {
        const opening = this.sttOpening;
        if (opening?.stream == null || opening.readyAt === null || this.ending) return;
        const down = this.sttDown;
        if (down === null && (this.callerTurnOpen || this.userText !== '' || this.settleTimer !== null || this.lateTurnEndAt !== null)) return;
        this.sttOpening = null;
        this.installStt(opening.stream, opening, opening.readyAt, down);
    }

    /** The new stream becomes the current one; the replaced one is asked for its usage, then closed. */
    private installStt(stream: SttStream, opening: SttOpening, readyAt: number, down: SttDown | null): void {
        const old = this.stt;
        const from = this.sttStreamLanguage;
        this.stt = stream;
        this.sttStreamLanguage = opening.language;
        this.eagerEndAt = null;
        void this.listen(stream);
        if (opening.language !== from) {
            const now = this.call.clock.now();
            this.usage.sttReopened++;
            this.call.recorder.record({
                type: 'stt_switch', ts: now, callId: this.call.callId, turn: opening.turn ?? this.turn, from: from ?? 'auto', to: opening.language ?? 'auto',
                connectMs: round2(readyAt - opening.openedAt), waitMs: round2(now - readyAt),
            });
        }
        if (old !== null) {
            void old.end().catch(() => undefined).then(() => sleep(STT_DONE_TIMEOUT_MS)).then(() => old.close().catch(() => undefined));
        }
        if (down === null) return;
        this.onSttRecovered(down, stream);
        // The conversation language changed while the transcription was down (not expected: no turn without it).
        if (this.sttTargetLanguage() !== this.sttStreamLanguage) this.reopenStt(this.turn);
    }

    private onSttLost(stt: SttStream, err: unknown): void {
        if (this.ending || stt !== this.stt || this.sttDown !== null) return;
        const cfg = this.cfg.sttRecovery;
        const now = this.call.clock.now();
        this.call.recorder.record({
            type: 'call_error', ts: now, side: 'agent', callId: this.call.callId,
            stage: 'session', code: 'stt_lost', message: errorMessage(err), fatal: cfg.giveUpMs === 0,
        });
        this.call.log.warn({ err: errorMessage(err) }, 'transcription lost');
        const turnLost = this.isCallerTalking();
        this.stt = null;
        void stt.close().catch(() => undefined);
        this.dropCallerTurn();
        if (cfg.giveUpMs === 0) {
            this.dropSttOpening();
            this.fatal?.('stt_failed');
            return;
        }
        const down: SttDown = { since: now, attempts: 0, apologized: false, turnLost, timer: null };
        this.sttDown = down;
        down.timer = setInterval(() => this.maybeApologize(down), IDLE_CHECK_MS);
        // A stream in the conversation language already opening (language switch) is the first attempt;
        // one in another language is dropped. If it is already open, it takes over at once.
        if (this.sttOpening !== null && this.sttOpening.language !== this.sttTargetLanguage()) this.dropSttOpening();
        this.trySwapStt();
        void this.reconnectStt(down);
    }

    /** The words of a turn cut by the loss are not answered: the caller is asked to repeat. */
    private dropCallerTurn(): void {
        if (this.settleTimer !== null) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
        }
        this.userText = '';
        this.eagerEndAt = null;
        this.lateTurnEndAt = null;
        this.callerTurnOpen = false;
        this.discardSpeculative('other');
        this.resetDiscarded();
        this.endHold('resumed', 0);
    }

    private async reconnectStt(down: SttDown): Promise<void> {
        const cfg = this.cfg.sttRecovery;
        const deadline = down.since + cfg.giveUpMs;
        for (let attempt = 0; ; attempt++) {
            const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 0;
            if (delay > 0) await sleep(Math.min(delay, Math.max(0, deadline - this.call.clock.now())));
            if (this.ending || this.sttDown !== down) return;
            const left = deadline - this.call.clock.now();
            if (left <= 0) break;
            down.attempts++;
            const opening = this.openStt(this.sttTargetLanguage(), null, Math.min(cfg.connectTimeoutMs, left));
            try {
                // true: installed by trySwapStt (sttDown is cleared); false: dropped.
                await opening.settled;
            } catch (err) {
                this.call.recorder.record({
                    type: 'call_error', ts: this.call.clock.now(), side: 'agent', callId: this.call.callId,
                    stage: 'session', code: 'stt_reconnect_failed', message: errorMessage(err), fatal: false,
                });
            }
            if (this.ending || this.sttDown !== down) return;
        }
        if (this.ending || this.sttDown !== down) return;
        this.giveUpStt(down);
    }

    private maybeApologize(down: SttDown): void {
        if (this.ending || this.sttDown !== down || down.apologized) return;
        if (this.call.clock.now() - down.since < this.cfg.sttRecovery.apologyAfterMs) return;
        // The caller is hearing a reply: tell them after it.
        if (this.isReplyInProgress()) return;
        down.apologized = true;
        if (down.timer !== null) clearInterval(down.timer);
        down.timer = null;
        this.sayNotice(this.phrase('sttApology'));
    }

    /** The stream is already current and listened to (installStt). */
    private onSttRecovered(down: SttDown, stt: SttStream): void {
        if (down.timer !== null) clearInterval(down.timer);
        down.timer = null;
        this.sttDown = null;
        this.recordSttRecovery(down, 'recovered');
        this.call.log.info({ attempts: down.attempts, downMs: Math.round(this.call.clock.now() - down.since) }, 'transcription recovered');
        const text = down.apologized ? this.phrase('sttResumed') : down.turnLost ? this.phrase('sttRepeat') : null;
        if (text === null) return;
        const turn = this.turn;
        // Not if the caller has already started again.
        this.sayWhenQuiet(text, () => this.turn === turn && !this.isCallerTalking() && this.stt === stt);
    }

    private giveUpStt(down: SttDown): void {
        if (down.timer !== null) clearInterval(down.timer);
        this.dropSttOpening();
        this.recordSttRecovery(down, 'gave_up');
        this.call.recorder.record({
            type: 'call_error', ts: this.call.clock.now(), side: 'agent', callId: this.call.callId,
            stage: 'session', code: 'stt_failed', message: `transcription not back after ${down.attempts} attempts`, fatal: true,
        });
        this.call.log.error({ attempts: down.attempts }, 'transcription not recovered: hanging up');
        this.sayWhenQuiet(this.phrase('sttGoodbye'), () => true, (reply) => this.hangupAfterReply(reply, 'stt_failed'));
        // If the goodbye cannot be played either, the call ends anyway.
        down.timer = setTimeout(() => this.fatal?.('stt_failed'), 30_000);
    }

    private recordSttRecovery(down: SttDown, outcome: SttRecoveryEvent['outcome']): void {
        const event: SttRecoveryEvent = {
            type: 'stt_recovery',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            outcome,
            attempts: down.attempts,
            downMs: round2(this.call.clock.now() - down.since),
            apologized: down.apologized,
            turnLost: down.turnLost,
        };
        this.call.recorder.record(event);
    }

    /** A fixed sentence of the agent, kept in the history so that the caller's answer has its context. */
    private sayNotice(phrase: Phrase): Reply {
        const reply = this.startReply(null, phrase.text, false, false, phrase.language);
        // Never as the first message: a conversation must not open with the assistant.
        if (this.history.length > 0) {
            this.history.push({ role: 'assistant', content: phrase.text });
            this.trimHistory();
        }
        return reply;
    }

    /** Says `phrase` once no reply is being generated or played, if `wanted` still holds then. */
    private sayWhenQuiet(phrase: Phrase, wanted: () => boolean, after?: (reply: Reply) => void): void {
        const tick = (): void => {
            if (this.ending || !wanted()) return;
            if (this.isReplyInProgress()) {
                setTimeout(tick, HANGUP_CHECK_MS);
                return;
            }
            const reply = this.sayNotice(phrase);
            after?.(reply);
        };
        tick();
    }

    private isReplyInProgress(): boolean {
        const active = this.active;
        return active !== null && !active.cancelled && !this.isReplyFinished(active);
    }

    /** A caller turn is open, being confirmed, or holding the agent's reply. */
    private isCallerTalking(): boolean {
        return this.callerTurnOpen || this.userText.trim() !== '' || this.hold !== null || this.settleTimer !== null || this.speculative !== null;
    }

    private onTurnStart(): void {
        this.lateTurnEndAt = null;
        // The caller talks again before the settle timer: the turn is not over.
        if (this.settleTimer !== null) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
            this.discardSpeculative('other');
        }
        // A reply still generating or playing may answer a turn the caller is now extending or
        // interrupting, or the "turn" may be a voice in the background: pause it until words decide.
        const reply = this.active;
        if (reply !== null && !reply.cancelled && this.deps.settings.allowInterruptions && !this.isReplyFinished(reply)) {
            this.startHold(reply, 'stt');
        }
    }

    /** The bridge's VAD heard the caller over the agent (the 3CX buffer is already cleared). */
    private onLocalBargeIn(at: number): void {
        const reply = this.active;
        this.onCallerActivity();
        if (this.ending || reply === null || reply.cancelled || !this.deps.settings.allowInterruptions || !this.isReplyAudible(reply)) return;
        this.startHold(reply, 'local', at);
    }

    private onText(): void {
        const hold = this.hold;
        if (hold !== null && countWords(this.userText) >= this.wordsToConfirm(hold)) {
            const late = hold.lateTurnEndAt;
            this.confirmBargeIn();
            // The turn already ended: no other turn.end may come for these words.
            if (late !== null) this.lateTurnEndAt = late;
        }
        if (this.lateTurnEndAt !== null && this.hold === null) {
            const turnEndAt = this.lateTurnEndAt;
            if (this.settleTimer !== null) clearTimeout(this.settleTimer);
            this.settleTimer = setTimeout(() => {
                this.settleTimer = null;
                this.lateTurnEndAt = null;
                this.confirmTurn(turnEndAt);
            }, LATE_TURN_SETTLE_MS);
            return;
        }
        // Words after the eager end: answer the longer text now rather than at turn.end.
        const spec = this.speculative;
        if (spec !== null && !spec.cancelled && this.hold === null && !sameWords(spec.userText ?? '', this.userText)) {
            this.discardReply(spec, 'text');
            this.speculative = this.startReply(this.userText.trim(), null, true);
        }
    }

    private onEagerEnd(): void {
        const now = this.call.clock.now();
        this.eagerEndAt = now;
        // While a reply is paused the turn may be background noise: wait for the words.
        if (this.cfg.startOn !== 'eager_end' || this.speculative !== null || this.hold !== null) return;
        const text = this.userText.trim();
        if (text === '') return;
        this.speculative = this.startReply(text, null, true);
    }

    private onTurnEnd(): void {
        const turnEndAt = this.call.clock.now();
        this.lateTurnEndAt = null;
        if (this.settleTimer !== null) clearTimeout(this.settleTimer);
        const settle = (): void => {
            this.settleTimer = null;
            this.confirmTurn(turnEndAt);
        };
        if (this.cfg.endSettleMs === 0) settle();
        else this.settleTimer = setTimeout(settle, this.cfg.endSettleMs);
    }

    private confirmTurn(turnEndAt: number): void {
        const text = this.userText.trim();
        const eagerEndAt = this.eagerEndAt;
        this.userText = '';
        this.eagerEndAt = null;
        const hold = this.hold;
        if (hold !== null) {
            const words = countWords(text);
            const r = hold.reply;
            const ending = words > 0 && r.llmDone && r.ttsDone && this.output.queuedMs <= REPLY_TAIL_MS;
            if (words < this.wordsToConfirm(hold) && !ending) {
                this.discardSpeculative('other');
                this.resetDiscarded();
                if (words === 0 && hold.lateTurnEndAt === null) {
                    // No words yet: they may lag the turn end. Stay paused a little longer.
                    hold.lateTurnEndAt = turnEndAt;
                    this.scheduleHoldCheck(hold, LATE_TEXT_MS);
                    return;
                }
                // Background voice, noise or a backchannel ("sì") over the agent: not a turn.
                this.endHold('resumed', words);
                return;
            }
            this.confirmBargeIn();
        }
        if (text === '') {
            this.discardSpeculative('other');
            return;
        }
        this.call.log.debug({ text: maskText(text) }, 'caller turn');
        const turnLanguage = this.multilingual ? this.languages.commit(text) : null;
        const language = this.languages.language;
        this.lastTurnFarewell = isFarewell(text, this.farewells);
        this.keepCallOpen();
        const spec = this.speculative;
        this.speculative = null;
        let reply: Reply;
        if (spec !== null && sameWords(spec.userText ?? '', text) && !spec.cancelled && spec.language === language) {
            reply = spec;
        } else {
            if (spec !== null) this.discardReply(spec, 'text');
            reply = this.startReply(text, null, false, true, language);
        }
        reply.metrics.turnEndAt = turnEndAt;
        reply.metrics.eagerEndAt = eagerEndAt;
        reply.metrics.speculativeDiscarded = this.discarded.resume + this.discarded.text + this.discarded.other;
        reply.metrics.specDiscardedResume = this.discarded.resume;
        reply.metrics.specDiscardedText = this.discarded.text;
        reply.metrics.specTtsDiscarded = this.turnTts.specDiscarded;
        reply.metrics.ttsReopened = this.turnTts.reopened;
        this.resetDiscarded();
        this.commitUser(text);
        this.confirmReply(reply);
        if (turnLanguage !== null) this.onTurnLanguage(reply, turnLanguage);
        else this.trySwapStt();
    }

    /** Language events of a confirmed caller turn; the voice of a near switch is opened in advance. */
    private onTurnLanguage(reply: Reply, t: TurnLanguage): void {
        const now = this.call.clock.now();
        const base = { ts: now, callId: this.call.callId, turn: reply.turn, sinceCallStartMs: round2(now - this.callStartedAt) };
        this.call.recorder.record({
            type: 'language_detected', ...base,
            language: t.estimate.language, words: t.estimate.words, margin: t.estimate.margin,
            conversationLanguage: t.language, candidate: t.candidate,
        });
        if (t.switched !== null) {
            this.call.recorder.record({ type: 'language_switch', ...base, from: t.switched.from, to: t.switched.to, reason: t.switched.reason });
            this.call.log.info({ from: t.switched.from, to: t.switched.to, reason: t.switched.reason }, 'conversation language changed');
        }
        this.preopenFor(t);
        this.trimStandby(t);
        if (t.switched !== null) this.reopenStt(reply.turn);
        this.trySwapStt();
    }

    /** Language of a reply started before the turn is confirmed: what the confirmation would decide. */
    private speculativeLanguage(text: string): string {
        if (!this.multilingual) return this.languages.language;
        const t = this.languages.evaluate(text);
        this.preopenFor(t);
        return t.language;
    }

    private voiceFor(language: string): string {
        return this.cfg.tts.voices[language] ?? this.defaultVoice;
    }

    /** The connector's argument: omitted for the configured voice, so one language behaves as before. */
    private voiceArg(voice: string): string | undefined {
        return voice === this.defaultVoice ? undefined : voice;
    }

    /** A switch has just been decided, or is one turn away: open the new voice now. */
    private preopenFor(t: TurnLanguage): void {
        const target = t.switched !== null ? t.language : t.candidate;
        if (target !== null) this.preopen(target);
    }

    private preopen(language: string): void {
        if (!this.multilingual || !this.cfg.languages.preopenVoice || this.ending) return;
        const voice = this.voiceFor(language);
        if (voice === this.ttsVoice || this.standby?.voice === voice) return;
        this.closeStandby();
        const openedAt = this.call.clock.now();
        const standby: Standby = { voice, language, openedAt, connectMs: null, promise: Promise.resolve(null), taken: false };
        standby.promise = this.deps.tts(this.voiceArg(voice)).then(
            (tts) => {
                standby.connectMs = this.call.clock.now() - openedAt;
                if (this.ending || (!standby.taken && this.standby !== standby)) {
                    void tts.close().catch(() => undefined);
                    return null;
                }
                return tts;
            },
            (err: unknown) => {
                this.call.log.warn({ err: errorMessage(err) }, 'speech connection opened in advance failed');
                return null;
            },
        );
        this.standby = standby;
        this.usage.ttsPreopened++;
    }

    /** Drops a connection opened in advance for a switch that is no longer near. */
    private trimStandby(t: TurnLanguage): void {
        const standby = this.standby;
        if (standby === null) return;
        const wanted = [this.voiceFor(t.language), ...(t.candidate === null ? [] : [this.voiceFor(t.candidate)])];
        if (!wanted.includes(standby.voice) || standby.voice === this.ttsVoice) this.closeStandby();
    }

    private closeStandby(): void {
        const standby = this.standby;
        if (standby === null) return;
        this.standby = null;
        if (!standby.taken) void standby.promise.then((tts) => tts?.close().catch(() => undefined));
    }

    /**
     * Before a reply speaks: if its language has another voice, replace the connection. It runs
     * when the reply's first text is ready, so the previous reply's generation is over (or that
     * reply was cancelled): the voice never changes in the middle of a reply.
     */
    private ensureVoice(reply: Reply): void {
        if (!this.multilingual || reply.cancelled) return;
        const voice = this.voiceFor(reply.language);
        if (voice === this.ttsVoice) return;
        const now = this.call.clock.now();
        const old = this.tts;
        this.tts = null;
        this.carry.reset();
        this.ttsGen.chars = 0;
        this.ttsGen.samples = 0;
        if (old !== null) void old.close().catch(() => undefined);
        const standby = this.standby?.voice === voice ? this.standby : null;
        const sw: VoiceSwitch = {
            fromLanguage: this.ttsLanguage, toLanguage: reply.language, preopened: standby !== null,
            openedAt: standby?.openedAt ?? now, requestedAt: now, readyAt: null, recorded: false,
        };
        reply.voiceSwitch = sw;
        this.usage.voiceSwitches++;
        let source: Promise<TtsStream> | undefined;
        if (standby !== null) {
            standby.taken = true;
            this.standby = null;
            // Opened in advance but failed or closed meanwhile: open a new one (not counted as in advance).
            source = standby.promise.then((tts) => {
                if (tts !== null && tts.isClosed?.() !== true) return tts;
                sw.preopened = false;
                sw.openedAt = this.call.clock.now();
                return this.deps.tts(this.voiceArg(voice));
            });
        } else {
            this.closeStandby();
        }
        this.ttsLanguage = reply.language;
        void this.openTts(voice, source).then((tts) => {
            if (tts !== null) sw.readyAt = this.call.clock.now();
        });
    }

    /** Writes voice_switch once the switched reply has its first audio, or ends without. */
    private recordVoiceSwitch(reply: Reply): void {
        const sw = reply.voiceSwitch;
        if (sw === null || sw.recorded) return;
        sw.recorded = true;
        const m = reply.metrics;
        this.call.recorder.record({
            type: 'voice_switch',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            turn: reply.turn,
            fromLanguage: sw.fromLanguage,
            toLanguage: sw.toLanguage,
            preopened: sw.preopened,
            connectMs: sw.readyAt === null ? null : round2(sw.readyAt - sw.openedAt),
            waitMs: sw.readyAt === null ? null : round2(Math.max(0, sw.readyAt - sw.requestedAt)),
            confirmToFirstAudioMs: m.ttsFirstAudioAt === null || reply.userText === null || m.confirmedAt === null ? null : round2(m.ttsFirstAudioAt - m.confirmedAt),
            ttsFirstAudioMs: m.ttsFirstAudioAt === null || m.ttsStartAt === null ? null : round2(m.ttsFirstAudioAt - m.ttsStartAt),
        });
    }

    /**
     * A fixed phrase in `language`, or the Italian one (the default language) when it has no
     * translation; `language` says which one it is, so that it is spoken with the right voice.
     */
    private phrase(kind: PhraseKind, language = this.languages.language): Phrase {
        return phraseFor(this.cfg, kind, language);
    }

    /** The filler of a tool call (fakeTool.fillerText): only when one is configured. */
    private filler(language: string): Phrase | undefined {
        const base = this.cfg.fakeTool.fillerText;
        if (base === undefined) return undefined;
        const translated = this.cfg.phrases[language]?.filler;
        return translated === undefined ? { text: base, language: this.cfg.languages.default } : { text: translated, language };
    }

    /**
     * Starts a reply. `fixedText` speaks a text without the LLM (welcome). A
     * speculative reply generates text but speaks nothing until confirmed.
     */
    private startReply(userText: string | null, fixedText: string | null, speculative = false, welcome = true, language?: string): Reply {
        const now = this.call.clock.now();
        const lang = language ?? (fixedText !== null
            ? (welcome ? this.cfg.languages.default : this.languages.language)
            : this.speculativeLanguage(userText ?? ''));
        let confirm: () => void = () => undefined;
        const onConfirmed = new Promise<void>((r) => {
            confirm = r;
        });
        const reply: Reply = {
            id: this.nextReplyId++,
            turn: 0, // numbered when confirmed (speculative replies are not turns)
            userText,
            speculative,
            confirmed: false,
            onConfirmed,
            confirm,
            abort: new AbortController(),
            held: [],
            agentText: '',
            spokenChars: 0,
            messages: [],
            llmDone: false,
            ttsStarted: false,
            ttsDone: false,
            cancelled: false,
            recorded: false,
            hangupAfter: null,
            specTts: false,
            heldAudio: [],
            flushed: false,
            // Numbers in words are Italian: a reply in another language keeps its digits (cascade.tts.spokenNumbers).
            speech: this.cfg.tts.spokenNumbers && lang === 'it' ? new SpeakableText() : null,
            genChars: 0,
            genTail: 'none',
            chunksOpen: 0,
            language: lang,
            voiceSwitch: null,
            metrics: {
                startedOn: speculative ? 'eager_end' : 'end',
                eagerEndAt: null,
                turnEndAt: null,
                llmStartAt: now,
                llmFirstTextAt: null,
                ttsStartAt: null,
                ttsFirstAudioAt: null,
                speculativeDiscarded: 0,
                specDiscardedResume: 0,
                specDiscardedText: 0,
                toolCalls: 0,
                toolMs: 0,
                confirmedAt: null,
                audioReleasedAt: null,
                specTtsDiscarded: 0,
                ttsReopened: 0,
            },
        };
        if (fixedText !== null) {
            this.becomeActive(reply);
            reply.confirmed = true;
            reply.confirm();
            reply.agentText = fixedText;
            reply.llmDone = true;
            // Not an assistant message: a conversation must not open with the assistant.
            if (welcome) this.welcomeSpoken = fixedText;
            void this.speak(reply, fixedText).then(() => this.flushSpeech(reply));
            return reply;
        }
        if (!speculative) this.becomeActive(reply);
        void this.generate(reply).catch((err: unknown) => {
            if (reply.cancelled || reply.abort.signal.aborted) return;
            recordCallError(this.call, 'session', err, false);
            this.cancelReply(reply, false);
        });
        return reply;
    }

    /** A new reply replaces the previous one (normally already finished). */
    private becomeActive(reply: Reply): void {
        const previous = this.active;
        if (previous !== null && previous !== reply && !previous.cancelled && !this.isReplyFinished(previous)) {
            this.cancelReply(previous, false);
        }
        this.active = reply;
    }

    private confirmReply(reply: Reply): void {
        reply.turn = ++this.turn;
        this.becomeActive(reply);
        reply.confirmed = true;
        reply.metrics.confirmedAt = this.call.clock.now();
        reply.confirm();
        if (reply.specTts) this.releaseSpecAudio(reply);
        const held = reply.held.join('');
        reply.held = [];
        if (held !== '') void this.speak(reply, held);
        if (reply.llmDone) this.finishGeneration(reply);
    }

    private async generate(reply: Reply): Promise<void> {
        const signal = reply.abort.signal;
        for (let round = 0; round < MAX_LLM_ROUNDS; round++) {
            const messages = this.buildMessages(reply);
            let calls: LlmToolCall[] = [];
            let roundText = '';
            this.usage.llmRequests++;
            for await (const delta of this.deps.llm.stream(messages, this.tools, signal)) {
                if (signal.aborted) return;
                if (delta.kind === 'text') {
                    if (reply.metrics.llmFirstTextAt === null) reply.metrics.llmFirstTextAt = this.call.clock.now();
                    roundText += delta.text;
                    this.emitText(reply, delta.text);
                } else if (delta.kind === 'tool_calls') {
                    calls = delta.calls;
                } else {
                    this.usage.promptTokens += delta.promptTokens;
                    this.usage.completionTokens += delta.completionTokens;
                }
            }
            if (signal.aborted) return;
            if (calls.length === 0) break;
            reply.messages.push({ role: 'assistant', content: roundText, toolCalls: calls });
            // Tools run only once the turn is confirmed (an eager end may still be followed by more speech).
            if (!reply.confirmed) await Promise.race([reply.onConfirmed, abortPromise(signal)]);
            if (signal.aborted) return;
            // Inside a reply the voice cannot change: an untranslated filler is left out.
            const filler = this.filler(reply.language);
            if (filler !== undefined && filler.language === reply.language) this.emitText(reply, `${filler.text} `);
            let hangup: ChatMessage | null = null;
            for (const call of calls) {
                this.recordFunctionCall(reply, call);
                // Ministral 14B sometimes names it "termina_chiamata{}" (7 of 104 end-call calls in the E2 and F2 bench runs):
                // compare the name without what follows the identifier.
                if (this.cfg.endCall.enabled && toolName(call.name) === this.cfg.endCall.name) {
                    // No further round: the model would only say goodbye again.
                    hangup = { role: 'tool', content: '{"esito":"chiamata chiusa"}', toolCallId: call.id, name: call.name };
                    reply.messages.push(hangup);
                    continue;
                }
                const started = this.call.clock.now();
                const result = await this.runTool(call, signal);
                reply.metrics.toolCalls++;
                reply.metrics.toolMs += this.call.clock.now() - started;
                if (signal.aborted) return;
                reply.messages.push({ role: 'tool', content: result, toolCallId: call.id, name: call.name });
            }
            if (hangup !== null) {
                // Without a translation (phrases), the Italian goodbye is said with the reply's voice.
                if (reply.agentText.trim() === '') this.emitText(reply, this.phrase('goodbye', reply.language).text);
                const farewell = isFarewell(reply.userText ?? '', this.farewells);
                this.hangupAfterReply(reply, 'agent_hangup', farewell, hangup);
                break;
            }
        }
        reply.llmDone = true;
        if (reply.confirmed) this.finishGeneration(reply);
        else if (this.specTtsReply === reply) {
            // Close the speculative generation now: its audio is complete before the confirmation.
            reply.flushed = true;
            void this.flushSpeech(reply);
        }
    }

    private buildMessages(reply: Reply): ChatMessage[] {
        const wallNow = (this.deps.wallClock ?? (() => new Date()))();
        const tz = this.cfg.llm.timeZone;
        const hours = this.cfg.llm.openingHours;
        const end = this.cfg.endCall;
        const message = this.cfg.takeMessage;
        const rules = [
            ...(message.enabled ? [message.prompt.replaceAll('{name}', message.name)] : []),
            ...(end.enabled ? [endCallPrompt(end.prompt, end.name, this.phrase('thanksReply', reply.language).text)] : []),
        ];
        const system: ChatMessage = {
            role: 'system',
            content: systemPrompt({
                instructions: this.deps.settings.instructions,
                phoneStyle: this.cfg.llm.phoneStyle,
                limits: this.cfg.llm.limits,
                now: `${this.dateFormat.format(wallNow)} (fuso orario ${tz})`,
                opening: hours === undefined ? null : { summary: `${weeklySummary(hours)} ${openingState(hours, wallNow, tz)}`, calendar: calendar(hours, wallNow, tz) },
                catalog: this.cfg.llm.catalog,
                rules,
                welcome: this.welcomeSpoken,
                language: this.multilingual ? { instruction: this.cfg.languages.instruction, code: reply.language, name: languageName(reply.language) } : null,
            }),
        };
        // A speculative reply's user message is not in the history yet.
        const pendingUser: ChatMessage[] = reply.confirmed || reply.userText === null ? [] : [{ role: 'user', content: reply.userText }];
        return [system, ...this.history, ...pendingUser, ...reply.messages];
    }

    private async runTool(call: LlmToolCall, signal: AbortSignal): Promise<string> {
        const message = this.cfg.takeMessage;
        if (message.enabled && toolName(call.name) === message.name) {
            const missing = missingMessageFields(call.arguments);
            return missing.length === 0 ? message.result : JSON.stringify({ esito: 'non registrato', mancano: missing, cosa_fare: 'chiedi al cliente i dati mancanti, poi chiama di nuovo la funzione' });
        }
        const fake = this.cfg.fakeTool;
        if (call.name !== fake.name) return JSON.stringify({ errore: `funzione sconosciuta: ${call.name}` });
        await sleep(fake.delayMs, signal);
        return fake.result;
    }

    /** function_call: per argument its length and estimated language, never the text. */
    private recordFunctionCall(reply: Reply, call: LlmToolCall): void {
        const languages = [...new Set([...this.cfg.languages.enabled, 'it', 'en'])];
        const args: FunctionCallEvent['args'] = {};
        let argsValid = false;
        try {
            const parsed: unknown = JSON.parse(call.arguments);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                argsValid = true;
                for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
                    const text = typeof value === 'string' ? value : JSON.stringify(value);
                    args[key] = { chars: text.length, language: typeof value === 'string' ? estimateLanguage(value, languages).language : null };
                }
            }
        } catch {
            argsValid = false;
        }
        this.call.recorder.record({
            type: 'function_call', ts: this.call.clock.now(), callId: this.call.callId, turn: reply.turn,
            name: call.name, argsValid, args, conversationLanguage: this.languages.language,
        });
    }

    private emitText(reply: Reply, text: string): void {
        reply.agentText += text;
        if (!reply.confirmed) {
            if (this.canSynthesizeEarly(reply)) {
                if (!reply.specTts) {
                    reply.specTts = true;
                    this.specTtsReply = reply;
                    this.usage.specTtsGenerations++;
                }
                void this.speak(reply, text);
                return;
            }
            reply.held.push(text);
            return;
        }
        void this.speak(reply, text);
    }

    /**
     * cascade.speculativeTts: an unconfirmed reply may use the speech connection when no other
     * generation is on it. A reply that started holding its text keeps holding it.
     */
    private canSynthesizeEarly(reply: Reply): boolean {
        if (!this.cfg.speculativeTts || !reply.speculative || reply.cancelled) return false;
        // A reply in another voice waits for the confirmation: the voice changes between replies only.
        if (this.multilingual && this.voiceFor(reply.language) !== this.ttsVoice) return false;
        if (this.specTtsReply === reply) return true;
        if (this.specTtsReply !== null || reply.held.length > 0 || this.hold !== null) return false;
        const active = this.active;
        return active === null || active.cancelled || active.ttsDone;
    }

    /** The turn is confirmed: the speculative audio already received is played now. */
    private releaseSpecAudio(reply: Reply): void {
        if (this.specTtsReply === reply) this.specTtsReply = null;
        if (reply.heldAudio.length > 0) {
            for (const samples of reply.heldAudio) this.output.enqueue(samples);
            reply.heldAudio = [];
            reply.metrics.audioReleasedAt = this.call.clock.now();
            this.call.audio.unmute();
        }
        if (reply.ttsDone) this.output.endUtterance();
    }

    /** A discarded reply had speech generated: drop its audio; reopen the connection if still generating. */
    private dropSpecTts(reply: Reply): void {
        this.usage.specTtsDiscarded++;
        this.turnTts.specDiscarded++;
        this.usage.ttsCharsDiscarded += reply.spokenChars;
        reply.heldAudio = [];
        if (this.specTtsReply !== reply) return;
        this.specTtsReply = null;
        if (reply.ttsStarted && !reply.ttsDone) this.replaceTts();
    }

    /**
     * The connection is replaced while an unconfirmed reply was generating on it (not expected:
     * the reply only uses an idle connection). Its text goes back to the held text, spoken at
     * the confirmation as without speculative synthesis.
     */
    private abandonSpecTts(reply: Reply): void {
        this.usage.ttsCharsDiscarded += reply.spokenChars;
        reply.specTts = false;
        reply.held = reply.agentText === '' ? [] : [reply.agentText];
        reply.heldAudio = [];
        reply.spokenChars = 0;
        reply.ttsStarted = false;
        reply.ttsDone = false;
        reply.flushed = false;
        if (reply.speech !== null) reply.speech = new SpeakableText();
        reply.genChars = 0;
        reply.genTail = 'none';
        reply.chunksOpen = 0;
        reply.metrics.ttsStartAt = null;
        reply.metrics.ttsFirstAudioAt = null;
    }

    private async speak(reply: Reply, written: string): Promise<void> {
        if (reply.cancelled) return;
        // Before any await, and only here: a reply's voice is chosen at its first text, so every
        // generation of the reply (cascade.tts.chunkChars) goes to the same voice and connection.
        this.ensureVoice(reply);
        // Converted before any await: the pieces must go through in the order they were written.
        const text = reply.speech === null ? written : reply.speech.push(written);
        if (text === '') return;
        const parts = this.splitGenerations(reply, text);
        const tts = await this.ttsReady;
        if (tts === null || reply.cancelled || tts !== this.tts) return;
        await this.sendParts(reply, tts, parts);
    }

    /**
     * cascade.tts.chunkChars: a long reply is spoken as several generations, each closed at the
     * first sentence end after `chunkChars` characters. F2 phone test: in 3 of 6 replies longer than
     * 35 s the voice faded by 8-10 dB from start to end. Returns the pieces of `text`, one per
     * generation (the first continues the current one). Only for a confirmed reply: the audio of an
     * unconfirmed one is held, generation by generation.
     */
    private splitGenerations(reply: Reply, text: string): string[] {
        const limit = this.cfg.tts.chunkChars;
        const parts: string[] = [];
        let rest = text;
        if (limit > 0 && reply.confirmed) {
            // The sentence ended with the previous piece.
            if (reply.genChars >= limit && (reply.genTail === 'punct_space' || (reply.genTail === 'punct' && /^\s/.test(rest))) && rest.trim() !== '') {
                parts.push('');
                rest = rest.trimStart();
                reply.genChars = 0;
            }
            for (;;) {
                const end = /[.!?…](?=\s+\S)/gu;
                let cut = -1;
                for (let m = end.exec(rest); m !== null; m = end.exec(rest)) {
                    if (reply.genChars + m.index + 1 >= limit) {
                        cut = m.index + 1;
                        break;
                    }
                }
                if (cut < 0) break;
                parts.push(rest.slice(0, cut));
                rest = rest.slice(cut).trimStart();
                reply.genChars = 0;
            }
        }
        parts.push(rest);
        reply.genChars += rest.length;
        reply.genTail = /[.!?…]\s+$/u.test(rest) ? 'punct_space' : /[.!?…]$/u.test(rest) ? 'punct' : rest.trim() === '' ? reply.genTail : 'none';
        return parts;
    }

    /**
     * Sends the pieces, closing a generation between two. The calls are made back to back: the
     * SDK writes each message to the WebSocket when called, so they go out in this order.
     */
    private async sendParts(reply: Reply, tts: TtsStream, parts: string[]): Promise<void> {
        const sends: Promise<void>[] = [];
        parts.forEach((part, i) => {
            if (i > 0) sends.push(this.closeGeneration(reply, tts, false));
            if (part !== '') sends.push(this.sendSpeech(reply, tts, part));
        });
        await Promise.all(sends);
    }

    /** Closes the generation on the connection; `final`: the last one of the reply. */
    private async closeGeneration(reply: Reply, tts: TtsStream, final: boolean): Promise<void> {
        if (!final) reply.chunksOpen++;
        // Characters of each closed generation, for its tts_usage (the next one may start before its done).
        this.flushedChars.push(this.ttsGen.chars);
        this.ttsGen.chars = 0;
        try {
            await tts.flush();
        } catch (err) {
            if (!reply.cancelled) this.onTtsFailure(err);
        }
    }

    private async sendSpeech(reply: Reply, tts: TtsStream, text: string): Promise<void> {
        if (!reply.ttsStarted) {
            reply.ttsStarted = true;
            reply.metrics.ttsStartAt = this.call.clock.now();
        }
        reply.spokenChars += text.length;
        this.usage.ttsChars += text.length;
        this.ttsGen.chars += text.length;
        try {
            await tts.sendText(text);
        } catch (err) {
            if (!reply.cancelled) this.onTtsFailure(err);
        }
    }

    /** All text of the reply is generated and confirmed: close the speech generation. */
    private finishGeneration(reply: Reply): void {
        if (reply.userText !== null) {
            this.history.push(...reply.messages);
            if (reply.agentText.trim() !== '') this.history.push({ role: 'assistant', content: reply.agentText });
            this.trimHistory();
        }
        if (reply.flushed) {
            // Speculative generation already closed: its `done` may have come before the confirmation.
            if (reply.ttsDone) this.recordTurn(reply);
            return;
        }
        // ttsStarted is set asynchronously: text emitted just now is not counted yet.
        if (!reply.ttsStarted && reply.agentText === '') {
            // Nothing to say (empty answer): close the reply now.
            reply.ttsDone = true;
            this.recordTurn(reply);
            return;
        }
        void this.flushSpeech(reply);
    }

    private async flushSpeech(reply: Reply): Promise<void> {
        // A number held at the end of the text ("alle 13.") is spoken now.
        const tail = reply.speech === null ? '' : reply.speech.end();
        const parts = tail === '' ? [] : this.splitGenerations(reply, tail);
        const tts = await this.ttsReady;
        if (tts === null || reply.cancelled || tts !== this.tts) return;
        await Promise.all([this.sendParts(reply, tts, parts), this.closeGeneration(reply, tts, true)]);
    }

    private setTts(tts: TtsStream): void {
        this.tts = tts;
        this.ttsReady = Promise.resolve(tts);
        void this.listenTts(tts);
    }

    private async listenTts(tts: TtsStream): Promise<void> {
        try {
            for await (const event of tts.events()) {
                if (tts !== this.tts) return; // replaced after a cancelled reply
                const reply = this.active;
                // A speculative generation on the connection: its audio is held until the confirmation.
                const spec = this.specTtsReply;
                if (spec !== null && event.kind !== 'error') {
                    if (event.kind === 'audio') {
                        const samples = this.carry.push(event.pcm);
                        this.usage.ttsSamples += samples.length;
                        this.ttsGen.samples += samples.length;
                        if (spec.metrics.ttsFirstAudioAt === null) spec.metrics.ttsFirstAudioAt = this.call.clock.now();
                        spec.heldAudio.push(samples);
                    } else {
                        this.carry.reset();
                        spec.ttsDone = true;
                        this.recordTtsUsage(event, true);
                    }
                    continue;
                }
                if (event.kind === 'audio') {
                    const samples = this.carry.push(event.pcm);
                    this.usage.ttsSamples += samples.length;
                    this.ttsGen.samples += samples.length;
                    if (reply === null || reply.cancelled) continue;
                    if (reply.metrics.ttsFirstAudioAt === null) {
                        reply.metrics.ttsFirstAudioAt = this.call.clock.now();
                        this.call.audio.unmute();
                        this.recordVoiceSwitch(reply);
                    }
                    this.output.enqueue(samples);
                } else if (event.kind === 'done') {
                    this.carry.reset();
                    this.recordTtsUsage(event, false);
                    this.output.endUtterance();
                    if (reply !== null && !reply.cancelled && !reply.ttsDone) {
                        // One of the reply's generations before its last (cascade.tts.chunkChars).
                        if (reply.chunksOpen > 0) {
                            reply.chunksOpen--;
                            continue;
                        }
                        reply.ttsDone = true;
                        this.recordTurn(reply);
                    }
                } else {
                    this.onTtsFailure(new Error(event.message));
                    return;
                }
            }
            if (tts === this.tts && !this.ending) this.onTtsFailure(new Error('speech connection closed'));
        } catch (err) {
            if (tts === this.tts && !this.ending) this.onTtsFailure(err);
        }
    }

    /** One generation closed by the provider: its usage as sent, against what we sent. */
    private recordTtsUsage(event: Extract<TtsEvent, { kind: 'done' }>, speculative: boolean): void {
        const record: TtsUsageEvent = {
            type: 'tts_usage',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            usage: event.usage?.value ?? null,
            usageSource: event.usage?.source ?? 'none',
            charsSent: this.flushedChars.shift() ?? this.ttsGen.chars,
            audioMs: round2((this.ttsGen.samples / this.cfg.tts.sampleRate) * 1000),
            speculative,
        };
        this.call.recorder.record(record);
        this.ttsGen.samples = 0;
    }

    private onTtsFailure(err: unknown): void {
        if (this.ending) return;
        recordCallError(this.call, 'session', err, true);
        this.fatal?.('tts_failed');
    }

    /** A generation cannot be cancelled on the connection: replace the connection. */
    private replaceTts(): void {
        const old = this.tts;
        this.tts = null;
        this.carry.reset();
        // The generation in progress is lost with the connection: no done, no tts_usage for it.
        this.ttsGen.chars = 0;
        this.ttsGen.samples = 0;
        this.flushedChars = [];
        this.usage.ttsReopened++;
        this.turnTts.reopened++;
        const spec = this.specTtsReply;
        if (spec !== null) {
            this.specTtsReply = null;
            if (!spec.cancelled) this.abandonSpecTts(spec);
        }
        if (old !== null) void old.close().catch(() => undefined);
        if (this.ending) return;
        void this.openTts(this.ttsVoice);
    }

    /**
     * Opens (or takes from `source`) the connection that replaces the current one. A connection
     * that opens after a newer replacement, or after the call ended, is closed at once.
     */
    private openTts(voice: string, source?: Promise<TtsStream>): Promise<TtsStream | null> {
        const epoch = ++this.ttsEpoch;
        this.ttsVoice = voice;
        const ready = (source ?? this.deps.tts(this.voiceArg(voice))).then(
            (tts) => {
                if (this.ending || epoch !== this.ttsEpoch) {
                    void tts.close().catch(() => undefined);
                    return null;
                }
                this.setTts(tts);
                return tts;
            },
            (err: unknown) => {
                if (epoch === this.ttsEpoch) this.onTtsFailure(err);
                return null;
            },
        );
        this.ttsReady = ready;
        return ready;
    }

    private isReplyAudible(reply: Reply): boolean {
        return reply.ttsStarted && (!reply.ttsDone || this.output.queuedMs > 0);
    }

    private isReplyFinished(reply: Reply): boolean {
        return reply.llmDone && reply.ttsDone && this.output.queuedMs === 0;
    }

    /**
     * Stops a reply: no more text, nothing more played. `bargeIn` = the caller
     * talked over it (measured as an interruption, 3CX buffer cleared).
     */
    private cancelReply(reply: Reply, bargeIn: boolean): void {
        if (reply.cancelled) return;
        if (this.hold?.reply === reply) this.endHold('replaced', countWords(this.userText));
        reply.cancelled = true;
        reply.abort.abort();
        const now = this.call.clock.now();
        const generating = reply.ttsStarted && !reply.ttsDone;
        if (reply === this.active) {
            this.output.clear();
            this.output.resume();
            if (bargeIn) {
                this.call.meter.onAgentStateChanged('speaking', 'listening', now);
                this.call.audio.interrupt(now);
            }
            if (generating) this.replaceTts();
        }
        if (reply.confirmed && reply.userText !== null && !reply.llmDone && reply.agentText.trim() !== '') {
            // Keep what the caller may have heard so the model knows where it stopped.
            this.history.push({ role: 'assistant', content: reply.agentText });
            this.trimHistory();
        }
        if (reply.confirmed) this.recordTurn(reply);
        this.call.log.debug({ reply: reply.id, bargeIn }, 'reply cancelled');
    }

    private discardSpeculative(reason: DiscardReason): void {
        const spec = this.speculative;
        if (spec === null) return;
        this.speculative = null;
        this.discardReply(spec, reason);
    }

    private discardReply(reply: Reply, reason: DiscardReason): void {
        if (reply.cancelled) return;
        reply.cancelled = true;
        reply.abort.abort();
        this.discarded[reason]++;
        if (reply.specTts) this.dropSpecTts(reply);
    }

    private resetDiscarded(): void {
        this.discarded.resume = 0;
        this.discarded.text = 0;
        this.discarded.other = 0;
        this.turnTts.specDiscarded = 0;
        this.turnTts.reopened = 0;
    }

    /** A caller who heard the reply must say `minWords`; one who did not is taking a new turn with any word. */
    private wordsToConfirm(hold: Hold): number {
        return hold.audible ? this.cfg.bargeIn.minWords : 1;
    }

    /** Pauses the reply at once; words, the turn end or a timer decide what follows. */
    private startHold(reply: Reply, source: Hold['source'], at = this.call.clock.now()): void {
        const current = this.hold;
        if (current !== null) {
            if (source === 'stt') current.sttTurn = true;
            return;
        }
        const audible = this.isReplyAudible(reply);
        this.output.pause();
        // The local barge-in has already cleared 3CX; a turn from the transcription has not.
        if (audible && source === 'stt') this.call.audio.clearOutput();
        const hold: Hold = { reply, at, source, audible, sttTurn: source === 'stt', lateTurnEndAt: null, timer: null };
        this.hold = hold;
        this.scheduleHoldCheck(hold, this.cfg.bargeIn.resumeAfterMs);
        this.call.log.debug({ reply: reply.id, source, audible }, 'reply paused');
    }

    private scheduleHoldCheck(hold: Hold, ms: number): void {
        if (hold.timer !== null) clearTimeout(hold.timer);
        hold.timer = setTimeout(() => this.onHoldTimer(hold), ms);
    }

    /**
     * Resumes a paused reply when nothing confirms the barge-in: no transcription turn
     * (only the local VAD heard something), no late words after an empty turn end, an open
     * turn still without words, or a turn that does not end.
     */
    private onHoldTimer(hold: Hold): void {
        if (this.hold !== hold) return;
        hold.timer = null;
        const elapsed = this.call.clock.now() - hold.at;
        const words = countWords(this.userText);
        const resume = !hold.sttTurn
            || hold.lateTurnEndAt !== null
            || (words === 0 && elapsed >= HOLD_NO_WORDS_MS)
            || elapsed >= HOLD_MAX_MS;
        if (!resume) {
            this.scheduleHoldCheck(hold, HOLD_CHECK_MS);
            return;
        }
        // Late words too few to interrupt belong to the ended turn, not to the next one.
        if (hold.lateTurnEndAt !== null) this.userText = '';
        this.endHold('resumed', words);
    }

    private onCallerActivity(): void {
        this.lastActivityAt = this.call.clock.now();
        this.idleAsked = false;
    }

    /**
     * cascade.idle: after `promptAfterMs` of silence on both sides ask whether the caller is
     * still there; after `hangupAfterMs` more, say goodbye and hang up. The agent's own speech
     * and a caller turn in progress count as activity.
     */
    private checkIdle(): void {
        if (this.ending || this.hangupTimer !== null) return;
        const now = this.call.clock.now();
        // The caller cannot be heard while the transcription reconnects: their silence means nothing.
        if (this.sttDown !== null) {
            this.lastActivityAt = now;
            return;
        }
        const active = this.active;
        const busy = (active !== null && !active.cancelled && !this.isReplyFinished(active))
            || this.hold !== null || this.settleTimer !== null || this.speculative !== null || this.userText !== '';
        if (busy) {
            this.lastActivityAt = now;
            return;
        }
        // Nobody speaks: a transcription stream in the new language can take the audio now.
        this.trySwapStt();
        const { idle } = this.cfg;
        const silentMs = now - this.lastActivityAt;
        const farewellSilence = this.cfg.endCall.farewellSilenceMs;
        if (this.lastTurnFarewell && farewellSilence > 0 && silentMs >= farewellSilence) {
            // The caller said goodbye, the agent answered, nobody speaks: the model forgot to hang up.
            this.recordEndCall({ reason: 'farewell_silence', farewell: true, waitMs: farewellSilence }, 'hung_up');
            this.call.log.info({ reason: 'farewell_silence' }, 'agent hangs up');
            this.endCall?.('farewell_silence');
            return;
        }
        if (!this.idleAsked && silentMs >= idle.promptAfterMs) {
            this.idleAsked = true;
            this.lastActivityAt = now;
            // In the history, so that a "sì" after the question has its context.
            this.sayNotice(this.phrase('idlePrompt'));
        } else if (this.idleAsked && silentMs >= idle.hangupAfterMs) {
            const goodbye = this.phrase('idleGoodbye');
            const reply = this.startReply(null, goodbye.text, false, false, goodbye.language);
            this.hangupAfterReply(reply, 'idle_hangup');
        }
    }

    /**
     * Hangs up once `reply` has been played and `waitMs` more have passed. A barge-in that cancels
     * the reply, or a caller turn confirmed meanwhile, keeps the call open (keepCallOpen). A caller
     * still talking when the wait ends is waited for, up to endCall.maxTalkWaitMs.
     * `farewell` false (the model hung up on "grazie"): the wait is endCall.unconfirmedWaitMs.
     */
    private hangupAfterReply(reply: Reply, reason: string, farewell: boolean | null = null, toolMessage: ChatMessage | null = null): void {
        const end = this.cfg.endCall;
        const waitMs = farewell === false ? Math.max(end.afterSpeechMs, end.unconfirmedWaitMs) : end.afterSpeechMs;
        const pending: PendingHangup = { reply, reason, farewell, waitMs, toolMessage };
        reply.hangupAfter = reason;
        this.pendingHangup = pending;
        const live = (): boolean => !this.ending && !reply.cancelled && this.pendingHangup === pending;
        const check = (): void => {
            this.hangupTimer = null;
            if (!live()) return;
            if (!this.isReplyFinished(reply)) {
                this.hangupTimer = setTimeout(check, HANGUP_CHECK_MS);
                return;
            }
            const playedAt = this.call.clock.now();
            const drop = (): void => {
                this.hangupTimer = null;
                if (!live()) return;
                if (this.isCallerTalking() && this.call.clock.now() - playedAt < waitMs + end.maxTalkWaitMs) {
                    this.hangupTimer = setTimeout(drop, HANGUP_CHECK_MS);
                    return;
                }
                this.pendingHangup = null;
                this.recordEndCall(pending, 'hung_up');
                this.call.log.info({ reason, farewell }, 'agent hangs up');
                this.endCall?.(reason);
            };
            this.hangupTimer = setTimeout(drop, waitMs);
        };
        if (this.hangupTimer !== null) clearTimeout(this.hangupTimer);
        this.hangupTimer = setTimeout(check, HANGUP_CHECK_MS);
    }

    /** A caller turn after a goodbye: no hang-up, and the model is told the call goes on. */
    private keepCallOpen(): void {
        const pending = this.pendingHangup;
        if (pending === null) return;
        this.pendingHangup = null;
        if (this.hangupTimer !== null) {
            clearTimeout(this.hangupTimer);
            this.hangupTimer = null;
        }
        pending.reply.hangupAfter = null;
        if (pending.toolMessage !== null) pending.toolMessage.content = KEPT_OPEN_RESULT;
        this.recordEndCall(pending, 'kept_open');
        this.call.log.info({ reason: pending.reason, farewell: pending.farewell }, 'caller went on after the goodbye: call kept open');
    }

    private recordEndCall(pending: Pick<PendingHangup, 'reason' | 'farewell' | 'waitMs'>, outcome: CascadeEndCallEvent['outcome']): void {
        const event: CascadeEndCallEvent = {
            type: 'cascade_end_call',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            reason: pending.reason,
            farewell: pending.farewell,
            waitMs: pending.waitMs,
            outcome,
        };
        this.call.recorder.record(event);
    }

    /** Transcription events without their text: kind and length only. */
    private traceStt(kind: string, chars: number): void {
        this.call.recorder.record({ type: 'stt_trace', ts: this.call.clock.now(), callId: this.call.callId, kind, chars });
    }

    /** Enough words over the paused reply: it was a real interruption. */
    private confirmBargeIn(): void {
        const hold = this.hold;
        if (hold === null) return;
        this.endHold('cancelled', countWords(this.userText));
        this.cancelReply(hold.reply, hold.audible);
    }

    private endHold(outcome: CascadeBargeInEvent['outcome'], words: number): void {
        const hold = this.hold;
        if (hold === null) return;
        this.hold = null;
        if (hold.timer !== null) clearTimeout(hold.timer);
        this.output.resume();
        const event: CascadeBargeInEvent = {
            type: 'cascade_barge_in',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            at: hold.at,
            source: hold.source,
            audible: hold.audible,
            sttTurn: hold.sttTurn,
            outcome,
            words,
            decidedMs: round2(this.call.clock.now() - hold.at),
        };
        this.call.recorder.record(event);
        this.call.log.debug({ reply: hold.reply.id, outcome, words }, 'barge-in decided');
    }

    /** Two caller turns in a row (the reply in between was cut before any text) become one message. */
    private commitUser(text: string): void {
        const last = this.history.at(-1);
        if (last?.role === 'user') last.content = `${last.content} ${text}`;
        else this.history.push({ role: 'user', content: text });
        this.trimHistory();
    }

    /** Keeps the last messages, starting at a user message (no orphan tool messages). */
    private trimHistory(): void {
        const max = this.cfg.llm.maxHistoryMessages;
        if (this.history.length <= max) return;
        let start = this.history.length - max;
        while (start < this.history.length && this.history[start]?.role !== 'user') start++;
        this.history.splice(0, start);
    }

    private recordTurn(reply: Reply): void {
        if (reply.userText === null || reply.recorded) return; // welcome message, or already written
        reply.recorded = true;
        const m = reply.metrics;
        const event: CascadeTurnEvent = {
            type: 'cascade_turn',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            turn: reply.turn,
            startedOn: m.startedOn,
            eagerEndAt: m.eagerEndAt,
            turnEndAt: m.turnEndAt,
            llmStartAt: m.llmStartAt,
            llmFirstTextAt: m.llmFirstTextAt,
            ttsStartAt: m.ttsStartAt,
            ttsFirstAudioAt: m.ttsFirstAudioAt,
            speculativeDiscarded: m.speculativeDiscarded,
            specDiscardedResume: m.specDiscardedResume,
            specDiscardedText: m.specDiscardedText,
            toolCalls: m.toolCalls,
            toolMs: round2(m.toolMs),
            cancelled: reply.cancelled,
            userChars: reply.userText.length,
            agentChars: reply.agentText.length,
            firstSentenceChars: firstSentenceLength(reply.agentText),
            speculativeTts: reply.specTts,
            audioReadyBeforeConfirm: reply.specTts && m.ttsFirstAudioAt !== null && m.confirmedAt !== null && m.ttsFirstAudioAt <= m.confirmedAt,
            audioReleasedAt: m.audioReleasedAt,
            specTtsSavedMs: round2(specTtsSaved(reply)),
            specTtsDiscarded: m.specTtsDiscarded,
            ttsReopened: m.ttsReopened,
        };
        if (this.multilingual) {
            event.language = reply.language;
            event.replyLanguage = estimateLanguage(reply.agentText, this.cfg.languages.enabled).language;
            event.voiceSwitched = reply.voiceSwitch !== null;
        }
        this.call.recorder.record(event);
        this.recordVoiceSwitch(reply);
    }

    private async shutdown(): Promise<void> {
        this.ending = true;
        this.closeStandby();
        this.dropSttOpening();
        if (this.settleTimer !== null) clearTimeout(this.settleTimer);
        if (this.idleTimer !== null) clearInterval(this.idleTimer);
        if (this.hangupTimer !== null) clearTimeout(this.hangupTimer);
        if (this.sttDown?.timer != null) clearTimeout(this.sttDown.timer);
        this.endHold('call_ended', countWords(this.userText));
        for (const reply of [this.active, this.speculative]) {
            if (reply !== null && !reply.cancelled) {
                reply.cancelled = true;
                reply.abort.abort();
                if (reply.specTts && !reply.confirmed) {
                    this.usage.specTtsDiscarded++;
                    this.usage.ttsCharsDiscarded += reply.spokenChars;
                }
                if (reply.confirmed && !this.isReplyFinished(reply)) this.recordTurn(reply);
            }
        }
        this.output.stop();
        await this.call.audio.stop();
        const stt = this.stt;
        if (stt !== null) {
            // Ask for the final usage, but never wait long for it.
            await stt.end().catch(() => undefined);
            await Promise.race([this.sttDone.promise, sleep(STT_DONE_TIMEOUT_MS)]);
            await stt.close().catch((err: unknown) => this.call.log.warn({ err: errorMessage(err) }, 'transcription close failed'));
        }
        const tts = this.tts ?? (await this.ttsReady.catch(() => null));
        if (tts !== null) await tts.close().catch((err: unknown) => this.call.log.warn({ err: errorMessage(err) }, 'speech close failed'));
        this.tts = null;
    }

    private recordUsage(durationMs: number): void {
        const u = this.usage;
        // Measured from what was sent: the provider's usage is in whole seconds.
        const sttAudioMs = (u.sttBytes / 2 / this.cfg.stt.sampleRate) * 1000;
        const ttsAudioMs = (u.ttsSamples / this.cfg.tts.sampleRate) * 1000;
        const event: CallUsageEvent = {
            type: 'call_usage',
            ts: this.call.clock.now(),
            callId: this.call.callId,
            engine: 'cascade',
            durationMs: round2(durationMs),
            sttAudioMs: round2(sttAudioMs),
            llmRequests: u.llmRequests,
            llmPromptTokens: u.promptTokens,
            llmCompletionTokens: u.completionTokens,
            ttsChars: u.ttsChars,
            ttsCharsDiscarded: u.ttsCharsDiscarded,
            specTtsGenerations: u.specTtsGenerations,
            specTtsDiscarded: u.specTtsDiscarded,
            ttsReopened: u.ttsReopened,
            ttsAudioMs: round2(ttsAudioMs),
        };
        if (this.multilingual) {
            event.voiceSwitches = u.voiceSwitches;
            event.ttsPreopened = u.ttsPreopened;
            event.sttReopened = u.sttReopened;
        }
        if (u.sttAudioSeconds !== null) event.sttUsageAudioSeconds = u.sttAudioSeconds;
        const p = this.deps.pricing;
        if (p !== undefined) {
            event.estimatedCost = round6(
                (sttAudioMs / 60_000) * p.sttPerMinute
                + (u.promptTokens / 1e6) * p.llmInputPerMillionTokens
                + (u.completionTokens / 1e6) * p.llmOutputPerMillionTokens
                + (u.ttsChars / 1e6) * p.ttsPerMillionChars,
            );
        }
        this.call.recorder.record(event);
    }
}

/**
 * Gain of speculative synthesis on the first audio: without it, synthesis would have started
 * at the confirmation and taken the same time to the first audio. 0 if it did not start earlier.
 */
function specTtsSaved(reply: Reply): number {
    const m = reply.metrics;
    if (!reply.specTts || m.ttsStartAt === null || m.confirmedAt === null || m.ttsFirstAudioAt === null) return 0;
    return Math.max(0, Math.min(m.confirmedAt - m.ttsStartAt, m.ttsFirstAudioAt - m.ttsStartAt));
}

function round6(v: number): number {
    return Math.round(v * 1e6) / 1e6;
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done(): void {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
    });
}

function abortPromise(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
    });
}

/** Opens a connection, giving up after `ms`; one that opens later is closed. */
async function connectWithin<T extends { close(): Promise<void> }>(connect: () => Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pending = connect();
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`connection not open after ${ms} ms`)), ms);
    });
    try {
        return await Promise.race([pending, timeout]);
    } catch (err) {
        pending.then((c) => void c.close().catch(() => undefined), () => undefined);
        throw err;
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

export { catalogText } from './prompt.ts';

/**
 * take_message arguments that are missing or empty (cascade.takeMessage): nome and messaggio
 * always; telefono and fascia_oraria when ricontatto is true. A message needs no number. The
 * model gets them back instead of "registered", so it asks the caller (F2 rule: never a callback
 * with an empty number or time slot).
 */
export function missingMessageFields(argsJson: string): string[] {
    let args: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(argsJson);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
        // Not JSON: every required field is missing.
    }
    const filled = (key: string): boolean => typeof args[key] === 'string' && (args[key] as string).trim() !== '';
    const callback = args['ricontatto'] === true || args['ricontatto'] === 'true';
    const required = ['nome', 'messaggio', ...(callback ? ['telefono', 'fascia_oraria'] : [])];
    return required.filter((key) => !filled(key));
}
