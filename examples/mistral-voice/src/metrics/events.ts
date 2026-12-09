/**
 * Metric events written as JSON Lines. Every event carries `ts`, an epoch
 * timestamp in milliseconds with sub-millisecond resolution (see clock.ts).
 *
 * `side` tells which process observed the event:
 * - `agent`: the bridge (3CX <-> Mistral), measures bridge + provider;
 * - `bot`: the synthetic caller, measures end-to-end through the PBX.
 */
export type Side = 'agent' | 'bot';

export type Scenario = 'concurrency' | 'interruption';

export interface ProcessSampleEvent {
    type: 'process_sample';
    ts: number;
    process: Side | 'probe' | 'bench';
    /** CPU time over wall time, in percent of one core (can exceed 100). */
    cpuPct: number;
    rssMb: number;
    heapUsedMb: number;
    externalMb: number;
    eldP50Ms: number;
    eldP99Ms: number;
    eldMaxMs: number;
    activeCalls: number;
    /**
     * Date.now() minus the process clock (since 2026-12-04). The clock is fixed to the wall
     * clock when the process starts; this shows how far the two drifted since (NTP steps),
     * so timestamps of two processes on the same host can be put on one reference.
     */
    wallMinusClockMs?: number;
}

export interface RunMarkerEvent {
    type: 'run_marker';
    ts: number;
    runId: string;
    phase: 'start' | 'end';
    scenario: Scenario;
    calls: number;
    /** End marker only (absent before 2026-12-04): completed, run_timeout (safety deadline) or aborted (signal). */
    outcome?: 'completed' | 'run_timeout' | 'aborted';
    /** End marker only: calls still running when the bot gave up waiting for them. */
    callsLeft?: number;
}

export interface CallStartedEvent {
    type: 'call_started';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
}

export interface SessionReadyEvent {
    type: 'session_ready';
    ts: number;
    callId: string;
    /**
     * managed: REST session creation. cascade: realtime transcription WebSocket
     * open (session created).
     */
    initMs: number;
    /** managed: WebRTC join. cascade: realtime speech WebSocket open (session updated). */
    connectMs: number;
    serverHost: string;
    /** Absent in phase-0 files (always the managed session then). */
    engine?: 'managed' | 'cascade';
}

export type CallStage = 'setup' | 'init' | 'connect' | 'session' | 'pbx' | 'audio' | 'scenario';

export interface CallErrorEvent {
    type: 'call_error';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    stage: CallStage;
    code: string;
    message: string;
    fatal: boolean;
}

export interface CallEndedEvent {
    type: 'call_ended';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    reason: string;
    durationMs: number;
    /** Agent side only: frames written to 3CX and frames dropped. */
    framesOut?: number;
    framesDroppedSilent?: number;
    framesDroppedGate?: number;
    /** Agent side only: largest gap between two agent output frames while the agent was speaking. */
    outFrameGapMaxMs?: number;
    /** Agent side only: agent frame levels, 5 dB bins keyed by lower edge ("zero" = all-zero frames). */
    outLevelHistDbfs?: Record<string, number>;
    /** Agent side only: caller frame levels, same bins (absent in files before 2026-12-03). */
    inLevelHistDbfs?: Record<string, number>;
    /** Agent side only: output buffer overflows (writer buffer above the configured cap). */
    outputOverflows?: number;
    /** Agent side only: caller frames dropped because the provider was not consuming (mostly before the agent joined). */
    inputFramesDropped?: number;
    /** Barge-ins on which the bridge muted the agent itself (bridge.localBargeInMuteMs > 0). */
    localBargeIns?: number;
}

export interface TurnLatencyEvent {
    type: 'turn_latency';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    /** End of caller speech. */
    t0: number;
    /** First agent audio. */
    t1: number;
    latencyMs: number;
}

/**
 * Bot only, one per answered turn (since 2026-12-04): the data needed to split the
 * bot-side latency into outbound path, agent and return path. `turn_latency` is
 * unchanged; this event adds what it lacks.
 */
export interface BotTurnEvent {
    type: 'bot_turn';
    ts: number;
    callId: string;
    runId: string;
    /** 3CX call id of the bot's leg (`participant.info.callid`); the agent writes it in its callId. */
    pbxCallId: number | null;
    turn: number;
    prompt: string;
    /** Silence at the end of the prompt WAV, after its last frame at or above the VAD threshold. */
    promptTrailingSilenceMs: number;
    /** Last prompt frame handed to the PBX (same as turn_latency.t0). */
    t0: number;
    /** End of the prompt's speech: t0 - promptTrailingSilenceMs (comparable with the agent's VAD end of speech). */
    speechEndAt: number;
    /** First agent audio heard (same as turn_latency.t1). */
    t1: number;
    /** Receive lag (see BotRxTimingEvent) of the latest frame when the answer was heard. */
    rxLagMs: number | null;
}

/**
 * Bot only, one per call (since 2026-12-04): how the audio received from the PBX
 * departs from real time. Lag of frame n = arrival(n) - (arrival(0) + n x 20 ms).
 */
export interface BotRxTimingEvent {
    type: 'bot_rx_timing';
    ts: number;
    callId: string;
    runId: string;
    pbxCallId: number | null;
    frames: number;
    firstFrameAt: number;
    lastFrameAt: number;
    lagP50Ms: number;
    lagP95Ms: number;
    lagMaxMs: number;
    lagMinMs: number;
    lagFinalMs: number;
    /** Inter-arrival times of 100 ms or more. */
    gaps: number;
    gapMaxMs: number;
    /** Groups of 5 or more frames (100 ms of audio) arriving within 20 ms. */
    bursts: number;
    burstMaxFrames: number;
    /** The first 20 bursts: arrival, silence before, frames. */
    burstLog: { at: number; gapMs: number; frames: number }[];
}

export interface InterruptionEvent {
    type: 'interruption';
    ts: number;
    side: Side;
    callId: string;
    runId?: string;
    /** Start of caller speech while the agent was talking. */
    bargeInAt: number;
    /** End of the last agent audio frame after the barge-in, null if the agent never stopped within the window. */
    agentSilentAt: number | null;
    timeToSilenceMs: number | null;
    /** Agent side only: when the provider reported speaking -> not speaking. */
    stateChangeAt?: number | null;
}

/**
 * Cascade engine only: where the time of one agent reply goes. All instants are
 * clock timestamps (ms); null when the step did not happen. The reference for
 * comparing engines stays `turn_latency` (same meter for both).
 */
export interface CascadeTurnEvent {
    type: 'cascade_turn';
    ts: number;
    callId: string;
    turn: number;
    /** What started the LLM: the eager end (speculative) or the confirmed end. */
    startedOn: 'eager_end' | 'end';
    eagerEndAt: number | null;
    /** `turn.end` received from the transcription stream. */
    turnEndAt: number | null;
    llmStartAt: number;
    llmFirstTextAt: number | null;
    /**
     * First text handed to the speech stream: never before the turn is confirmed, except
     * with `cascade.speculativeTts` (then `ttsFirstAudioAt` may precede the confirmation too).
     */
    ttsStartAt: number | null;
    ttsFirstAudioAt: number | null;
    /** Speculative answers discarded because the caller went on (`turn.resume`) or said more. */
    speculativeDiscarded: number;
    /** ...of which after a `turn.resume` (absent before 2026-12-03 evening). */
    specDiscardedResume?: number;
    /** ...of which because the words changed after the eager end (restarted or not reused). */
    specDiscardedText?: number;
    toolCalls: number;
    toolMs: number;
    /** The reply was cut by a barge-in or the end of the call. */
    cancelled: boolean;
    userChars: number;
    agentChars: number;
    /** Characters of the reply up to the end of its first sentence (since 2026-12-04 evening). */
    firstSentenceChars?: number;
    /**
     * Speculative synthesis (`cascade.speculativeTts`, since 2026-12-04 evening; present
     * only when the option is on): the reply was synthesized before the turn was confirmed.
     */
    speculativeTts?: boolean;
    /** The speculative audio had arrived when the turn was confirmed. */
    audioReadyBeforeConfirm?: boolean;
    /** Held speculative audio handed to the output (null: not speculative or no audio). */
    audioReleasedAt?: number | null;
    /**
     * Estimated gain on the first audio: min(confirmation - synthesis start, synthesis
     * time to first audio). 0 when the synthesis did not start before the confirmation.
     */
    specTtsSavedMs?: number;
    /** Speculative syntheses discarded in this caller turn (resume, changed words). */
    specTtsDiscarded?: number;
    /** Speech connections reopened in this caller turn because a generation was discarded. */
    ttsReopened?: number;
    /** Conversation language the reply was asked in (only with more than one language, phase 0c). */
    language?: string;
    /** Language estimated locally on the reply text (null: undecided), to check voice and text agree. */
    replyLanguage?: string | null;
    /** The voice changed for this reply (see voice_switch). */
    voiceSwitched?: boolean;
}

/**
 * Cascade engine with more than one language (phase 0c): language estimated locally on a
 * confirmed caller turn, from its function words. Counts only, never the text.
 */
export interface LanguageDetectedEvent {
    type: 'language_detected';
    ts: number;
    callId: string;
    /** Caller turn number (the reply's turn). */
    turn: number;
    sinceCallStartMs: number;
    /** Estimated language of the turn; null when no function word decides ("ok", a name). */
    language: string | null;
    words: number;
    /** Function words of `language` minus those of the runner-up. */
    margin: number;
    /** Conversation language after the turn. */
    conversationLanguage: string;
    /** A language one turn from a switch, if any. */
    candidate: string | null;
}

/** The conversation language changed (phase 0c). */
export interface LanguageSwitchEvent {
    type: 'language_switch';
    ts: number;
    callId: string;
    turn: number;
    sinceCallStartMs: number;
    from: string;
    to: string;
    /** long_turn: one turn long enough; consecutive: several turns in a row. */
    reason: 'long_turn' | 'consecutive';
}

/**
 * The speech connection was replaced by one with another voice, for a reply in another
 * language (phase 0c). Written when the reply's first audio arrives (or when it ends without).
 */
export interface VoiceSwitchEvent {
    type: 'voice_switch';
    ts: number;
    callId: string;
    /** Caller turn of the reply; 0 for a fixed phrase (idle question, goodbye). */
    turn: number;
    fromLanguage: string;
    toLanguage: string;
    /** The connection had been opened in advance (cascade.languages.preopenVoice). */
    preopened: boolean;
    /** Time to open the new connection. */
    connectMs: number | null;
    /** How long the reply waited for the connection before sending its first text (0 = it was ready). */
    waitMs: number | null;
    /** Turn confirmed -> first audio of the reply (null for a fixed phrase or without audio). */
    confirmToFirstAudioMs: number | null;
    /** First text sent -> first audio, on the new connection. */
    ttsFirstAudioMs: number | null;
}

/** The transcription stream was replaced by one in the conversation language (cascade.languages.reopenStt). */
export interface SttSwitchEvent {
    type: 'stt_switch';
    ts: number;
    callId: string;
    /** Caller turn that switched the language. */
    turn: number;
    from: string;
    to: string;
    /** Time to open the new stream. */
    connectMs: number;
    /** Ready -> audio moved to it (waits while the caller is speaking). */
    waitMs: number;
}

/** A function called by the model (cascade engine): argument sizes and languages, never their text. */
export interface FunctionCallEvent {
    type: 'function_call';
    ts: number;
    callId: string;
    turn: number;
    name: string;
    /** The arguments parsed as a JSON object. */
    argsValid: boolean;
    /** Per argument: characters and language estimated locally (null: undecided, e.g. a number). */
    args: Record<string, { chars: number; language: string | null }>;
    /** Conversation language when the function was called. */
    conversationLanguage: string;
}

/**
 * Cascade engine only: a possible barge-in. The reply is paused at `at`; after
 * `decidedMs` it is cancelled (the transcription confirmed words) or resumed
 * (background voice, noise, a one-word backchannel).
 */
export interface CascadeBargeInEvent {
    type: 'cascade_barge_in';
    ts: number;
    callId: string;
    at: number;
    /** local: the bridge's VAD heard the caller; stt: the transcription opened a turn. */
    source: 'local' | 'stt';
    /** The caller could hear the reply when it was paused. */
    audible: boolean;
    /** The transcription opened a turn while the reply was paused. */
    sttTurn: boolean;
    outcome: 'cancelled' | 'resumed' | 'replaced' | 'call_ended';
    /** Words transcribed in the caller's turn when it was decided. */
    words: number;
    decidedMs: number;
}

/**
 * Cascade engine only: the agent decided to hang up (end-call function or idle goodbye). After
 * the goodbye it waits `waitMs`; `kept_open` = the caller spoke meanwhile and the call goes on.
 */
export interface CascadeEndCallEvent {
    type: 'cascade_end_call';
    ts: number;
    callId: string;
    reason: string;
    /** The caller's last turn had a farewell (cascade.endCall.farewells); null for the idle goodbye. */
    farewell: boolean | null;
    waitMs: number;
    outcome: 'hung_up' | 'kept_open';
}

/**
 * Cascade engine only: the transcription connection was lost during the call. `recovered`: a new
 * connection after `attempts` tries and `downMs`; `gave_up`: the agent apologized and hung up.
 */
export interface SttRecoveryEvent {
    type: 'stt_recovery';
    ts: number;
    callId: string;
    outcome: 'recovered' | 'gave_up';
    attempts: number;
    downMs: number;
    /** The agent told the caller about the technical problem while reconnecting. */
    apologized: boolean;
    /** The caller was talking when the connection was lost (the turn was dropped). */
    turnLost: boolean;
}

/** Cascade engine with `cascade.traceStt` only: one transcription event, without its text. */
export interface SttTraceEvent {
    type: 'stt_trace';
    ts: number;
    callId: string;
    /** turn_start, eager_end, text, turn_end, done... */
    kind: string;
    /** Characters of a text delta; 0 for the other events. */
    chars: number;
}

/**
 * Cascade engine only (since 2026-12-04 evening): one finished speech generation, with the
 * `usage` Mistral sent in `speech.audio.done`, to see what it bills on (characters, tokens,
 * audio seconds) against what we sent. Only counters are kept, never text.
 */
export interface TtsUsageEvent {
    type: 'tts_usage';
    ts: number;
    callId: string;
    /** The usage object as received (`raw`), or as parsed by the SDK with defaults (`sdk`). */
    usage: Record<string, unknown> | null;
    usageSource: 'raw' | 'sdk' | 'none';
    /** Characters sent in this generation (since the previous done on the connection). */
    charsSent: number;
    /** Audio received in this generation. */
    audioMs: number;
    /** The generation was a speculative reply not yet confirmed. */
    speculative: boolean;
}

/** Cascade engine only: consumption of one call, the input of the cost per minute. */
export interface CallUsageEvent {
    type: 'call_usage';
    ts: number;
    callId: string;
    engine: 'cascade';
    durationMs: number;
    /** Caller audio sent to transcription, measured from the bytes sent. */
    sttAudioMs: number;
    /** Transcription usage reported by Mistral at the end of the stream (whole seconds); absent if it did not arrive. */
    sttUsageAudioSeconds?: number;
    llmRequests: number;
    llmPromptTokens: number;
    llmCompletionTokens: number;
    /** Characters sent to speech synthesis, discarded speculative replies included. */
    ttsChars: number;
    /** ...of which in speculative replies discarded before confirmation (since 2026-12-04 evening). */
    ttsCharsDiscarded?: number;
    /** Speculative syntheses started / discarded (`cascade.speculativeTts`). */
    specTtsGenerations?: number;
    specTtsDiscarded?: number;
    /** Speech connections reopened (cancelled or discarded generation). */
    ttsReopened?: number;
    /** Agent audio received from speech synthesis. */
    ttsAudioMs: number;
    /** Only when `pricing` is configured; currency of the configured prices. */
    estimatedCost?: number;
    /** Voice changes (phase 0c, only with more than one language). */
    voiceSwitches?: number;
    /** Speech connections opened in advance for a voice change (used or not). */
    ttsPreopened?: number;
    /** Transcription streams reopened in another language (cascade.languages.reopenStt). */
    sttReopened?: number;
}

export interface AvailabilityProbeEvent {
    type: 'availability_probe';
    ts: number;
    ok: boolean;
    server: string;
    initMs?: number;
    connectMs?: number;
    agentReadyMs?: number;
    serverHost?: string;
    errorStage?: 'init' | 'connect' | 'agent_ready' | 'close';
    errorCode?: string;
    errorMessage?: string;
}

/**
 * `yarn probe` with the cascade engine (since 2026-12-04): one step of a probe
 * round. Measurements only: the transcript is never recorded, only its length.
 */
export interface CascadeProbeEvent {
    type: 'cascade_probe';
    ts: number;
    server: string;
    round: number;
    step: 'stt' | 'llm' | 'tts';
    model: string;
    ok: boolean;
    /** stt: end of the prompt's speech -> turn.end; llm: request -> first token; tts: text sent -> first audio. */
    ms: number | null;
    /** stt, tts: WebSocket open. */
    connectMs?: number | null;
    /** stt only: characters transcribed (never the text). */
    textChars?: number;
    /** http_503, http_429, server_closed, timeout, network, no_text, no_turn_end, error. */
    errorCode?: string;
    errorStage?: string;
    errorMessage?: string;
}

/**
 * `yarn preflight`: one check of a cascade endpoint without the PBX. `details`
 * holds measurements only (ms, counts, rates, flags), never transcript text.
 */
export interface PreflightCheckEvent {
    type: 'preflight_check';
    ts: number;
    check: 'stt' | 'tts' | 'tts_wav' | 'tts_switch' | 'llm' | 'llm_tool';
    server: string;
    /** Which key was used: the user's own, or a service-account key. */
    key: 'user' | 'service_account';
    model: string;
    ok: boolean;
    /** The check was not run (e.g. no service-account key given). */
    skipped?: boolean;
    errorStage?: string;
    errorMessage?: string;
    details: Record<string, number | string | boolean | null>;
}

export interface HostInfoEvent {
    type: 'host_info';
    ts: number;
    process: ProcessSampleEvent['process'];
    node: string;
    platform: string;
    cpus: number;
    cpuModel: string;
    totalMemMb: number;
}

export interface BenchResultEvent {
    type: 'bench_result';
    ts: number;
    calls: number;
    durationSec: number;
    cpuPctAvg: number;
    cpuPctMax: number;
    rssMbMax: number;
    eldP99MsMax: number;
    /** Largest deviation from the 20 ms schedule of the simulated pacing loops. */
    pacingLateP99Ms: number;
}

/**
 * Diagnostic, agent side: one POST session of the 3CX audio writer (the stream
 * that carries the agent's voice to the caller). Audio queued inside the agent
 * process (the SDK's PassThrough plus the HTTP request and socket buffers) is a
 * delay the caller hears; this records how much there is, sampled every
 * `stepMs` for the first seconds, and when the HTTP connection really came up.
 * Bytes are converted to audio ms at 8 kHz 16-bit mono (16 bytes per ms).
 */
export interface AgentTxStreamEvent {
    type: 'agent_tx_stream';
    ts: number;
    callId: string;
    participantId: number;
    /** 1 for the first POST of the call, then one more per SDK reconnect. */
    session: number;
    /** When the bridge created the audio writer (the SDK starts pacing then). */
    writerAt: number;
    /** When the HTTP request object was created. */
    requestAt: number;
    socketAt: number | null;
    /** The request got a keep-alive socket that was already connected. */
    socketReused: boolean | null;
    connectAt: number | null;
    secureAt: number | null;
    endedAt: number;
    endReason: 'request_closed' | 'call_ended';
    stepMs: number;
    /** Queued audio in ms at each step from requestAt (detail window only). */
    backlogMs: number[];
    /** socket.bytesWritten at each step (the socket may be shared through keep-alive). */
    sentBytes: number[];
    backlogMaxMs: number;
    backlogAtSecureMs: number | null;
    /** After the detail window, sampled every second. */
    steadyBacklogP50Ms: number | null;
    steadyBacklogMaxMs: number | null;
    backlogFinalMs: number;
    /** The agent's own queue before the SDK paces it (speech not yet sent), max over the session. */
    pcmQueueMaxMs: number;
}

export type MetricEvent =
    | AgentTxStreamEvent
    | ProcessSampleEvent
    | RunMarkerEvent
    | CallStartedEvent
    | SessionReadyEvent
    | CallErrorEvent
    | CallEndedEvent
    | TurnLatencyEvent
    | BotTurnEvent
    | BotRxTimingEvent
    | InterruptionEvent
    | CascadeTurnEvent
    | CascadeBargeInEvent
    | CascadeEndCallEvent
    | SttRecoveryEvent
    | LanguageDetectedEvent
    | LanguageSwitchEvent
    | VoiceSwitchEvent
    | SttSwitchEvent
    | FunctionCallEvent
    | SttTraceEvent
    | CallUsageEvent
    | TtsUsageEvent
    | AvailabilityProbeEvent
    | CascadeProbeEvent
    | PreflightCheckEvent
    | BenchResultEvent
    | HostInfoEvent;

export type MetricEventType = MetricEvent['type'];
