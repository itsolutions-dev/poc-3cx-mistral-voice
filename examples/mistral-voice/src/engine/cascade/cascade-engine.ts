import { Float32Carry } from '../../audio/pcm.ts';
import type { CascadeConfig, PricingConfig } from '../../config.ts';
import { errorMessage } from '../../errors.ts';
import { maskText } from '../../log.ts';
import type { CallUsageEvent, CascadeTurnEvent } from '../../metrics/events.ts';
import { callerHangup, recordCallError, round2 } from '../voice-engine.ts';
import type { EngineCall, VoiceEngine } from '../voice-engine.ts';
import { SpeechOutput } from './speech-output.ts';
import type { ChatMessage, LlmClient, LlmToolCall, SttConnector, SttStream, ToolSpec, TtsConnector, TtsStream } from './ports.ts';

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
}

/** Tool rounds per reply (a tool result can ask for another tool). */
const MAX_LLM_ROUNDS = 3;
/** Wait for the transcription usage (`done`) at hang-up. */
const STT_DONE_TIMEOUT_MS = 1000;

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
    metrics: {
        startedOn: 'eager_end' | 'end';
        eagerEndAt: number | null;
        turnEndAt: number | null;
        llmStartAt: number;
        llmFirstTextAt: number | null;
        ttsStartAt: number | null;
        ttsFirstAudioAt: number | null;
        speculativeDiscarded: number;
        toolCalls: number;
        toolMs: number;
    };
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
    private tts: TtsStream | null = null;
    private ttsReady: Promise<TtsStream | null> = Promise.resolve(null);
    private ending = false;
    private welcomeSpoken: string | null = null;
    private fatal: ((reason: string) => void) | null = null;
    private nextReplyId = 1;
    private turn = 0;
    private userText = '';
    private eagerEndAt: number | null = null;
    private discardedThisTurn = 0;
    private settleTimer: ReturnType<typeof setTimeout> | null = null;
    /** The reply being generated or spoken (at most one). */
    private active: Reply | null = null;
    /** Speculative reply started on the eager end, not yet confirmed. */
    private speculative: Reply | null = null;
    private sttDone: { resolve: () => void; promise: Promise<void> };
    private readonly usage = { sttBytes: 0, sttAudioSeconds: null as number | null, llmRequests: 0, promptTokens: 0, completionTokens: 0, ttsChars: 0, ttsSamples: 0 };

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
        this.tools = fake.enabled
            ? [{
                name: fake.name,
                description: fake.description,
                parameters: { type: 'object', properties: { richiesta: { type: 'string', description: 'Cosa chiede il cliente' } }, required: [] },
            }]
            : [];
        let resolveDone: () => void = () => undefined;
        const promise = new Promise<void>((r) => {
            resolveDone = r;
        });
        this.sttDone = { resolve: resolveDone, promise };
    }

    async run(): Promise<string> {
        const { call } = this;
        const startedAt = call.clock.now();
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
            this.deps.tts().then((s) => ({ s, ms: clock.now() - t0 })),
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
        const stt = this.stt as SttStream;
        const fatal = new Promise<string>((resolve) => {
            this.fatal = resolve;
        });
        await call.audio.start();
        this.output.start();
        const pump = this.pumpAudio(stt).then(() => 'audio_ended', (err: unknown) => {
            if (this.ending) return 'audio_ended';
            recordCallError(call, 'audio', err, true);
            return 'audio_failed';
        });
        const listen = this.listen(stt).then(() => 'stt_closed', (err: unknown) => {
            if (this.ending) return 'stt_closed';
            recordCallError(call, 'session', err, true);
            return 'stt_failed';
        });
        const welcome = this.deps.settings.welcomeMessage;
        if (welcome !== undefined && welcome.trim() !== '') this.startReply(null, welcome);
        const hangup = callerHangup(call.callerGone).then(() => 'caller_hangup');
        return Promise.race([hangup, pump, listen, fatal]);
    }

    private async pumpAudio(stt: SttStream): Promise<void> {
        for await (const frame of this.call.audio.inputAudio()) {
            if (this.ending) return;
            this.usage.sttBytes += frame.byteLength;
            await stt.sendAudio(frame);
        }
    }

    private async listen(stt: SttStream): Promise<void> {
        for await (const event of stt.events()) {
            if (this.ending && event.kind !== 'done') continue;
            switch (event.kind) {
                case 'text':
                    this.userText += event.text;
                    break;
                case 'turn_start':
                    this.onTurnStart();
                    break;
                case 'eager_end':
                    this.onEagerEnd();
                    break;
                case 'resume':
                    this.eagerEndAt = null;
                    this.discardSpeculative();
                    break;
                case 'turn_end':
                    this.onTurnEnd();
                    break;
                case 'done':
                    this.usage.sttAudioSeconds = event.audioSeconds;
                    this.sttDone.resolve();
                    return;
                case 'error':
                    this.call.recorder.record({
                        type: 'call_error', ts: this.call.clock.now(), side: 'agent', callId: this.call.callId,
                        stage: 'session', code: 'stt_error', message: event.message, fatal: false,
                    });
                    this.call.log.warn({ err: event.message }, 'transcription error');
                    break;
            }
        }
    }

    private onTurnStart(): void {
        // The caller talks again before the settle timer: the turn is not over.
        if (this.settleTimer !== null) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
            this.discardSpeculative();
        }
        // A reply still generating or playing answers a turn the caller is now extending or
        // interrupting: stop it. It counts as a barge-in only if the caller could hear it.
        const reply = this.active;
        if (reply !== null && !reply.cancelled && this.deps.settings.allowInterruptions && !this.isReplyFinished(reply)) {
            this.cancelReply(reply, this.isReplyAudible(reply));
        }
    }

    private onEagerEnd(): void {
        const now = this.call.clock.now();
        this.eagerEndAt = now;
        if (this.cfg.startOn !== 'eager_end' || this.speculative !== null) return;
        const text = this.userText.trim();
        if (text === '') return;
        this.speculative = this.startReply(text, null, true);
    }

    private onTurnEnd(): void {
        const turnEndAt = this.call.clock.now();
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
        if (text === '') {
            this.discardSpeculative();
            return;
        }
        this.call.log.debug({ text: maskText(text) }, 'caller turn');
        const spec = this.speculative;
        this.speculative = null;
        let reply: Reply;
        if (spec !== null && spec.userText === text && !spec.cancelled) {
            reply = spec;
        } else {
            if (spec !== null) this.discardReply(spec);
            reply = this.startReply(text, null, false);
        }
        reply.metrics.turnEndAt = turnEndAt;
        reply.metrics.eagerEndAt = eagerEndAt;
        reply.metrics.speculativeDiscarded = this.discardedThisTurn;
        this.discardedThisTurn = 0;
        this.commitUser(text);
        this.confirmReply(reply);
    }

    /**
     * Starts a reply. `fixedText` speaks a text without the LLM (welcome). A
     * speculative reply generates text but speaks nothing until confirmed.
     */
    private startReply(userText: string | null, fixedText: string | null, speculative = false): Reply {
        const now = this.call.clock.now();
        let confirm: () => void = () => undefined;
        const onConfirmed = new Promise<void>((r) => {
            confirm = r;
        });
        const reply: Reply = {
            id: this.nextReplyId++,
            turn: userText === null ? 0 : ++this.turn,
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
            metrics: {
                startedOn: speculative ? 'eager_end' : 'end',
                eagerEndAt: null,
                turnEndAt: null,
                llmStartAt: now,
                llmFirstTextAt: null,
                ttsStartAt: null,
                ttsFirstAudioAt: null,
                speculativeDiscarded: 0,
                toolCalls: 0,
                toolMs: 0,
            },
        };
        if (fixedText !== null) {
            this.becomeActive(reply);
            reply.confirmed = true;
            reply.confirm();
            reply.agentText = fixedText;
            reply.llmDone = true;
            // Not an assistant message: a conversation must not open with the assistant.
            this.welcomeSpoken = fixedText;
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
        this.becomeActive(reply);
        reply.confirmed = true;
        reply.confirm();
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
            const filler = this.cfg.fakeTool.fillerText;
            if (filler !== undefined) this.emitText(reply, `${filler} `);
            for (const call of calls) {
                const started = this.call.clock.now();
                const result = await this.runTool(call, signal);
                reply.metrics.toolCalls++;
                reply.metrics.toolMs += this.call.clock.now() - started;
                if (signal.aborted) return;
                reply.messages.push({ role: 'tool', content: result, toolCallId: call.id, name: call.name });
            }
        }
        reply.llmDone = true;
        if (reply.confirmed) this.finishGeneration(reply);
    }

    private buildMessages(reply: Reply): ChatMessage[] {
        const welcome = this.welcomeSpoken === null ? '' : `\n\nHai già salutato il cliente dicendo: "${this.welcomeSpoken}"`;
        const system: ChatMessage = { role: 'system', content: `${this.deps.settings.instructions}\n\n${this.cfg.llm.phoneStyle}${welcome}` };
        // A speculative reply's user message is not in the history yet.
        const pendingUser: ChatMessage[] = reply.confirmed || reply.userText === null ? [] : [{ role: 'user', content: reply.userText }];
        return [system, ...this.history, ...pendingUser, ...reply.messages];
    }

    private async runTool(call: LlmToolCall, signal: AbortSignal): Promise<string> {
        const fake = this.cfg.fakeTool;
        if (call.name !== fake.name) return JSON.stringify({ errore: `funzione sconosciuta: ${call.name}` });
        await sleep(fake.delayMs, signal);
        return fake.result;
    }

    private emitText(reply: Reply, text: string): void {
        reply.agentText += text;
        if (!reply.confirmed) {
            reply.held.push(text);
            return;
        }
        void this.speak(reply, text);
    }

    private async speak(reply: Reply, text: string): Promise<void> {
        if (reply.cancelled) return;
        const tts = await this.ttsReady;
        if (tts === null || reply.cancelled || tts !== this.tts) return;
        if (!reply.ttsStarted) {
            reply.ttsStarted = true;
            reply.metrics.ttsStartAt = this.call.clock.now();
        }
        reply.spokenChars += text.length;
        this.usage.ttsChars += text.length;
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
        if (!reply.ttsStarted) {
            // Nothing to say (empty answer): close the reply now.
            reply.ttsDone = true;
            this.recordTurn(reply);
            return;
        }
        void this.flushSpeech(reply);
    }

    private async flushSpeech(reply: Reply): Promise<void> {
        const tts = await this.ttsReady;
        if (tts === null || reply.cancelled || tts !== this.tts) return;
        try {
            await tts.flush();
        } catch (err) {
            if (!reply.cancelled) this.onTtsFailure(err);
        }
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
                if (event.kind === 'audio') {
                    const samples = this.carry.push(event.pcm);
                    this.usage.ttsSamples += samples.length;
                    if (reply === null || reply.cancelled) continue;
                    if (reply.metrics.ttsFirstAudioAt === null) {
                        reply.metrics.ttsFirstAudioAt = this.call.clock.now();
                        this.call.audio.unmute();
                    }
                    this.output.enqueue(samples);
                } else if (event.kind === 'done') {
                    this.carry.reset();
                    this.output.endUtterance();
                    if (reply !== null && !reply.cancelled && !reply.ttsDone) {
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
        if (old !== null) void old.close().catch(() => undefined);
        if (this.ending) return;
        this.ttsReady = this.deps.tts().then(
            (tts) => {
                if (this.ending) {
                    void tts.close().catch(() => undefined);
                    return null;
                }
                this.setTts(tts);
                return tts;
            },
            (err: unknown) => {
                this.onTtsFailure(err);
                return null;
            },
        );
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
        reply.cancelled = true;
        reply.abort.abort();
        const now = this.call.clock.now();
        const generating = reply.ttsStarted && !reply.ttsDone;
        if (reply === this.active) {
            this.output.clear();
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

    private discardSpeculative(): void {
        const spec = this.speculative;
        if (spec === null) return;
        this.speculative = null;
        this.discardReply(spec);
    }

    private discardReply(reply: Reply): void {
        if (reply.cancelled) return;
        reply.cancelled = true;
        reply.abort.abort();
        this.discardedThisTurn++;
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
            toolCalls: m.toolCalls,
            toolMs: round2(m.toolMs),
            cancelled: reply.cancelled,
            userChars: reply.userText.length,
            agentChars: reply.agentText.length,
        };
        this.call.recorder.record(event);
    }

    private async shutdown(): Promise<void> {
        this.ending = true;
        if (this.settleTimer !== null) clearTimeout(this.settleTimer);
        for (const reply of [this.active, this.speculative]) {
            if (reply !== null && !reply.cancelled) {
                reply.cancelled = true;
                reply.abort.abort();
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
            ttsAudioMs: round2(ttsAudioMs),
        };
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
