# Fase 0b, addendum 2: affidabilità, dove va il tempo, sintesi speculativa

Completa `docs/poc-0b-report.md` e `docs/poc-0b-addendum.md`. 4–5 dicembre 2026, branch `claude/phase-0b-cascade`, cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

> **Stato: completo** (5 dicembre, 12:10 UTC). Sonda di 24 ore (§ 1), ripartizione del lato agente (§ 2), sintesi speculativa con i run del bot (§ 3), 8 telefonate e `usage` della sintesi (§ 4), raccomandazione (§ 5).

Decisioni già prese, non rimesse in discussione:
- motore a cascata, server `eu`, configurazione da `config.yaml`;
- ritardo di trascrizione 160 ms, attesa a fine turno 50 ms;
- obiettivo del 4 dicembre, sulla registrazione 3CX:
  - p50 ≤ 2,5 s e p95 ≤ 3,5 s;
  - nessun ritardo fisso in più oltre 0,3 s;
  - lato agente p50 ≤ 1,9 s.

## In breve

- **Dove vanno i 2,1–2,2 s del lato agente** (29 turni di telefonate vere, p50) [M]:
  - 0,69 s dalla fine del parlato all'ultimo `eager_end`;
  - 0,47 s da `eager_end` a `turn.end`;
  - 0,29 s da `turn.end` alla prima parola del modello;
  - 0,64 s dalla prima parola al primo audio della sintesi.
- **Perché i turni del bot costano 0,5–0,6 s di meno** [M sui tempi, D sulle cause]:
  - circa 0,37 s vengono da `turn.resume`. Voxtral annuncia la fine del turno, la ritira e la riannuncia in 25 turni su 29 delle telefonate, contro 4–13 su 10–46 del bot;
  - il resto viene da modello e sintesi più lenti nel pomeriggio. Sono lenti allo stesso modo per il bot nello stesso momento: non dipende dalla telefonata.
- **Turno da 7,7 s della telefonata B:** una sola richiesta al modello ha messo 6,1 s per la prima parola. È **Mistral** [D, forte]: trascrizione regolare, nessun errore, nessun nuovo tentativo dell'SDK. Su 993 turni registrati succede 2 volte (0,2%).
- **Run del bot con e senza sintesi speculativa** [M]: mediana uguale (1709 contro 1706 ms con 5 chiamate), audio mai pronto prima della conferma, 0,5% di caratteri in più. In un turno una connessione riaperta dopo uno scarto ha fatto aspettare la risposta 1,8 s (§ 3.3).
- **Sintesi speculativa** [D, simulazione sui tempi registrati]:
  - da sola non recupera quasi nulla: 0 ms di mediana, 14 ms di media. La prima parola del modello arriva dopo la conferma del turno in 24 turni su 29;
  - diventa utile solo con un modello che dia la prima parola prima. Con 250 ms in meno di modello il lato agente scende da 2,11 a 1,86 s di mediana (sotto l'obiettivo di 1,9 s); senza sintesi speculativa scenderebbe solo a 2,02 s.
- **Sonda di 24 ore** [M]: 283 giri completi su 288 (98,3%). I 5 errori sono tutti di Mistral: 3 risposte 503, un timeout della sintesi e una connessione rifiutata dalla trascrizione. Nessun errore nostro (§ 1).
- **Telefonate (8)** [M]:
  - pausa registrata da 3CX con mediana fra 2,0 e 2,54 s;
  - nelle 4 del 5 dicembre, con il codice attuale, p95 2,54–3,2 s, a riposo e con 7 chiamate attive: obiettivo raggiunto;
  - percorso PBX, cioè pausa registrata meno lato agente: mediana 0,31–0,63 s, e sotto carico non cresce. Non c'è niente da segnalare a 3CX (§ 4).
- **`usage` della sintesi** [M]: Mistral riporta solo token. `prompt_tokens` sono i token del testo (2,47 caratteri per token). `completion_tokens` sono i campioni audio a 24 kHz. Non riporta né caratteri né secondi (§ 4.1).
- **Leva per i 0,4 s che mancano:** tempo alla prima parola del modello più basso, insieme alla sintesi speculativa (§ 2.5). Per la coda: una seconda richiesta al modello quando la prima non risponde entro 1,5 s.

## 1. Sonda di 24 ore

Dal 4 dicembre alle 11:55:41 al 5 dicembre alle 11:51:06 UTC: 288 giri, uno ogni 5 minuti, sul server Linux, in un processo separato dall'agente. Ogni giro fa una trascrizione, una richiesta di chat e una sintesi. File `results/probe-2026-12-04T11-55-35-748Z-4229.jsonl`; la tabella viene da `yarn report`, sezione 4b. **Giri completi riusciti, cioè con tutti e tre i servizi: 283 su 288 (98,26%).** [M]

| Servizio | Riuscite | Tempo p50 / p95 / max (solo riuscite) | Apertura WebSocket p50 / p95 / max | Errori (ora UTC, codice, di chi) |
| --- | --- | --- | --- | --- |
| Trascrizione (fine parlato → `turn.end`) | 287/288 (99,65%) | 1042 / 1154 / 2496 ms | 637 / 2675 / 4163 ms | 5 dic 02:35:47, connessione rifiutata («Failed to connect to transcription service»): Mistral [D] |
| Chat (prima parola) | 286/288 (99,31%) | 415 / 938 / 1741 ms | — | 4 dic 20:45:51 e 23:30:53, `http_503` («Service unavailable», codice 3831): Mistral [M] |
| Sintesi (primo audio) | 286/288 (99,31%) | 527 / 1341 / 11439 ms | 630 / 2394 / 8841 ms | 4 dic 17:45:46, `http_503` alla connessione: Mistral [M]. 4 dic 21:16:10, `timeout`, nessun `speech.audio.done` entro 20 s dopo una connessione riuscita: Mistral [M] |

**Di chi sono gli errori.** Tutti e 5 sono di Mistral. [M per i 503 e per il timeout; D, forte, per la connessione rifiutata.] Nello stesso giro di ogni errore, a pochi secondi di distanza, gli altri due servizi dello stesso host hanno risposto regolarmente: la rete del server verso Mistral funzionava e il processo non era bloccato. Nessun errore `network` e nessun buco nella sequenza dei giri: **nessun errore nostro.** [M]

Altre osservazioni [M]:
- **Code della sintesi:** 5 giri riusciti oltre 3 s. Sono il 4 dicembre alle 23:00 (3,6 s) e il 5 dicembre alle 00:01 (11,4 s), 08:06 (7,6 s), 10:01 (3,0 s) e 10:56 (3,3 s). In tutti la connessione si è aperta in 0,5–1 s: il ritardo è nella generazione.
- **Apertura dei WebSocket:** p95 2,4–2,7 s, massimo 8,8 s. Nell'agente pesa all'inizio della chiamata, sul benvenuto, non sui turni: le connessioni si aprono una volta per chiamata.
- **Andamento nella giornata**, mediane per fascia oraria UTC:

| Servizio | 08–12 | 12–15 | 15–19 | 19–24 | 00–08 |
| --- | --- | --- | --- | --- | --- |
| Trascrizione | 1066 | 1054 | 1049 | 1037 | 1034 |
| Chat | 400 | 458 | 480 | 438 | 373 |
| Sintesi | 483 | 457 | 478 | 537 | 637 |

  La chat è più lenta del 15–20% nel pomeriggio, come nelle telefonate (§ 2.3). Nella sonda resta comunque sotto i 500 ms, perché la richiesta è breve (60 token, conversazione vuota); nelle telefonate la conversazione cresce.
- **Server `eu`:** sullo stesso server le sessioni vocali del motore managed rispondono 404 (`docs/poc-0b-report.md`). La cascata invece completa il 98,3% dei giri.

Criterio usato per distinguere gli errori dal codice dell'evento `cascade_probe`:
- sono nostri `network`, con la rete del server giù, e i blocchi del processo, che si vedono come buchi nei giri;
- sono di Mistral `http_5xx`, `http_429`, `server_closed`, `timeout`, `no_text` e `no_turn_end`;
- un errore generico di connessione, come quello delle 02:35, si attribuisce guardando gli altri servizi dello stesso giro.

## 2. Dove vanno i 2,2 s lato agente con domande vere

### 2.1 Metodo

Nuovo comando `yarn analyze-turns` (`src/report/turn-split.ts`). Per ogni turno della cascata abbina il `cascade_turn` al suo `turn_latency`: il primo frame scritto a 3CX cade entro −50/+800 ms dal primo audio della sintesi. Poi divide il lato agente in cinque tratte, che sommate danno il `turn_latency` esatto:

1. fine del parlato secondo il VAD dell'agente (`turn_latency.t0`) → ultimo `turn.eager_end`;
2. `turn.eager_end` → `turn.end`;
3. `turn.end` → prima parola del modello. È negativa se il modello risponde prima di `turn.end`: il modello parte su `eager_end`;
4. prima parola → primo audio pronto della sintesi;
5. primo audio → primo frame scritto a 3CX.

Riporta anche:
- il tempo del modello dalla richiesta alla prima parola;
- il tempo della sintesi dal primo testo al primo audio;
- la lunghezza della domanda;
- le risposte anticipate scartate;
- i `turn.resume` (da `stt_trace`).

**Limite:** la lunghezza della prima frase della risposta non era registrata. Da stasera `cascade_turn.firstSentenceChars` la scrive; per le telefonate di oggi manca.

### 2.2 Telefonate B (`agent-1163`), 1144 e 1150, cascata

29 turni, tutti abbinati [M]. Valori in ms, p50 / p95.

| Tratta | 1144 (7) | 1150 (11) | B, 1163 (11) | **Tutte (29)** |
| --- | --- | --- | --- | --- |
| **Lato agente** | 2064 / 2301 | 2167 / 3967 | 2222 / 7661 | **2107 / 3967** |
| 1. Fine parlato → ultimo `eager_end` | 613 / 670 | 686 / 1657 | 824 / 1096 | **686 / 1096** |
| 2. `eager_end` → `turn.end` | 494 / 561 | 491 / 538 | 439 / 511 | **472 / 538** |
| 3. `turn.end` → prima parola | 80 / 553 | 188 / 559 | 407 / 5626 | **285 / 651** |
| 4. Prima parola → primo audio | 684 / 1085 | 679 / 2284 | 564 / 787 | **638 / 1085** |
| 5. Primo audio → frame a 3CX | 14 / 44 | 10 / 51 | 12 / 32 | **12 / 44** |
| Modello: richiesta → prima parola | 576 / 1050 | 641 / 1046 | 792 / 6137 | **752 / 1119** |
| Sintesi: primo testo → primo audio | 684 / 959 | 678 / 2284 | 564 / 787 | **638 / 974** |
| Domanda (caratteri) | 34 / 48 | 33 / 54 | 33 / 52 | **33 / 53** |
| Risposte anticipate scartate per turno | 1,86 | 3,64 | 1,91 | **2,55** |
| Pause riprese (`cascade_barge_in` resumed) | 0 | 1 | 0 | 1 |

- La 1150 ha un turno con 18 `turn.resume` in fila, cioè 18 risposte anticipate scartate. Senza quel turno la media scende a 2,2.
- La telefonata D (`agent-1169`, nuovo `phoneStyle`) ha:
  - lato agente 1769 / 2752;
  - tratta 1: 391 ms, con `turn.resume` in 6 turni su 10;
  - sintesi: 535 ms.

  Conferma la lettura del § 2.4: la mediana più bassa della D viene da meno `turn.resume`, non dalla modifica dello stile [D].

### 2.3 Confronto con i run del bot

Stesse tratte, p50 [M]:

| Tratta | Bot mattina (`f91e9f55`, `27faccd1`, `6874f95b`; 99 turni) | Bot pomeriggio (`38f0a887`, `2f8e5650`; 169 turni, insieme alle telefonate 1144 e 1150) | Telefonate (29) |
| --- | --- | --- | --- |
| **Lato agente** | **1527–1645** | **1942–2055** | **2107** |
| 1. Fine parlato → ultimo `eager_end` | 280–352 | 397–411 | 686 |
| … di cui fine parlato → **primo** `eager_end` | 264–292 | — | 327 |
| … di cui primo → ultimo `eager_end` (`turn.resume`) | 0 (media 109–142) | — | 296 (media 776) |
| Turni con almeno un `turn.resume` | 4/10, 13/46 | — | 25/29 |
| 2. `eager_end` → `turn.end` | 460–485 | 468–480 | 472 |
| 3. `turn.end` → prima parola | 186–225 | 329–400 | 285 |
| 4. Prima parola → primo audio | 450–524 | 576–658 | 638 |
| Modello: richiesta → prima parola | 457–474 | 629–656 | 752 |
| Sintesi: primo testo → primo audio | 450–508 | 569–650 | 638 |
| Domanda (caratteri) | 49 | 49 | 33 |

Da dove vengono i circa 0,5–0,6 s in più delle telefonate, rispetto ai run del bot della mattina:

- **Tratta 1, +0,35–0,4 s: è il parlato** [M sui tempi, D sulla causa].
  - Il primo `eager_end` arriva quasi allo stesso momento: 327 ms dopo la fine del parlato al telefono, 264–292 ms col bot.
  - La differenza è `turn.resume`. Al telefono Voxtral ritira la fine del turno in 25 turni su 29 e la riannuncia circa 300 ms dopo (mediana). Col bot la ritira in un turno su tre o quattro (4 su 10, 13 su 46).
  - Nessun turno del telefono è senza parole nuove fra il primo `eager_end` e la risposta. Il ritiro arriva insieme alle ultime parole trascritte, in ritardo rispetto al parlato (ritardo di trascrizione 160 ms).
  - I prompt del bot sono WAV puliti, che finiscono nel silenzio digitale. Il parlato al telefono ha code di voce, pause e rumore di linea.
- **Tratte 3 e 4, +0,2 s: è Mistral, nel pomeriggio** [M].
  - Nelle telefonate il modello mette 752 ms per la prima parola e la sintesi 638 ms per il primo audio. Nei run del bot della mattina: 457–474 e 450–508.
  - Nei run del bot del pomeriggio, fatti **nello stesso momento** delle telefonate 1144 e 1150, il modello mette 629–656 ms e la sintesi 569–650.
  - Il rallentamento colpisce quindi bot e telefono allo stesso modo: dipende dall'ora, non dalla telefonata [D].
  - Anche la sonda lo vede: tempo alla prima parola fra 300 e 1070 ms nella giornata, 837–980 ms fra le 16:00 e le 16:20 UTC [M].
- **Ipotesi scartata:** che la richiesta al modello sia più lenta subito dopo averne annullata una, per una connessione HTTPS da riaprire. Su 953 turni del bot il tempo alla prima parola è lo stesso:
  - richieste partite subito dopo un annullamento: 469 ms (bot);
  - richieste partite su un `eager_end`: 477 ms (bot) [M].

Il bot del pomeriggio sta a 1,94–2,06 s di lato agente. A parità di ora, le domande vere costano circa 0,1 s in più, non 0,6 [D].

### 2.4 Turno da 7,7 s della telefonata B (turno 4)

Sequenza dal JSONL dell'agente, in ms dalla fine del parlato secondo il VAD [M]:

| Evento | ms |
| --- | --- |
| Primo `eager_end` | +305 |
| `turn.resume` + parole | +624 |
| Secondo `eager_end` | +735 |
| `turn.resume` + parole | +773 |
| Ultimo `eager_end`: parte la richiesta al modello | **+828** |
| `turn.end` | +1339 |
| **Prima parola del modello** | **+6965** (6137 ms dopo la richiesta) |
| Primo audio della sintesi | +7629 (664 ms dopo la prima parola, normale) |
| Primo frame a 3CX | +7661 |

- **Trascrizione regolare:** `eager_end` → `turn.end` 511 ms, come gli altri turni.
- **Nessuna interruzione:** nessun `cascade_barge_in` né `interruption` nella telefonata.
- **Nessun errore:** nessun `call_error`.
- **Nessun nuovo tentativo nascosto:** l'SDK `@mistralai/mistralai` ha `retryConfig: { strategy: "none" }` di default per `chat.stream` [M, `node_modules/@mistralai/mistralai/esm/funcs/chatStream.js`]. Un errore 429 o 5xx avrebbe prodotto un `call_error`.
- **La richiesta è stata una sola:** quella partita sull'ultimo `eager_end` (`llmStartAt` = `eagerEndAt`).
- **Quanto è raro:** su tutti i 993 turni della cascata registrati dal 2 dicembre [M]:
  - tempo alla prima parola p50 479 ms, p95 1489, p99 2068;
  - oltre 3 s: 2 turni, il 4 dicembre alle 14:49 (8,3 s, una chiamata del bot) e alle 15:49 UTC (6,1 s, questo).
  - Nella stessa ora una chiamata del bot ha avuto anche una sintesi da 3,85 s, e la telefonata 1150 una da 2,28 s (il suo turno 4, 3,97 s di lato agente).

**Conclusione** [D, forte]: è **Mistral**, un picco del modello di chat, non il nostro codice né il parlato.

Rimedio proposto, non implementato: una **richiesta di riserva**. Se la prima parola non arriva entro 1,5 s (sopra il p99 di 2,07 s quasi mai), si manda la stessa richiesta una seconda volta e si usa la prima che risponde.
- Costo: una richiesta in più in circa il 5% dei turni (p95 del tempo alla prima parola: 1489 ms).
- Effetto simulato sulle 29 risposte [D]: p95 da 3,97 a 3,52 s, e il turno da 7,7 s diventa di circa 3 s.

### 2.5 Quale leva recupera i 0,4 s

Simulazione sui 29 turni delle telefonate. Si ricalcola il primo audio con i tempi registrati di modello e sintesi:
- oggi la sintesi parte a max(prima parola, conferma);
- con la sintesi speculativa l'audio è pronto a max(prima parola + sintesi, conferma).

La conferma è `turn.end` + 50 ms.

| Scenario [D] | Lato agente p50 | p95 |
| --- | --- | --- |
| Oggi | 2107 | 3967 |
| Sintesi speculativa | 2107 | 3967 |
| Risposta anticipata tenuta dopo `turn.resume`, se le parole non cambiano | 2107 (nessun turno senza parole nuove) | 3967 |
| Modello −150 ms | 2031 | 3817 |
| Modello −150 ms + sintesi speculativa | 1957 | 3817 |
| Modello −250 ms | 2023 | 3717 |
| **Modello −250 ms + sintesi speculativa** | **1857** | 3717 |
| Modello −350 ms + sintesi speculativa | 1757 | 3617 |
| Richiesta di riserva a 1,5 s | 2107 | 3524 |

Lettura [D]:
- **La sintesi speculativa da sola non serve con i tempi di oggi.** Risparmia qualcosa solo se la prima parola del modello arriva prima della conferma del turno: 5 turni su 29, 14 ms di media.
- **Il collo di bottiglia è il tempo alla prima parola del modello**, 752 ms contro una finestra fra `eager_end` e conferma di circa 520 ms. Accorciato quello, la sintesi speculativa nasconde anche la sintesi: i due risparmi si sommano.
- **Leva consigliata:** portare il tempo alla prima parola sotto i 500 ms, insieme a `speculativeTts`. Recupera 0,25–0,35 s di mediana.
  - Modi possibili, da misurare: un modello più piccolo, come `ministral-8b`, da valutare anche per la qualità delle risposte; un prompt di sistema più corto.
  - La mattina Mistral Small ci arriva da sé (457–474 ms): i run del bot della mattina stanno a 1,53–1,65 s.
- **Tratta 1:** l'altra parte grande, 0,69 s. Si riduce solo cambiando il rilevamento dei turni (ritardo di trascrizione, soglie di Voxtral), oggi bloccato dalle decisioni prese.

## 3. Sintesi speculativa

### 3.1 Cosa fa (`cascade.speculativeTts`, spenta di default)

- **Partenza:** la risposta anticipata, partita su `turn.eager_end`, viene sintetizzata appena il modello dà le prime parole. Succede solo se la connessione della sintesi è libera: nessuna risposta precedente in generazione, nessuna pausa per un'interruzione.
- **Audio trattenuto:** non va a 3CX. Alla conferma del turno passa subito in uscita.
- **Risposta scartata** (`turn.resume`, parole che cambiano il testo): si scarta anche il suo audio.
  - Se la generazione è ancora in corso, la connessione della sintesi si riapre in background con `replaceTts()`, perché la generazione non si può annullare.
  - Se è già finita, non serve riaprire.
- **Funzioni:** partono solo dopo `turn.end`, come prima. Il testo che il modello dice prima di una funzione può essere già sintetizzato.
- **Caso di riserva:** se la connessione venisse sostituita mentre una risposta non confermata la usa, il suo testo torna fra quello trattenuto e viene sintetizzato alla conferma, come senza l'opzione. Non dovrebbe succedere.

Misure nuove (campi opzionali; i campi esistenti non cambiano):
- `cascade_turn`:
  - `speculativeTts`;
  - `audioReadyBeforeConfirm`;
  - `audioReleasedAt`;
  - `specTtsSavedMs`: risparmio stimato, cioè min(conferma − inizio sintesi, tempo della sintesi al primo audio);
  - `specTtsDiscarded` e `ttsReopened` nel turno;
  - `firstSentenceChars`.
- `call_usage`:
  - `ttsCharsDiscarded`: caratteri sintetizzati e scartati, cioè il costo in più; sono compresi in `ttsChars`;
  - `specTtsGenerations` e `specTtsDiscarded`;
  - `ttsReopened`.
- `yarn analyze-turns` riporta queste misure per turno e per run. Con l'opzione, la tratta 4 arriva fino al rilascio dell'audio, non al suo arrivo: la somma delle tratte resta il lato agente.

Test (`test/cascade.test.ts`, 7 nuovi):
- spenta di default, niente sintesi prima di `turn.end`;
- conferma con audio già pronto: nulla suona prima di `turn.end`, poi suona subito;
- scarto su `turn.resume` con generazione in corso: la connessione si riapre;
- turno confermato con testo diverso: la generazione era finita, quindi nessuna nuova connessione e suona solo la risposta giusta;
- il chiamante continua a parlare durante l'audio trattenuto: non suona mai, e il turno successivo funziona;
- le funzioni partono solo dopo la conferma.

`yarn build && yarn lint && yarn test`: 153 test, tutti passati (PowerShell, PC).

### 3.2 Cosa ci si aspetta dai run [D]

Nei run del bot della mattina la prima parola arriva 186–225 ms (p50) dopo `turn.end`, quindi dopo la conferma. Ci si aspetta un risparmio piccolo, 0–50 ms di mediana, e pochi caratteri in più: le risposte scartate lo sono di solito prima della loro prima parola. I run servono a confermarlo e a misurare il costo.

### 3.3 Risultati dei run

4 dicembre, dalle 17:46 alle 18:00 UTC, bot e agente sul server. Prima `config.yaml`, poi `config-spec.yaml`, identico salvo `cascade.speculativeTts: true`. Tutti i run hanno finito con `outcome: completed`. Valori in ms [M].

| Run | `speculativeTts` | Chiamate | Turni | Lato agente p50 / p95 | `turn.end` → primo audio p50 / p95 | Risposte scartate per turno | Connessioni riaperte | Caratteri in più |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ac78b0f3` | no | 1 | 8 | 1478 / 2058 | 586 / 1234 | 1,38 | 0 | 0 |
| `92fdfed4` | no | 5 | 42 | 1709 / 2824 | 809 / 1749 | 1,60 | 3 (interruzioni) | 0 |
| `104f0365` | sì | 1 | **2** | 1417 / 1579 | 561 / 628 | 1,00 | 0 | 0 |
| `45e801fb` | sì | 5 | 41 | 1706 / 3449 | 830 / 2599 | 1,49 | 4 (3 per scarti, 1 per un'interruzione) | 51 su 10 375 (0,5%) |

Uso della sintesi speculativa nei due run con l'opzione accesa [M]:
- partita in 12 turni su 43. Negli altri 31 la prima parola è arrivata dopo la conferma: si è seguito il percorso normale;
- **audio pronto prima della conferma: 0 turni su 43**;
- risparmio stimato (`specTtsSavedMs`): 20 ms di media nel run da 5 chiamate, al massimo 173 ms;
- generazioni scartate: 3, tutte ancora in corso, quindi 3 connessioni riaperte;
- costo in più: 51 caratteri, circa $0,0007.

**Costo nascosto: l'attesa della connessione riaperta** [M]. Quando una sintesi speculativa viene scartata mentre è in corso, la risposta confermata deve aspettare la nuova connessione:
- chiamata `agent-1181`, turno 4: la sintesi è partita **1830 ms** dopo la prima parola, e il lato agente è stato 3298 ms invece di circa 1600;
- `agent-1182`, turno 4: 334 ms di attesa;
- `agent-1182`, turno 7: la connessione era già pronta.

Il p95 del run acceso (3449) è più alto di quello spento (2824). Una parte viene da questa attesa; un'altra dai picchi della sintesi di Mistral, presenti in entrambi i run (fino a 4,46 s nel run acceso, 2,27 s in quello spento). Con un run per parte il p95 non si attribuisce con sicurezza [D].

Errori di Mistral durante i run [M]:
- **`104f0365`:** la chiamata è finita dopo 38 s, al terzo turno. Mistral ha chiuso la connessione della sintesi (`RealtimeSpeechException: Connection closed by the server`), 2,6 s dopo la fine del turno 2, senza nessuna generazione in corso. L'agente tratta la chiusura come fatale (`tts_failed`) e chiude la chiamata.
  - Lo stesso errore c'era già il 3 dicembre alle 21:39, prima di questa opzione: 2 volte su circa 120 chiamate della cascata. È Mistral, non l'opzione [D].
  - Il run da 1 chiamata con l'opzione accesa ha quindi solo 2 turni: non è confrontabile.
- **`45e801fb`:** due 503 della chat (`upstream connect error`) su richieste anticipate. Non fatali: la risposta è ripartita a `turn.end`.

**Lettura** [D]:
- la sintesi speculativa fa quanto previsto (§ 3.2): con la prima parola del modello quasi sempre dopo la conferma, non accorcia la mediana (1709 contro 1706 ms con 5 chiamate);
- costa pochissimo in caratteri, ma una riapertura della connessione può aggiungere fino a 1,8 s a un turno;
- per renderla utile serve un modello più rapido (§ 2.5) e **una connessione della sintesi di riserva già aperta**, così uno scarto non fa aspettare la risposta successiva.

## 4. Telefonate di prova

Telefonate dall'interno 512, scaletta dell'Appendice A dell'addendum. Le pause vengono dalla registrazione stereo di 3CX: `yarn analyze-recording --channels caller,agent`, senza i casi dubbi. Ogni pausa è abbinata al `turn_latency` dello stesso turno; la registrazione `n` corrisponde all'agente `agent-(n+1)`. La **differenza** è pausa registrata − lato agente: il percorso PBX in andata e ritorno, più le differenze fra i due VAD. Valori in ms. [M]

| Telefonata | Configurazione | Carico | Registrazione 3CX p50 / p95 | Lato agente p50 / p95 | Differenza p50 / max | Turni abbinati |
| --- | --- | --- | --- | --- | --- | --- |
| A1 (1185, 4 dic 18:16) | `speculativeTts` acceso | nessuno | 2380 / 5420 | 1922 / 4401 | 383 / 2519 | 11/11 |
| A2 (1187, 4 dic 18:20) | `speculativeTts` acceso | nessuno | 2400 / 3160 | 1693 / 2754 | 625 / 825 | 10/11 |
| S1 (1189, 4 dic 18:25) | `speculativeTts` spento | nessuno | 2200 / 4560 | 1765 / 3847 | 554 / 1674 | 10/11 |
| S2 (1191, 4 dic 18:29) | `speculativeTts` spento | nessuno | 2540 / 4240 | 1916 / 3770 | 469 / 984 | 11/11 |
| L1 (1194, 5 dic 08:52) | spento, nuovo `phoneStyle` | **nessuno** (il bot non è partito) | 2000 / 2720 | 1702 / 2565 | 379 / 398 | 8/9 |
| L2 (1196, 5 dic 08:56) | spento, nuovo `phoneStyle` | **nessuno** (il bot non è partito) | 2440 / 2940 | 1985 / 2546 | 414 / 535 | 11/12 |
| C1 (1204, 5 dic 10:15) | spento, nuovo `phoneStyle` | 6 chiamate del bot (7 attive) | 2160 / 3200 | 1808 / 2807 | 391 / 489 | 11/11 |
| C2 (1212, 5 dic 10:22) | spento, nuovo `phoneStyle` | 6 chiamate del bot (7 attive) | 2280 / 2540 ¹ | 1973 / 2254 | 307 / 351 | 11/14 |

Orari UTC.

¹ Con tutte le 14 pause, l'analisi della registrazione dà 2280 / **5160**. La pausa da 5,16 s non è un'attesa: l'agente sta dicendo una sola risposta di 35 s (494 caratteri, da 79,3 a 114,2 s, con stacchi di 0,4 s fra le frasi). Nel frattempo sul canale del chiamante c'è un rumore debole (−54 dBFS) che l'analisi prende per una domanda. Le altre 2 pause non abbinate sono un'interruzione del chiamante. [M]

Run del bot durante C1 e C2, lato agente, comprese le telefonate [M]:

| Run | Chiamate | Turni | Lato agente p50 / p95 | VAD → ultimo `eager_end` | Modello: richiesta → prima parola | Sintesi: primo testo → primo audio |
| --- | --- | --- | --- | --- | --- | --- |
| `3c8ea852` (C1) | 6 + 1 | 172 | 1904 / 3515 | 329 / 822 | 577 / 1376 | 586 / 1548 |
| `b10df2cf` (C2) | 6 + 1 | 143 | 1940 / 2824 | 313 / 751 | 650 / 1487 | 594 / 1192 |

Osservazioni:
- **L1 e L2 non sono sotto carico.** Mentre si facevano, il registro dell'agente del 5 dicembre (`agent-2026-12-05T08-51-14-028Z-6922`) ha solo queste due chiamate, e non c'è nessun file `bot-*` di quel momento: il bot non era stato avviato. [M] Le telefonate sotto carico sono C1 e C2.
- **Sotto carico (7 chiamate attive) il percorso PBX non cambia.** La differenza ha mediana 0,39 e 0,31 s, come a riposo nelle telefonate dello stesso giorno (0,38 e 0,41 s). [M] Non c'è il ritardo fisso in più comparso sotto carico nelle prove precedenti. La pausa registrata è 2160 / 3200 e 2280 / 2540: dentro l'obiettivo di 2,5 / 3,5 s in entrambe le telefonate. [M]
- Nel run `b10df2cf` l'agente ha chiuso 2 chiamate del bot su 6 dopo 233 e 281 s, con la funzione di fine chiamata. Il bot le registra come `stream_closed`. Il modello ha deciso di chiudere dopo la 17ª e la 18ª domanda del bot, che ripete in ciclo le stesse 5 domande. [M] È un effetto della scaletta del bot, non un guasto [D]. Il 4 dicembre, con il vecchio `phoneStyle`, non era successo in nessuna chiamata del bot: può darsi che il nuovo testo («quando il cliente dice di aver finito») renda il modello più pronto a chiudere [D, debole].
- «no welcome message heard» compare in 4 e 2 chiamate del bot su 6. Succede in tutti i run con 5–6 chiamate (2–3 per run il 4 dicembre), mai con una chiamata sola: è il bot che si collega a benvenuto già iniziato. [M]
- **A riposo, in 6 telefonate su 6, la pausa registrata ha mediana fra 2,0 e 2,54 s (obiettivo ≤ 2,5 s).** Il p95 è sotto i 3,5 s solo in A2, L1 e L2. Nelle altre la coda viene dal lato agente, cioè dal modello o dalla sintesi, non dal PBX: per esempio A1 ha p95 4401 ms già lato agente. [M]
- **Percorso PBX:** la differenza ha mediana fra 0,38 e 0,63 s. In L1 e L2 è stabile (0,34–0,54 s per turno). Il valore più alto è un turno di A1 (2,5 s), unico nella chiamata. [M] È più dei 0,3 s ammessi per un ritardo fisso. Una parte sono le differenze di VAD (la registrazione chiude la parola a 8 kHz, l'agente con il suo VAD): non si può dividere senza un orologio comune. [D]
- In L1 due pause hanno differenza negativa (−1,3 e −1,1 s). Sono interruzioni del chiamante: la registrazione misura dalla fine della sua seconda frase, l'agente dalla prima. L1 ha 5 interruzioni; L2 nessuna. [M]
- A1–S2 girano sul commit `66b26b6`, con il vecchio `phoneStyle`: in S1 l'utente ha sentito «se ha bisogno di altro chieda pure» a ogni risposta. L1 e L2 girano sul commit `605efa7`, con il `phoneStyle` del commit `5f9d036`: l'utente conferma che le offerte non ci sono più.

### 4.1 Cosa riporta Mistral nell'`usage` della sintesi (`tts_usage`)

L'evento `tts_usage` (commit `605efa7`) registra l'`usage` di ogni `speech.audio.done` così come arriva dal WebSocket, prima che l'SDK lo riempia con i valori di default. Dati: 24 generazioni delle telefonate L1 e L2, tutte con `usageSource: raw`. [M]

| Campo | Presente | Cosa conta |
| --- | --- | --- |
| `prompt_tokens` | sì | token del testo inviato: 1398 token per 3452 caratteri, cioè **2,47 caratteri per token** in italiano |
| `completion_tokens` | sì | **campioni audio a 24 kHz**: `completion_tokens / audioMs` vale **24,0 esatto** in 24 generazioni su 24 |
| `total_tokens` | sì | `prompt_tokens + completion_tokens` (sempre) |
| caratteri | **no** | — |
| secondi di audio | **no** (si ricavano: `completion_tokens / 24000`) | — |

Esempio: 76 caratteri inviati danno `prompt_tokens` 33 e `completion_tokens` 128640, cioè 5,36 s di audio. [M]

Conseguenze:
- La sintesi è fatturata a caratteri, ma l'`usage` non li riporta. Il conteggio va fatto lato nostro, come già fa `call_usage.ttsChars`: 2007 + 1445 = 3452 caratteri, uguale alla somma di `charsSent`. [M]
- `completion_tokens` misura la durata dell'audio generato, non dei token di testo. In un controllo dei costi non va sommato ai token del modello di chat. [D]
- La cifra dell'Appendice A resta una stima a caratteri. Non si può confrontare con un consumo per token che Mistral non espone per la sintesi. [D]

## 5. Raccomandazione

- **`speculativeTts` di default: no.** Nei run non accorcia la mediana e può allungare un turno fino a 1,8 s quando riapre la connessione (§ 3.3). Va riconsiderata con un modello più rapido e con una connessione della sintesi di riserva.
- **Affidabilità:** riaprire la connessione della sintesi quando Mistral la chiude, invece di chiudere la chiamata (2 chiamate su circa 120). Ripetere una volta la richiesta al modello dopo un 503. Nella sonda gli errori di Mistral sono l'1,7% dei giri, cioè circa 1 turno su 170 per servizio [M sulla sonda, D sui turni]. Senza nuovo tentativo, ognuno di questi è un turno senza risposta.
- **Obiettivo di lato agente p50 ≤ 1,9 s:** al limite. Il 5 dicembre, in tarda mattinata, le telefonate hanno 1702, 1985, 1808 e 1973 ms e i due run del bot 1904 e 1940 ms. [M] Con il modello lento del pomeriggio non ci si arriva. Per avere margine serve circa 0,25 s in meno sulla prima parola del modello, insieme alla sintesi speculativa (§ 2.5) [D]. Il rilevamento dei turni resta escluso: è bloccato dal brief.
- **Obiettivo sulla registrazione 3CX** (2,5 / 3,5 s): nelle 4 telefonate del 5 dicembre, con il codice attuale, è raggiunto: L1, L2, C1 e C2 hanno p50 2,0–2,44 s e p95 2,54–3,2 s, a riposo e con 7 chiamate attive. [M] Nelle telefonate del 4 dicembre il p95 era sopra 3,5 s in 3 su 4: la coda viene dal lato agente (il modello, nelle ore lente), non dal PBX (§ 4). Il campione è piccolo, 4 telefonate da 11 domande: il p95 di ciascuna è in pratica il suo turno peggiore. [D]
- **Coda:** richiesta di riserva al modello (§ 2.4).
- **Segnalazione a 3CX: non serve.** Sotto carico il percorso PBX resta 0,31–0,39 s, come a riposo, e non compare il ritardo fisso in più. [M] Gli 0,3–0,6 s fissi del percorso valgono per ogni telefonata, anche a riposo. Il 4 dicembre la mediana è arrivata a 0,63 s, ma senza un orologio comune non si può dividere quella parte dalla differenza fra i due VAD. Non c'è un fatto preciso da segnalare. [D]

## 6. Modifiche al codice

| Commit | Contenuto |
| --- | --- |
| `2a1312c` | `yarn analyze-turns`: ripartizione del lato agente per turno della cascata, per prefisso di `callId` o per run del bot; tipi dei nuovi campi |
| `be9a54d` | `cascade.speculativeTts` (spenta di default); `firstSentenceChars`, caratteri scartati e connessioni riaperte negli eventi; README |
| `5f9d036` | `phoneStyle` di default: niente offerte di altro aiuto dopo ogni risposta, una sola volta a un ringraziamento o a un saluto |
| `605efa7` | evento `tts_usage`: `usage` di ogni `speech.audio.done` letto dal WebSocket, con i caratteri inviati e la durata dell'audio |

Non toccati: il motore managed, `AgentCallMeter`, il VAD, le soglie, `turn_latency`. Con l'opzione spenta il comportamento dell'agente non cambia: gli eventi hanno solo campi in più.

## Appendice A. Costo stimato delle prove [D]

Con circa $0,017 al minuto di chiamata (addendum § 4.3):
- run del bot, 2 × (1 + 5 chiamate × 180 s) = 36 minuti: **~$0,61**, più i caratteri scartati, attesi pochi;
- telefonate, 6 × circa 4 minuti: **~$0,41**;
- carico del bot durante le ultime 2 telefonate, 6 chiamate × 6 minuti × 2: **~$1,2**.

## Appendice B. Run del bot con e senza `speculativeTts`

Da fare solo dopo la conferma dell'utente. I comandi sono nel messaggio di sessione del 4 dicembre: aggiornamento del server, configurazione `config-spec.yaml`, un agente per volta.

## Appendice C. Telefonate

Stessa scaletta dell'addendum, Appendice A. Istruzioni passo passo nel messaggio di sessione del 4 dicembre.
