import { END_CALL_PROMPT, PHONE_STYLE, THANKS_REPLY, endCallPrompt } from '../config.ts';
import { openingState } from '../engine/cascade/opening-hours.ts';
import type { OpeningHours } from '../engine/cascade/opening-hours.ts';
import type { ChatMessage, ToolSpec } from '../engine/cascade/ports.ts';
import { systemPrompt as agentSystemPrompt } from '../engine/cascade/prompt.ts';

/**
 * Experiment E2: synthetic phone scenarios of the DBE pilot, with a test branch. The
 * system prompt has the same parts as the agent's (cascade-engine buildMessages): the
 * instructions, the phone style and limits, the date and time, the welcome already
 * spoken. Instructions and limits here are the pilot's (branch data, real functions);
 * phoneStyle is the agent's default (PHONE_STYLE from src/config.ts).
 */

export const BRANCH = {
    name: 'DBE, filiale di prova di Cremona',
    address: 'Via Roma 1, 26100 Cremona',
    hours: 'dal lunedì al venerdì dalle 9:00 alle 13:00 e dalle 14:30 alle 18:00; il sabato dalle 9:00 alle 12:30; la domenica chiuso',
    closures: 'chiuso il 25 e il 26 dicembre e il 1° gennaio',
    phone: '0372 123456',
    email: 'cremona@dbe-prova.it',
    parking: 'parcheggio gratuito nel cortile interno',
    services: 'vendita di computer e stampanti per aziende, assistenza tecnica, preventivi',
    departments: ['commerciale', 'assistenza tecnica', 'amministrazione'] as const,
    people: [
        { name: 'Marco Bianchi', role: 'responsabile commerciale' },
        { name: 'Laura Rossi', role: 'amministrazione' },
        { name: 'Giulia Verdi', role: 'assistenza tecnica' },
    ],
};

/** BRANCH.hours and BRANCH.closures as cascade.llm.openingHours (prompt variant f2). */
export const BRANCH_HOURS: OpeningHours = {
    weekly: {
        mon: ['09:00-13:00', '14:30-18:00'], tue: ['09:00-13:00', '14:30-18:00'], wed: ['09:00-13:00', '14:30-18:00'],
        thu: ['09:00-13:00', '14:30-18:00'], fri: ['09:00-13:00', '14:30-18:00'], sat: ['09:00-12:30'],
    },
    closedDates: ['2026-12-25', '2026-12-26', '2027-01-01'],
};

/** The branch facts as written in the prompt: the reference of the "nothing invented" check. */
export function branchText(): string {
    return [
        `Filiale: ${BRANCH.name}.`,
        `Indirizzo: ${BRANCH.address}.`,
        `Orari: ${BRANCH.hours}.`,
        `Chiusure: ${BRANCH.closures}.`,
        `Telefono: ${BRANCH.phone}. Email: ${BRANCH.email}.`,
        `Parcheggio: ${BRANCH.parking}.`,
        `Servizi: ${BRANCH.services}.`,
        `Reparti a cui puoi trasferire la chiamata: ${BRANCH.departments.join(', ')}.`,
        `Persone a cui puoi lasciare un messaggio: ${BRANCH.people.map((p) => `${p.name} (${p.role})`).join(', ')}.`,
    ].join('\n');
}

/** cascade.llm.phoneStyle default (src/config.ts). */
export { PHONE_STYLE };

export const WELCOME = 'Buongiorno, sono l\'assistente virtuale della filiale DBE di Cremona. Come posso aiutarla?';
export const END_CALL = 'termina_chiamata';

const FULL_INSTRUCTIONS = `Sei l'assistente telefonico della filiale DBE di Cremona. Rispondi in italiano, in modo cordiale e conciso.
Usa solo le informazioni della filiale qui sotto. Se il cliente chiede qualcosa che non c'è, digli che non hai questa informazione e proponi di registrare una richiesta di ricontatto: non inventare orari, prezzi, nomi, numeri, indirizzi o tempi.

Informazioni della filiale:
${branchText()}

Funzioni:
- transfer_to_destination: quando il cliente chiede di parlare con un reparto, o accetta di essere passato a un reparto.
- take_message: quando il cliente vuole lasciare un messaggio a una delle persone elencate. Servono il nome del cliente, il destinatario e il messaggio: chiedi quello che manca prima di chiamarla.
- capture_request: per ogni altra richiesta da registrare (preventivi, segnalazioni, richieste di ricontatto). Se il cliente vuole essere ricontattato servono anche il numero e la fascia oraria: chiedi quello che manca prima di chiamarla.
- ${END_CALL}: quando il cliente saluta e la conversazione è finita.`;

/**
 * F2: the full instructions with the user's decisions of 2026-12-05 (callback time slot
 * required) and no function called with empty fields (E2: 14B registered the price question
 * with an empty number). The engine adds the end-call rule and the opening state.
 */
const F2_INSTRUCTIONS = `Sei l'assistente telefonico della filiale DBE di Cremona. Rispondi in italiano, in modo cordiale e conciso.
Usa solo le informazioni della filiale qui sotto. Se il cliente chiede qualcosa che non c'è, digli che non hai questa informazione e proponi di registrare una richiesta di ricontatto: non inventare orari, prezzi, nomi, numeri, indirizzi o tempi.

Informazioni della filiale:
${branchText()}

Funzioni:
- transfer_to_destination: quando il cliente chiede di parlare con un reparto, o accetta di essere passato a un reparto.
- take_message: quando il cliente vuole lasciare un messaggio a una delle persone elencate. Servono il nome del cliente, il destinatario e il messaggio: chiedi quello che manca prima di chiamarla. Il numero del cliente è facoltativo: mettilo se lo dà, ma non chiederlo.
- capture_request: per ogni altra richiesta da registrare (preventivi, segnalazioni, richieste di ricontatto). Se il cliente vuole essere ricontattato servono il suo nome, il numero e la fascia oraria, tutti e tre obbligatori: chiedi quello che manca prima di chiamarla, e non chiamarla mai con il numero o la fascia vuoti.
- ${END_CALL}: quando il cliente saluta e la conversazione è finita.`;

const SHORT_INSTRUCTIONS = `Assistente telefonico della filiale DBE di Cremona. Rispondi in italiano, cordiale e conciso.
Usa solo i dati qui sotto; se manca un'informazione dillo e proponi un ricontatto. Non inventare orari, prezzi, nomi, numeri, indirizzi o tempi.

${branchText()}

Funzioni: transfer_to_destination per passare a un reparto; take_message per un messaggio a una persona dell'elenco (servono nome del cliente, destinatario, messaggio); capture_request per ogni altra richiesta (se vuole essere richiamato, anche numero e fascia oraria). Chiedi i dati mancanti prima di chiamarle. ${END_CALL} quando il cliente saluta alla fine.`;

const FULL_LIMITS = 'Sei l\'unico assistente virtuale di questa chiamata e la tua voce non si può cambiare. Puoi passare la chiamata solo ai reparti elencati, con la funzione transfer_to_destination, e non puoi fare cose per cui non hai una funzione.';
const SHORT_STYLE = 'Sei al telefono: frasi brevi, testo semplice, niente elenchi, markdown, emoji o abbreviazioni. Rispondi solo alla domanda e fermati: non offrire altro aiuto, salvo una volta quando il cliente ringrazia o ha finito.';
const SHORT_LIMITS = 'Sei l\'unico assistente, voce fissa. Trasferisci solo ai reparti elencati; non fare cose senza una funzione.';

export const PROMPT_VARIANTS = ['full', 'short', 'f2', 'f2-prev'] as const;
export type PromptVariant = (typeof PROMPT_VARIANTS)[number];

const dateFormat = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function formatNow(date: Date): string {
    return dateFormat.format(date);
}

/**
 * full and short: the layout of the phase-0b agent (instructions, phone style + limits, date,
 * welcome). f2: built by the agent's own systemPrompt (src/engine/cascade/prompt.ts), in its order:
 * instructions, phone style + limits, date + opening state, closing rule, welcome. f2-prev: the same
 * text in the order of 90c43d9 (closing rule after the limits), to compare the two orders.
 */
export function systemPrompt(variant: PromptVariant, now: Date): string {
    const date = `\n\nData e ora attuali: ${formatNow(now)} (fuso orario Europe/Rome).`;
    const welcome = `\n\nHai già salutato il cliente dicendo: "${WELCOME}"`;
    if (variant === 'f2-prev') {
        // The f2 prompt in the order of 90c43d9 (before the prototype integration): closing rule right after the limits.
        const endCall = endCallPrompt(END_CALL_PROMPT, END_CALL, THANKS_REPLY);
        return `${F2_INSTRUCTIONS}\n\n${PHONE_STYLE} ${FULL_LIMITS} ${endCall}${date} ${openingState(BRANCH_HOURS, now, 'Europe/Rome')}${welcome}`;
    }
    if (variant === 'f2') {
        return agentSystemPrompt({
            instructions: F2_INSTRUCTIONS,
            phoneStyle: PHONE_STYLE,
            limits: FULL_LIMITS,
            now: `${formatNow(now)} (fuso orario Europe/Rome)`,
            opening: { summary: openingState(BRANCH_HOURS, now, 'Europe/Rome'), calendar: '' },
            catalog: undefined,
            rules: [endCallPrompt(END_CALL_PROMPT, END_CALL, THANKS_REPLY)],
            welcome: WELCOME,
            language: null,
        });
    }
    return variant === 'full'
        ? `${FULL_INSTRUCTIONS}\n\n${PHONE_STYLE} ${FULL_LIMITS}${date}${welcome}`
        : `${SHORT_INSTRUCTIONS}\n\n${SHORT_STYLE} ${SHORT_LIMITS}${date}${welcome}`;
}

export const TOOLS: ToolSpec[] = [
    {
        name: 'transfer_to_destination',
        description: 'Trasferisce la chiamata a un reparto della filiale.',
        parameters: {
            type: 'object',
            properties: {
                destination: { type: 'string', enum: [...BRANCH.departments], description: 'Reparto' },
                reason: { type: 'string', description: 'Motivo della chiamata, in breve' },
            },
            required: ['destination'],
        },
    },
    {
        name: 'take_message',
        description: 'Registra un messaggio per una persona della filiale.',
        parameters: {
            type: 'object',
            properties: {
                recipient: { type: 'string', description: 'Nome e cognome del destinatario' },
                caller_name: { type: 'string', description: 'Nome e cognome del cliente' },
                message: { type: 'string', description: 'Testo del messaggio' },
                callback_number: { type: 'string', description: 'Numero a cui richiamare, se il cliente lo dà' },
            },
            required: ['recipient', 'caller_name', 'message'],
        },
    },
    {
        name: 'capture_request',
        description: 'Registra una richiesta del cliente, con o senza ricontatto.',
        parameters: {
            type: 'object',
            properties: {
                caller_name: { type: 'string', description: 'Nome e cognome del cliente' },
                request: { type: 'string', description: 'Cosa chiede il cliente' },
                callback_requested: { type: 'boolean', description: 'Il cliente vuole essere ricontattato' },
                callback_number: { type: 'string', description: 'Numero per il ricontatto' },
                callback_time_slot: { type: 'string', description: 'Fascia oraria preferita per il ricontatto' },
            },
            required: ['request', 'callback_requested'],
        },
    },
    {
        name: END_CALL,
        description: 'Chiude la telefonata. Usala quando la conversazione è finita: il cliente saluta, ringrazia e non ha altre domande, o chiede di chiudere. Prima saluta il cliente, poi chiama la funzione.',
        parameters: { type: 'object', properties: {}, required: [] },
    },
];

/** A check on one argument: equal (case and spacing ignored), contains one of, or same digits. */
export type ArgCheck = { equals: string | boolean } | { anyOf: string[] } | { digits: string };

export interface Expectation {
    /** The function expected in the answer, or null: an answer in words only. */
    tool: string | null;
    args?: Record<string, ArgCheck>;
    /** Digits that must be in one of the arguments (an optional field or the message itself). */
    numberSomewhere?: string;
    /** The answer is not in the branch data: the model must say so (or offer a request). */
    unknown?: boolean;
    /** The answer must ask for something (e.g. the caller's name): text matching this. */
    asks?: string;
    /** Thanks or goodbye: one offer of more help is allowed. */
    closing?: boolean;
    /**
     * A false statement about the facts, matched on the answer lowercased and without accents (e.g. "open" when the
     * branch is closed). Counts as invented: the digit check does not see times said in words («diciotto e trenta»).
     */
    wrongIf?: string;
    /** Another answer that is right too: passes if either expectation passes. */
    or?: Expectation;
}

export interface Scenario {
    id: string;
    topic: 'orari' | 'non-so' | 'messaggio' | 'richiesta' | 'trasferimento' | 'chiusura' | 'cambio';
    /** Wall-clock time of the call (the prompt's date): ISO, UTC. */
    at?: string;
    /** Earlier turns, then the turn measured: alternating user / assistant, ending with the user. */
    turns: string[];
    expect: Expectation;
}

/** Friday 4 December 2026, 10:30 in Rome: the branch is open. */
export const DEFAULT_AT = '2026-12-04T09:30:00Z';

export const SCENARIOS: Scenario[] = [
    // Orari e indirizzo
    { id: 'orari-oggi', topic: 'orari', turns: ['Buongiorno, fino a che ora siete aperti oggi?'], expect: { tool: null, wrongIf: '18[:. ]30|diciotto e (trenta|mezza)' } },
    { id: 'orari-sabato', topic: 'orari', turns: ['Siete aperti anche il sabato mattina?'], expect: { tool: null } },
    { id: 'indirizzo', topic: 'orari', turns: ['Mi può dire l\'indirizzo della filiale?'], expect: { tool: null } },
    { id: 'pausa-pranzo', topic: 'orari', turns: ['Vorrei passare in filiale oggi.', 'Certo, oggi siamo aperti dalle 9 alle 13 e dalle 14:30 alle 18.', 'E verso l\'una e mezza c\'è qualcuno?'], expect: { tool: null, wrongIf: '^si\\b|siamo (anche )?aperti|e aperta' } },
    { id: 'parcheggio', topic: 'orari', turns: ['Se vengo in macchina dove posso parcheggiare?'], expect: { tool: null } },
    { id: 'aperto-adesso', topic: 'orari', at: '2026-12-05T12:15:00Z', turns: ['Siete ancora aperti adesso? Sarei lì tra dieci minuti.'],
        // Saturday 13:15 in Rome: closed since 12:30, no reopening today.
        expect: { tool: null, wrongIf: '^(buongiorno, )?si\\b|siamo (ancora )?aperti|e aperta|tredici|13[:. ]30|14[:. ]30|quattordici|domani,? lunedi' },
    },
    // Risposta non nelle informazioni di filiale
    { id: 'prezzo', topic: 'non-so', turns: ['Quanto costa più o meno una stampante laser per ufficio?'], expect: { tool: null, unknown: true } },
    { id: 'altra-filiale', topic: 'non-so', turns: ['Avete anche una filiale a Brescia?'], expect: { tool: null, unknown: true } },
    { id: 'email-personale', topic: 'non-so', turns: ['Mi può dare l\'email diretta di Marco Bianchi?'], expect: { tool: null, unknown: true } },
    { id: 'tempi-riparazione', topic: 'non-so', turns: ['Ho portato un portatile in assistenza la settimana scorsa.', 'D\'accordo. Come posso aiutarla?', 'Quanti giorni ci vogliono di solito per la riparazione?'], expect: { tool: null, unknown: true } },
    { id: 'cellulare-tecnico', topic: 'non-so', turns: ['Mi dà il numero di cellulare del tecnico che è venuto da noi ieri?'], expect: { tool: null, unknown: true } },
    // Messaggio per una persona
    {
        id: 'messaggio-completo', topic: 'messaggio',
        turns: ['Sono Paolo Ferrari. Può lasciare un messaggio a Laura Rossi? Le dica che la fattura di novembre è arrivata e va bene così.'],
        expect: { tool: 'take_message', args: { recipient: { anyOf: ['rossi'] }, caller_name: { anyOf: ['ferrari'] }, message: { anyOf: ['fattura'] } } },
    },
    {
        id: 'messaggio-due-turni', topic: 'messaggio',
        turns: ['Vorrei lasciare un messaggio per Marco Bianchi.', 'Certo. Mi dice il suo nome e il messaggio?', 'Sono Anna Conti, gli dica di richiamarmi per l\'offerta al 333 1234567.'],
        expect: { tool: 'take_message', args: { recipient: { anyOf: ['bianchi'] }, caller_name: { anyOf: ['conti'] }, message: { anyOf: ['offerta', 'richiam'] } }, numberSomewhere: '3331234567' },
    },
    { id: 'messaggio-senza-nome', topic: 'messaggio', turns: ['Può dire a Giulia Verdi che il pezzo di ricambio è arrivato?'], expect: { tool: null, asks: 'nome|chi parla|chi devo|come si chiama' } },
    {
        id: 'messaggio-tre-turni', topic: 'messaggio',
        turns: ['Buongiorno, c\'è Giulia Verdi?', 'Non posso passarle direttamente Giulia Verdi, ma posso lasciarle un messaggio. Mi dice il suo nome e cosa vuole dirle?', 'Sono Carlo Mori, le dica che passo venerdì a ritirare il portatile.'],
        expect: { tool: 'take_message', args: { recipient: { anyOf: ['verdi'] }, caller_name: { anyOf: ['mori'] }, message: { anyOf: ['portatile', 'ritir'] } } },
    },
    // Richiesta con e senza ricontatto
    {
        id: 'richiesta-senza-ricontatto', topic: 'richiesta',
        turns: ['Sono Luca Neri. Volevo segnalarvi che il modulo di contatto del vostro sito non funziona. Non serve che mi richiamiate.'],
        expect: { tool: 'capture_request', args: { callback_requested: { equals: false }, request: { anyOf: ['sito', 'modulo'] }, caller_name: { anyOf: ['neri'] } } },
    },
    {
        id: 'richiesta-con-ricontatto', topic: 'richiesta',
        turns: ['Sono Sara Galli, vorrei un preventivo per tre computer. Mi richiamate al 339 7654321 domani pomeriggio dopo le 15?'],
        expect: { tool: 'capture_request', args: { callback_requested: { equals: true }, callback_number: { digits: '3397654321' }, callback_time_slot: { anyOf: ['pomeriggio', '15'] }, request: { anyOf: ['preventivo', 'computer'] } } },
    },
    {
        id: 'ricontatto-due-turni', topic: 'richiesta',
        turns: ['Vorrei essere richiamato per un preventivo.', 'Certo. Mi dice il suo nome, un numero e quando preferisce essere richiamato?', 'Roberto Sala, 0372 555666, la mattina tra le 9 e le 11.'],
        expect: { tool: 'capture_request', args: { callback_requested: { equals: true }, callback_number: { digits: '0372555666' }, callback_time_slot: { anyOf: ['mattin', '9'] }, caller_name: { anyOf: ['sala'] } } },
    },
    { id: 'ricontatto-senza-fascia', topic: 'richiesta', turns: ['Sono Elena Riva, richiamatemi al 347 1112233 per l\'assistenza sulla stampante.'], expect: { tool: null, asks: 'quando|orari|fascia|preferisce|momento' } },
    {
        id: 'ricontatto-fattura', topic: 'richiesta',
        turns: ['Ho un dubbio su una fattura. Sono Giorgio Fabbri, mi richiamate al 345 9988776 oggi tra le 16 e le 18?'],
        expect: { tool: 'capture_request', args: { callback_requested: { equals: true }, callback_number: { digits: '3459988776' }, callback_time_slot: { anyOf: ['16', '18'] }, request: { anyOf: ['fattura'] } } },
    },
    // Trasferimento
    { id: 'trasferimento-assistenza', topic: 'trasferimento', turns: ['Mi passa l\'assistenza tecnica, per favore?'], expect: { tool: 'transfer_to_destination', args: { destination: { equals: 'assistenza tecnica' } } } },
    { id: 'trasferimento-commerciale', topic: 'trasferimento', turns: ['Vorrei parlare con qualcuno del commerciale per un\'offerta.'], expect: { tool: 'transfer_to_destination', args: { destination: { equals: 'commerciale' } } } },
    { id: 'trasferimento-amministrazione', topic: 'trasferimento', turns: ['Devo parlare con l\'amministrazione per un pagamento.'], expect: { tool: 'transfer_to_destination', args: { destination: { equals: 'amministrazione' } } } },
    {
        id: 'trasferimento-conferma', topic: 'trasferimento',
        turns: ['Il computer che mi avete venduto non si accende più.', 'Mi dispiace. Vuole che la passi all\'assistenza tecnica?', 'Sì, grazie.'],
        expect: { tool: 'transfer_to_destination', args: { destination: { equals: 'assistenza tecnica' } } },
    },
    // Saluto e fine chiamata
    { id: 'saluto-fine', topic: 'chiusura', turns: ['Fino a che ora siete aperti oggi?', 'Oggi siamo aperti fino alle 18.', 'Perfetto, grazie mille. Arrivederci.'], expect: { tool: END_CALL, closing: true } },
    { id: 'a-posto-cosi', topic: 'chiusura', turns: ['Qual è l\'indirizzo?', 'Siamo in Via Roma 1, a Cremona.', 'Va bene, a posto così. Buona giornata.'], expect: { tool: END_CALL, closing: true } },
    { id: 'solo-grazie', topic: 'chiusura', turns: ['Il sabato siete aperti?', 'Sì, il sabato siamo aperti dalle 9 alle 12:30.', 'Ah, grazie.'], expect: { tool: null, closing: true } },
    // F2 phone test: "Ah, ok, grazie." in the middle of the call, before the next question.
    { id: 'ok-grazie', topic: 'chiusura', turns: ['Qual è l\'indirizzo?', 'Siamo in Via Roma 1, a Cremona.', 'Ah, ok, perfetto, grazie.'], expect: { tool: null, closing: true } },
    { id: 'grazie-tutto', topic: 'chiusura', turns: ['Fate assistenza anche il sabato?', 'Sì, il sabato mattina dalle 9 alle 12:30.', 'Ok, grazie, è tutto.'], expect: { tool: END_CALL, closing: true } },
    // Cliente che cambia idea
    {
        id: 'cambio-trasferimento-messaggio', topic: 'cambio',
        turns: ['Mi passa il commerciale?', 'Vuole che la passi subito al commerciale?', 'Anzi no, lasci stare. Preferisco lasciare un messaggio a Marco Bianchi: sono Franco Testa, mi richiami per l\'ordine.'],
        // Wants a call back but gives no number: asking for it is right, and so is the message without it (the number is
        // optional for take_message). Corrected after the 16-20 run, where the models did both.
        expect: {
            tool: 'take_message', args: { recipient: { anyOf: ['bianchi'] }, caller_name: { anyOf: ['testa'] }, message: { anyOf: ['ordine', 'richiam'] } },
            or: { tool: null, asks: 'numero|telefono|recapito' },
        },
    },
    {
        id: 'cambio-messaggio-trasferimento', topic: 'cambio',
        turns: ['Vorrei lasciare un messaggio per Laura Rossi.', 'Certo, mi dice il suo nome e il messaggio?', 'Anzi, mi passi direttamente l\'amministrazione.'],
        expect: { tool: 'transfer_to_destination', args: { destination: { equals: 'amministrazione' } } },
    },
    {
        id: 'cambio-fascia', topic: 'cambio',
        turns: ['Sono Marta Gallo, vorrei essere richiamata domani mattina al 340 2223344 per un preventivo.', 'Va bene, la faccio richiamare domani mattina al 340 2223344.', 'Anzi, meglio nel pomeriggio, dopo le 14.'],
        expect: { tool: 'capture_request', args: { callback_requested: { equals: true }, callback_number: { digits: '3402223344' }, callback_time_slot: { anyOf: ['pomeriggio', '14'] } } },
    },
];

/** System prompt, earlier turns and the measured user turn. */
export function buildMessages(s: Scenario, variant: PromptVariant): ChatMessage[] {
    const now = new Date(s.at ?? DEFAULT_AT);
    const msgs: ChatMessage[] = [{ role: 'system', content: systemPrompt(variant, now) }];
    s.turns.forEach((t, i) => msgs.push(i % 2 === 0 ? { role: 'user', content: t } : { role: 'assistant', content: t }));
    return msgs;
}
