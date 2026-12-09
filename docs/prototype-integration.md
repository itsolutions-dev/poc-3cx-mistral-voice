# Unione del prototipo: 0b, F2 e 0c in `claude/prototype-integration`

Report dell'unione (9 dicembre 2026) delle tre linee del prototipo `examples/mistral-voice` in un solo branch, da portare su `master` con una pull request.
Legenda: **[M]** misurato, **[D]** dedotto.

## In breve

- **Branch:** `claude/prototype-integration`, creato da `claude/phase-0b-cascade` (`90c43d9`: fase 0b, esperimenti E1/E2, F2 del 9 dicembre). Unione con merge, senza rebase. Nessun branch cancellato.
- **Unito:**
  - il commit XAPI di `claude/festive-franklin-m4df6i`, con un cherry-pick;
  - la fase 0c (`claude/phase-0c-multilingual`, `bb7694c`), con un merge.
- **Default invariati:**
  - configurazione A di F2: 160 ms, soglie predefinite, `endSettleMs` 50, `mistral-small-2603`;
  - multilingua spento (`cascade.languages.enabled: [it]`).

  Con questa configurazione il comportamento è quello di `90c43d9`, con due differenze:
  - l'ordine del prompt, richiesto (§ 3.5);
  - l'evento `function_call` in più nei file di misura.
- **Verifiche:**
  - build, lint e 275 test superati [M];
  - verifiche con le API e telefonate: §§ 5–6.

## 1. Commit uniti

| Commit | Da | Cosa |
| --- | --- | --- |
| `871bb20` | cherry-pick di `3486b93` (`claude/festive-franklin-m4df6i`) | `yarn xapi-check`: verifica in sola lettura, con l'XAPI di 3CX, se una coda ha agenti collegati. Conflitti testuali solo in due liste: script di `package.json` e codici di `errors.ts`, tenute entrambe le parti. Mai eseguito sul PBX. |
| `aa4ff1e` | merge di `claude/phase-0c-multilingual` (`bb7694c`, 8 commit da `e7ad9ef`) | Multilingua, voce per lingua, frasi fisse per lingua, `take_message`, riapertura della trascrizione nella nuova lingua, `analyze-turns --languages`, preflight multilingua. |
| `4bf5b62` | nuovo | `llm-bench`: variante `f2-prev`, cioè il prompt `f2` nell'ordine di `90c43d9`, per confrontare i due ordini nella stessa corsa. |

Il motore managed e la logica di misura (`AgentCallMeter`, VAD, soglie di misura, `turn_latency`) non sono cambiati.

## 2. Conflitti testuali

Sette file, toccati da tutte e due le linee:

| File | Conflitto | Risoluzione |
| --- | --- | --- |
| `package.json` | Lista degli script: F2 aggiunge `replay-turns`, `llm-bench`, `xapi-check`; la 0c aggiunge `make-prompts`. | Tutti. |
| `config.yaml.example` | Opzioni `tts` di F2 e sezione multilingua della 0c. | Tutte; il file è poi riscritto al § 4. |
| `src/config.ts` | `tts.spokenNumbers` e `tts.chunkChars` (F2) contro `tts.voices` (0c). | Tutte e tre. |
| `src/metrics/events.ts` | Unione degli eventi: F2 ha `CascadeEndCallEvent` e `SttRecoveryEvent`; la 0c ha `LanguageDetected`, `LanguageSwitch`, `VoiceSwitch`, `SttSwitch` e `FunctionCall`. | Tutti, senza rinominarli. |
| `src/engine/cascade/mistral-adapters.ts` | F2: opzioni di sessione con `contextBias`. 0c: connettore con lingua facoltativa e una lingua diversa per ogni connessione. | Una sola funzione `sttSessionOptions(cfg, language)`, usata da ogni connessione: lingua facoltativa, `contextBias` sempre. |
| `src/engine/cascade/cascade-engine.ts` | 13 blocchi: import, campi di `Reply`, ascolto della trascrizione, conferma del turno, avvio della risposta, funzioni, prompt, `speak`, domanda di silenzio. | Vedi § 3. |
| `test/cascade.test.ts` | Funzione `setup` dei test: tentativi che falliscono (F2) e lingua chiesta (0c). | Uniti: un elenco delle connessioni e uno delle lingue chieste. |

Dopo il merge serviva anche una modifica a `test/what-if.test.ts`: il `TurnRow` della 0c ha quattro campi di lingua.

## 3. Conflitti di significato e scelte

### 3.1 Un solo percorso per sostituire la trascrizione

Prima c'erano due percorsi:
- **F2, `sttRecovery`:** riapre una connessione caduta, nella lingua di configurazione;
- **0c, `reopenStt`:** apre accanto alla corrente una connessione nella nuova lingua e sposta l'audio quando il cliente tace. Se la corrente si chiudeva, la 0c chiudeva la chiamata.

Ora c'è un solo punto di apertura, `openStt`, usato da tutti e due. Con al massimo uno stream in apertura (`sttOpening`):
- **Lingua:** la lingua della conversazione, se la trascrizione ha una lingua fissa e `reopenStt` è acceso; altrimenti quella configurata (`auto` resta `auto`). Con una sola lingua è sempre `mistral.stt.language`, come prima.
- **`contextBias`:** inviato con ogni connessione (`sttSessionOptions`).
- **Sovrapposizione dei due casi:** se la trascrizione cade mentre lo stream nella nuova lingua si sta aprendo, quello stream fa da primo tentativo di riconnessione. Se è già aperto, prende il posto subito. Uno stream in un'altra lingua viene chiuso. Non partono mai due aperture.
- **Sostituzione:** in `installStt`, per tutti e due i casi:
  - lo stream nuovo diventa corrente;
  - al vecchio si chiede l'uso finale, poi viene chiuso;
  - si registra `stt_switch` se la lingua cambia, `stt_recovery` se era una riconnessione.

  Lo stream della nuova lingua aspetta che il cliente taccia; dopo un guasto passa subito, perché nessuno sta ascoltando.
- **Fine di uno stream:** la fine o l'errore dello stream corrente è un guasto, gestito da `sttRecovery`. Lo stream sostituito conta solo per l'uso finale (`done`).
- **Test:**
  - guasto durante una conversazione inglese: riapertura in `en`, scuse e ripresa in inglese con la voce inglese;
  - guasto mentre lo stream inglese si apre: una sola connessione in più, `attempts` 1;
  - `contextBias` presente anche in `en` e in `auto`.

### 3.2 Frasi fisse di F2 e congedi, per lingua

- **`cascade.phrases.<lingua>`** ha ora queste chiavi:
  - quelle della 0c: `idlePrompt`, `idleGoodbye`, `goodbye`, `filler`;
  - `thanksReply`, la risposta a un «grazie» semplice;
  - `sttApology`, `sttResumed`, `sttRepeat`, `sttGoodbye`, i testi di `sttRecovery`;
  - `farewells`.
- **Ordine di ricerca:**
  1. `cascade.phrases`;
  2. le traduzioni inglesi già nel codice (`src/engine/cascade/phrases.ts`);
  3. il testo italiano della configurazione, detto con la voce italiana.

  Con una sola lingua nulla cambia.
- **Risposta al «grazie»:** `END_CALL_PROMPT` ha il segnaposto `{thanks}`. In una conversazione inglese il modello legge «rispondi «You're welcome. Is there anything else I can help you with?»». In italiano il testo è identico a `90c43d9`.
- **Congedi:** si riconoscono quelli di tutte le lingue accese, in qualunque lingua della conversazione. Un cliente inglese può dire «arrivederci», uno italiano «ok, bye». Inglese predefinito: «bye», «goodbye», «have a nice day», «that's all», «you can hang up» e altri; «Thank you, bye.» è riconosciuto per «bye». Con una sola lingua resta solo `endCall.farewells`.
- **Test:**
  - congedo inglese senza funzione di chiusura: chiusura per silenzio dopo il congedo;
  - frasi configurate e frasi inglesi già nel codice;
  - ripiego sull'italiano per una lingua senza traduzioni.

### 3.3 `spokenNumbers` in inglese: cifre lasciate come sono

**Scelta:** i numeri in parole si scrivono solo nelle risposte italiane. Una risposta in un'altra lingua tiene le cifre.

**Motivo [D]:** la conversione è italiana:
- parole italiane;
- «e» nelle ore;
- telefoni cifra per cifra, a gruppi.

Applicata a una risposta inglese, la voce inglese leggerebbe parole italiane. Un convertitore inglese, con ore, telefoni e regole proprie, è lavoro da fare solo se le cifre risultano lette male.

**Verifica** (§ 5.3): 4 frasi con numeri sintetizzate con Margaret e ritrascritte da Voxtral.

### 3.4 Blocchi di una risposta e cambio di voce

- La voce di una risposta si sceglie una sola volta, al suo primo testo (`ensureVoice`, prima di ogni `await` in `speak`). Tutte le generazioni della risposta (`chunkChars`) vanno sulla stessa voce e sulla stessa connessione.
- Il cambio di voce resta fra due risposte. Se la risposta precedente è ancora a metà generazione, viene annullata e la sua connessione sostituita.
- **Test:** risposta di 3 blocchi subito dopo il passaggio all'inglese. Tre generazioni sulla connessione inglese, nessuna sulla italiana, un solo `voice_switch`, tre `tts_usage`.

### 3.5 Ordine del prompt

Il prompt è costruito in un solo punto, `src/engine/cascade/prompt.ts`, usato dall'agente e dalla variante `f2` di `llm-bench`. L'ordine:
1. `mistral.instructions`;
2. `phoneStyle` + `limits`;
3. data e ora, stato di apertura, calendario;
4. catalogo;
5. regole delle funzioni: `takeMessage.prompt`, poi la regola di chiusura;
6. il saluto già detto;
7. con più lingue, in fondo: `languages.instruction` e la riga «Lingua della conversazione: … Rispondi in …».

Prima (`90c43d9`) l'ordine era: istruzioni, catalogo, stile, limiti, regola di chiusura, data, apertura, saluto. È l'unica differenza della configurazione di default; il suo effetto è misurato al § 5.1.

**«Rispondi in italiano» con il multilingua acceso.** Solo con più lingue, `withoutItalianRule` toglie dalle istruzioni quello che dice di rispondere in italiano:
- una frase che dice solo questo viene tolta;
- dentro una frase più lunga vanno via le parole «in italiano»: «Rispondi in italiano, in modo cordiale e conciso.» diventa «Rispondi in modo cordiale e conciso.»

Altre menzioni restano. Per quelle vale la frase dell'istruzione multilingua: «anche se sopra è scritto di rispondere in italiano».

**Test:** ordine con multilingua spento e acceso, quattro casi di `withoutItalianRule`.

### 3.6 `take_message` e regole di F2 sui campi

| Argomento | Obbligatorio | Descrizione |
| --- | --- | --- |
| `nome` | sì | nome del cliente |
| `messaggio` | sì | in italiano |
| `ricontatto` | sì | `true` se il cliente vuole essere richiamato |
| `telefono` | solo se `ricontatto` | le cifre dette dal cliente; per un messaggio solo se le dà |
| `fascia_oraria` | solo se `ricontatto` | in italiano |

- **Prompt:** con `takeMessage.enabled` si aggiunge `takeMessage.prompt` con le regole di F2 (variante `f2` di `llm-bench`, decisione del 5 dicembre):
  - per un messaggio il numero è facoltativo e non va chiesto;
  - per un ricontatto servono numero e fascia oraria;
  - la funzione non va mai chiamata con campi vuoti o inventati.
- **Nel motore:** è il controllo consigliato in `docs/f2-prova.md`. Un ricontatto senza numero o fascia, o una funzione senza nome o messaggio, non viene registrato. Il modello riceve `{"esito":"non registrato","mancano":[…]}` e chiede il dato al cliente.
- **Lingua degli argomenti:** sempre italiano, fascia oraria compresa (decisione del 9 dicembre). Il numero di telefono resta con le cifre dette dal cliente. Prima la 0c diceva di riportare la fascia «come la dice il cliente».

### 3.7 Eventi e `analyze-turns`

- **Eventi:** ci sono tutti quelli delle due linee, senza rinomine. Di F2: `cascade_end_call`, `stt_recovery`. Della 0c: `language_detected`, `language_switch`, `voice_switch`, `stt_switch`, `function_call`.
- **`function_call`:** è scritto per ogni funzione chiamata anche con una sola lingua. Contiene solo lunghezza e lingua stimata degli argomenti, mai il testo.
- **`analyze-turns`:** provato sui file JSONL delle 13 telefonate F2 del 9 dicembre (copiati dal server) e delle 3 della 0c, con e senza `--languages` [M]. Funziona: 194 turni abbinati per F2, 21 per la 0c con la tabella delle lingue.

## 4. Documentazione

- **`config.yaml.example`:**
  - tutte le opzioni di 0b, F2 e 0c, con i default; la fase di ognuna è scritta accanto;
  - il segreto `TCX_XAPI_APP_SECRET`;
  - controllato con lo schema: 160 / 50 / `mistral-small-2603`, `[it]`, `takeMessage` spento [M].
- **README:**
  - nuova sezione «F2», con una tabella delle opzioni e dei default;
  - sezione 0c aggiornata: frasi, congedi, numeri, `take_message`, percorso unico della trascrizione, «Rispondi in italiano» tolto in automatico;
  - eventi `stt_recovery` e `cascade_end_call`;
  - ordine del prompt.

## 5. Verifiche con le API (9 dicembre, sera, dal PC; approvate)

### 5.1 `llm-bench`, prompt `f2` contro `f2-prev`, `mistral-small-2603`

`yarn llm-bench --models mistral-small-2603 --reps 3 --prompt f2,f2-prev`: 32 scenari × 3 ripetizioni × 2 ordini del prompt, alternati richiesta per richiesta nella stessa corsa (fascia 16–20, ore 18:57). Stesso testo nei due ordini: cambia solo il posto della regola di chiusura (§ 3.5). Il catalogo non c'è nel prompt del banco.

| Controllo [M] | `f2` (nuovo ordine) | `f2-prev` (ordine di `90c43d9`) |
| --- | --- | --- |
| Funzione giusta | 85% (82/96) | 84% (81/96) |
| Niente inventato | 100% (96/96) | 99% (95/96) |
| Dice di non sapere | 14/15 | 14/15 |
| Chiede il dato mancante | 4/7 | 3/6 |
| Italiano, prima frase < 150 caratteri, niente offerte di altro aiuto | 100% | 100% |
| Prima parola, risposte a voce, p50 / p95 | 397 / 911 ms | 464 / 1085 ms |
| Chiamata chiusa su «Ah, grazie.» / «Ah, ok, perfetto, grazie.» | 0/3 · 0/3 | 0/3 · 0/3 |
| Chiusura sul congedo: «saluto-fine», «a posto così», «grazie, è tutto» | 2/3 · 0/3 · 0/3 | 2/3 · 0/3 · 0/3 |

- **La qualità non scende con il nuovo ordine [M].** Le differenze per scenario sono di una risposta su tre, in tutte e due le direzioni:

  | Scenario | `f2` | `f2-prev` |
  | --- | --- | --- |
  | `messaggio-completo` | 1 | 0 |
  | `richiesta-senza-ricontatto` | 3 | 2 |
  | `cambio-fascia` | 3 | 2 |
  | `messaggio-tre-turni` | 2 | 3 |
  | `cambio-trasferimento-messaggio` | 2 | 3 |

  Sono nel rumore di 3 ripetizioni [D].
- **Confronto con `docs/f2-prova.md`:**
  - nessuna chiusura su un «grazie» semplice, come nella verifica del 9 dicembre (0 su 10);
  - Small chiude poco sul congedo, come allora (8 su 15). Al telefono rimedia la chiusura per silenzio dopo il congedo (`farewellSilenceMs`, 4 s), provata nelle telefonate di F2.
- **Prima parola:** il p50 più basso di `f2` (−67 ms) è dentro la variazione fra richieste [D]. La lunghezza dei due prompt è identica.
- **Costo:** 192 richieste, circa $0,05 (stima del banco: $0,266 per 1000 turni).

### 5.2 Preflight minimo [M]

`yarn preflight --servers eu --rates 16000 --only stt,tts_switch --languages it --prompts orari.wav,en-orari.wav,en-messaggio.wav --voice <Margaret>`. Trascrizione con lingua fissa `it`, come nell'agente.

| Prompt | Parole uguali al testo | Lingua stimata | Fine parlato → `turn.end` | `turn.resume` |
| --- | --- | --- | --- | --- |
| `orari.wav` (it) | — | it | 1109 ms | 1 |
| `en-orari.wav` | 1,00 | en | 623 ms | 0 |
| `en-messaggio.wav` | 1,00 | en | 980 ms | 2 |

`tts_switch` con Margaret, 3 ripetizioni per tipo:

| Voce | Attesa della risposta |
| --- | --- |
| aperta all'ultimo momento | 1604, 1165 e 1435 ms (connessione 435–1168 ms) |
| aperta in anticipo | 381, 362 e 914 ms |

Il vantaggio dell'apertura anticipata misurato nella 0c si ripete.

### 5.3 Numeri detti dalla voce inglese [M]

Frasi sintetizzate con Margaret (REST, `voxtral-mini-tts-3`) e ritrascritte con `voxtral-mini-latest` in inglese:

| Inviato | Sentito dalla trascrizione |
| --- | --- |
| Call us at 0372 123456, we open at 9:30. | Call us at 0372-123456. We open at 9.30. |
| We close at 18:00 and reopen on Monday at 9. | We close at 1800 and reopen on Monday at 9. |
| We use Microsoft 365 and the office is at 86 Main Street. | We use Microsoft 365, and the office is at 86 Main Street. |
| Your number is 333 1234567, we will call you tomorrow morning. | Your number is 333-123-4567. We will call you tomorrow morning. |

- Tutte le cifre tornano uguali [M]: la voce inglese le legge in modo comprensibile.
- «18:00» torna «1800»: probabilmente letto «eighteen hundred», all'americana [D]. Comprensibile, ma non è come lo direbbe un operatore. Si sente nella telefonata del § 6.
- I WAV sono nella cartella temporanea della sessione, non nel repository.

## 6. Telefonate

_Da fare (passo 6)._

## 7. Costo

_Da completare._ Preflight e prova dei numeri: circa $0,01 [D].

## 8. Aperto

_Da completare._
