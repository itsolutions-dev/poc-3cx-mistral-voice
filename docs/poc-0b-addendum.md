# Fase 0b, addendum: bot di carico, latenza percepita, disponibilità della cascata

Addendum a `docs/poc-0b-report.md`, 4 dicembre 2026.
Branch `claude/phase-0b-cascade` (non pushato), cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

> **Stato: bozza.** Codice e procedure sono pronti e provati con test unitari. I run di carico (§ 2) sono fatti; la prova al telefono (§ 3) e la sonda di 24 ore (§ 4) no: le loro tabelle sono vuote (`—`).

Decisioni già prese, non rimesse in discussione: motore a cascata, server `eu`, configurazione da `config.yaml`, ritardo di trascrizione 160 ms, attesa a fine turno 50 ms.

## 1. Correzioni al bot di carico

### 1.1 Causa del run appeso del 3 dicembre [M, sul codice dell'SDK]

L'`AudioWriter` di `@3cx/call-control-sdk` 0.1.x svuota il buffer solo mentre lo stream di invio (POST) è aperto. Quando 3CX chiude la chiamata, l'SDK riprova a riaprire lo stream senza fine. Il buffer resta pieno e `onceDrained` non arriva mai.

Il bot aspettava `onceDrained` alla fine di ogni prompt, senza limite di tempo. Lo stream di ricezione chiuso (`Premature close`) veniva solo scritto nel log. Il bot restava quindi fermo sul prompt successivo, per sempre.

### 1.2 Cosa cambia

- **Stream di ricezione chiuso o in errore durante la chiamata:**
  - lo scenario si interrompe subito;
  - la chiamata viene chiusa (`drop`, con un limite di 5 s);
  - si registrano `call_ended.reason: stream_closed` e `call_error` (`audio/stream_closed`, fatale).
- **Prompt non inviato** entro la sua durata più 5 s: errore `play_timeout`, la chiamata finisce.
- **Tempo massimo del run:** durata prevista + 120 s fissi. La durata prevista è `stagger × (chiamate − 1) + durata` per lo scenario di concorrenza; per le interruzioni è `--duration`, 900 s di default. Allo scadere:
  - le chiamate vengono interrotte (`call_ended.reason: run_timeout`);
  - hanno 15 s per chiudersi;
  - poi il bot scrive `run_marker` di fine con `outcome` e `callsLeft` ed esce comunque.
- **Test:**
  - stream finto che si chiude a metà: la chiamata finisce in meno di 2 s invece di oltre 70;
  - stream chiuso con un prompt che non viene mai inviato;
  - run interrotto dal tempo massimo;
  - attesa delle chiamate bloccate.

## 2. Dove si perde il tempo fra agente e bot

### 2.1 Metodo

**Orologi.** Agente e bot usano `performance.timeOrigin + performance.now()`, cioè l'ora epoch in millisecondi [M, `src/metrics/clock.ts`]. Il riferimento è quindi lo stesso. Ogni processo però fissa l'origine all'avvio e poi va per conto suo: un salto NTP dopo l'avvio dell'agente sposterebbe i due orologi.

Per misurarlo, `process_sample` registra ora anche `wallMinusClockMs` (`Date.now()` meno l'orologio del processo). Agente e bot lo scrivono ogni secondo. `yarn analyze-path` sposta i tempi dell'agente sull'orologio del bot con la differenza fra i due valori. Questo vale solo con i due processi sullo stesso host. Con il bot sul PC conta anche l'errore NTP fra le due macchine, che non è misurato.

**Ritardo in ricezione del bot** (`bot_rx_timing`, uno per chiamata):
- ritardo del frame n = arrivo(n) − (arrivo del primo frame + n × 20 ms);
- si riportano p50, p95, massimo, minimo e valore finale;
- buchi: pause fra due frame di almeno 100 ms;
- raffiche: almeno 5 frame, cioè 100 ms di audio, arrivati entro 20 ms.

Un ritardo minimo negativo indica che il primo frame era già in ritardo, oppure che dei frame sono andati persi.

**Andata e ritorno** (`bot_turn` per turno, `yarn analyze-path`):
- **Abbinamento delle chiamate:** con il `callid` 3CX, che l'agente già scrive nel suo `callId` (`agent-<callid>-<id>`) e il bot ora registra. Se le due tratte non hanno lo stesso `callid`, si abbinano per sovrapposizione temporale dei turni.
- **Abbinamento dei turni:** per finestra temporale.
- **Andata** = fine del parlato vista dall'agente − `t0` del bot. Si riporta anche l'andata dalla fine del parlato del prompt: `t0` meno il silenzio finale del WAV, 60–180 ms secondo il prompt [M]. È questa la cifra da leggere: altrimenti il silenzio finale del WAV viene sottratto all'andata.
- **Ritorno** = primo audio sentito dal bot − primo audio scritto dall'agente.
- **Controllo:** andata + lato agente + ritorno = lato bot vale per costruzione, quindi controlla solo l'abbinamento. Il controllo degli orologi sono i segni: un'andata o un ritorno negativi indicano orologi non allineati.

### 2.2 Risultati

| Run | Bot su | Chiamate | Andata p50 / p95 | Lato agente p50 / p95 | Ritorno p50 / p95 | Lato bot p50 / p95 | Ritardo in ricezione p95 / max |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `f91e9f55` | server | 1 | 70 / 73 | 1645 / 1918 | 184 / 206 | 1815 / 2076 | 1 / 13 |
| `27faccd1` | server | 5 | 82 / 91 | 1607 / 1985 | 870 / 1205 | 2454 / 2985 | 701 / 1533 |
| `4aea3868` | PC | 1 | 375 / 518 | 1526 / 2088 | 646 / 884 | 2403 / 3151 | 562 / 1018 |
| `a874d8f9` | PC | 5 | 231 / 415 | 1651 / 2150 | 1217 / 1610 | 2955 / 3586 | 1019 / 1902 |
| `6874f95b` | server | 5 | 65 / 100 | 1527 / 1870 | 927 / 1175 | 2480 / 2896 | 923 / 1463 |

Tutti i valori in ms [M], 4 dicembre 2026, agente sul server Linux con motore a cascata su `eu`. L'andata è quella dalla fine del parlato del prompt. Il ritardo in ricezione è il peggiore fra le chiamate del run. Turni abbinati per `callid`: 10/10, 43/43, 9/9, 48/48, 46/46. Il run `6874f95b` è la verifica della causa, descritta più sotto. Tutti i run sono finiti con `outcome: completed` e nessuna chiamata rimasta aperta.

Lettura:
- **Il lato agente non cambia** fra 1 e 5 chiamate, né spostando il bot: 1,5–1,65 s di mediana [M].
- **Percorso PBX a riposo, bot sul server:** 70 ms all'andata e 184 ms al ritorno, circa 250 ms in tutto [M].
- **Con 5 chiamate il ritorno sale a 870 ms di mediana** [M]:
  - il ritardo in più è fisso per chiamata: uguale su tutti i turni entro ±20 ms, ma diverso da una chiamata all'altra (da 530 a 1000 ms);
  - nasce all'avvio: nei primi 2–6 s il bot riceve l'audio a raffiche ogni secondo, con 0,6–0,86 s di audio per secondo. Poi i frame arrivano regolari, ma il ritardo accumulato resta;
  - l'agente non è sovraccarico: ritardo dell'event loop sotto 30 ms in agente e bot, CPU sotto il 40%;
  - 3 chiamate su 5 non hanno sentito il benvenuto;
  - sulle due chiamate il cui primo frame è arrivato regolare, il ritardo in più coincide col ritardo in ricezione del bot (686 contro 698 ms, 530 contro 516 ms) [M].
- **Verifica della causa:** run `6874f95b`, 5 chiamate, bot sul server, con due misure in più:
  - `agent_tx_stream`, nuovo evento dell'agente: l'audio in coda dentro il processo, cioè nella PassThrough dell'SDK, nella richiesta HTTP e nel socket, ogni 100 ms per 15 s, poi ogni secondo;
  - `ss` sull'host ogni 100 ms per 40 s, poi ogni secondo: le code TCP del kernel verso 3CX.

  Il ritardo si ripresenta uguale: ritorno 927 / 1175 ms, fisso per chiamata da 564 a 1172 ms [M]. Ma:
  - **dentro l'agente l'audio non si accumula:** 0–60 ms in coda per tutta la chiamata. La POST parte 4–33 ms dopo la creazione del writer, in 4 casi su 5 su un socket già connesso (keep-alive); nel quinto la connessione TLS è pronta in 53 ms [M];
  - **nel kernel dell'agente** c'è di solito un solo record TLS in volo (349 byte, 20 ms di audio), al massimo 1,9 kB, circa 100 ms per un attimo. 3CX conferma in circa un RTT, 22 ms [M]. L'audio dell'agente arriva quindi a 3CX in tempo;
  - **nel kernel del bot** la coda in ricezione è vuota: il bot legge subito quello che 3CX manda [M];
  - **il ritardo in più coincide con quello in ricezione del bot**, accumulato nelle raffiche dei primi secondi: 984/918, 749/708, 721/680, 380/371 ms in 4 chiamate su 5. La quinta non è confrontabile, perché il primo frame era già in ritardo [M]. Nel run precedente: 686/698 e 530/516 ms.
  - **Ipotesi scartata:** che 3CX accodi l'audio inviato prima che la tratta verso il bot sia pronta. Lo scarto fra la creazione del writer e il primo frame del bot non segue il ritardo [M].

  **Conclusione** [D, forte]: il ritardo si accumula dentro 3CX, sulla tratta da 3CX allo stream di ricezione del bot. Con più chiamate che partono insieme, 3CX nei primi secondi manda meno di 1 s di audio al secondo, a raffiche ogni secondo. Poi riprende il tempo reale senza recuperare e senza scartare. Non dipende dal nostro codice né dall'SDK.

  Domanda aperta: un chiamante vero riceve l'audio da 3CX in RTP, non da questo stream. Il bot è anche il chiamante, mentre l'agente risponde, e lo stream di ricezione dell'agente non ha il problema (andata 65 ms). Non sappiamo se un telefono vero subisce lo stesso ritardo. Si verifica con la prova al telefono (§ 3) fatta **mentre girano 4 chiamate del bot**.
- **Bot sul PC:** la divisione fra andata e ritorno dipende dalla differenza NTP fra PC e server, che non è misurata. La loro somma invece non ne dipende [D]:
  - 1 chiamata: circa 1020 ms contro 254 dal server [M];
  - una sola chiamata dal PC ha 138 buchi e 229 raffiche in ricezione: la rete fra il PC e 3CX aggiunge ritardo e irregolarità sue [M].

  Con 5 chiamate dal PC si vede lo stesso ritardo fisso per chiamata, più grande: 1,2–1,6 s. Una chiamata su cinque non lo ha (238 ms).
- **Conseguenza** [D]: per misurare il percorso PBX vale il bot sul server, nella stessa rete dell'agente. Il bot sul PC misura in più la rete dell'ufficio.

## 3. Latenza percepita da un telefono vero

### 3.1 Metodo

- **Registrazione acustica:** chiamata da un cellulare in vivavoce al numero dell'agente; un secondo dispositivo registra la stanza.
- **Registrazione della chiamata fatta da 3CX: solo se chi chiama è un utente 3CX.**
  - Nella documentazione ufficiale la registrazione automatica è un'impostazione dell'utente: Users → utente → Options → Call Recordings → Record Calls [M, rights-recordings, 10 novembre 2026].
  - L'applicazione Call Control è un route point (Integrations → API), e né la guida né la specifica degli endpoint prevedono una registrazione [M, call-control-api; call-control-api-endpoints].
  - Una chiamata da un cellulare al route point quindi non viene registrata [D]. Una chiamata da un interno 3CX con la registrazione attiva sì: è il caso delle prove del 4 dicembre, dall'interno 512.
  - Il file è stereo, con il chiamante a sinistra e l'agente a destra [M]. `yarn analyze-recording --channels caller,agent` legge i ruoli dai canali invece di supporre l'alternanza. Nel canale del chiamante entra un'eco debole dell'agente, fra −44 e −59 dBFS, contro −33…−41 dBFS della voce: per questo si usano `--caller-threshold=-45 --min-speech 300`.
  - La registrazione è fatta in 3CX: esclude la tratta fra il telefono del chiamante e il PBX.
- **Analisi:** `yarn analyze-recording` trova i segmenti di parlato con il VAD a energia esistente (soglia automatica = rumore di fondo + 15 dB). Le pause sotto 700 ms restano dentro un turno. Assumendo che i turni si alternino a partire dal benvenuto dell'agente, misura le pause chiamante → agente. Segnala i casi dubbi:
  - turni corti;
  - un turno con il volume dell'altra parte;
  - pause vicine alla soglia di fusione;
  - attese oltre 6 s;
  - un numero di domande diverso da quello atteso.
- **Due misure:**
  - la registrazione acustica è la latenza vera, rete mobile compresa;
  - il lato agente della stessa chiamata (`turn_latency`) è la parte che controlliamo.

  La differenza fra le due è il percorso PBX più la rete telefonica [D]. Il percorso PBX da solo è misurato dal bot in § 2.
- **Confronto:** stessa scaletta di 10 domande con `engine: cascade` (server `eu`) e con `engine: managed`. Il motore managed deve usare il server `global`, perché su `eu` le sessioni vocali danno 404 [M, fase 0].

### 3.2 Risultati

| Motore | Acustica p50 / p95 | Registrazione 3CX p50 / p95 | Lato agente stesso periodo p50 / p95 | Lato bot stesso periodo p50 / p95 |
| --- | --- | --- | --- | --- |
| Cascata (`eu`) | — | — | — | — |
| Managed (`global`) | — | — | — | — |

## 4. Disponibilità della cascata

### 4.1 Metodo

`yarn probe --engine cascade`, ogni 5 minuti per 24 ore, sul server Linux, in un processo separato dall'agente. Ogni giro usa i controlli di `yarn preflight` con i modelli, la voce, la rilevazione dei turni e il prompt di sistema dell'agente:

1. **Trascrizione realtime:** un prompt WAV di 2,7 s, `orari.wav`. Si misura il tempo dalla fine del parlato a `turn.end` e la lunghezza del testo (mai il testo).
2. **Chat in streaming:** tempo alla prima parola, con un massimo di 60 token e un limite di 20 s.
3. **Sintesi realtime:** voce Lorenzo, una frase di 32 caratteri. Si misura il tempo al primo audio.

Per ogni passo si registrano un evento `cascade_probe`, l'esito, il tempo e il codice d'errore: `http_503`, `http_429`, `server_closed`, `timeout`, `network`, `no_text`, `no_turn_end`.

`yarn report` ha la sezione 4b con:
- la percentuale di successo per servizio;
- p50 e p95 dei tempi;
- l'elenco degli errori con l'orario.

### 4.2 Risultati

| Servizio | Riuscite | Tempo p50 / p95 | Errori |
| --- | --- | --- | --- |
| Trascrizione (fine parlato → `turn.end`) | — | — | — |
| Chat (prima parola) | — | — | — |
| Sintesi (primo audio) | — | — | — |

### 4.3 Costo stimato [D]

Prezzi forniti dall'utente:
- trascrizione $0,008 al minuto;
- sintesi $13 per milione di caratteri;
- Mistral Small 4 $0,15 / $0,60 per milione di token in ingresso / uscita.

| Voce | Per giro | 288 giri (24 h) |
| --- | --- | --- |
| Trascrizione: 2,7 s di prompt + ~1,5 s di silenzio fino a `turn.end`, arrotondati a ~5 s | ~$0,00067 | ~$0,19 |
| Chat: ~200 token in ingresso (prompt di sistema dell'agente), ≤ 60 in uscita | ~$0,00007 | ~$0,02 |
| Sintesi: 32 caratteri | ~$0,00042 | ~$0,12 |
| **Totale** | | **~$0,33** |

Per i run di carico e le prove al telefono servono i consumi per minuto del report 0b (§ 4):
- trascrizione ~$0,0075;
- chat ~$0,0005;
- sintesi ~$0,0085.

In tutto **~$0,017 al minuto di chiamata** [D]. Costi dei run:
- run di carico 1 + 5 chiamate × 180 s, ripetuti due volte (bot sul server, poi sul PC): circa 37 minuti di chiamata, **~$0,65**;
- prova al telefono con la cascata: ~5 minuti, **~$0,09**;
- prova con il motore managed: il prezzo delle sessioni vocali gestite non è fra quelli forniti, quindi non è stimato.

## 5. Cosa cambia per l'obiettivo di latenza

_Da scrivere dopo le misure._

Impostazione proposta [D]:
- l'obiettivo si fissa sulla latenza acustica, cioè quello che sente il cliente;
- si scompone in:
  - lato agente, quello che controlliamo;
  - percorso PBX, misurato in § 2;
  - rete telefonica, misurata in § 3.

La proposta numerica arriverà con le misure.

## 6. Modifiche al codice

| Commit | Contenuto |
| --- | --- |
| `df7a411` | Bot: chiusura con lo stream chiuso, limiti a prompt e drop, tempo massimo del run; eventi `bot_rx_timing` e `bot_turn` |
| `96ed698` | `yarn analyze-path`: separazione di andata, agente e ritorno; `process_sample.wallMinusClockMs` |
| `45dd39d` | `yarn analyze-recording`: pause fra i turni in una registrazione |
| `92f11a8` | `yarn probe --engine cascade` e sezione 4b di `yarn report` |
| `48ac9c0` | `yarn analyze-path --csv` crea la cartella di uscita |
| `ef84341` | Agente: evento diagnostico `agent_tx_stream`, cioè l'audio in coda nella POST del writer di 3CX, osservata con `diagnostics_channel` senza toccare l'SDK né il percorso audio |

Non toccati:
- il motore managed;
- `AgentCallMeter`, il VAD e le soglie;
- `turn_latency` e gli altri eventi esistenti. Ai campi esistenti si aggiungono solo campi nuovi opzionali.

## Appendice A. Scaletta per la prova al telefono

Il prompt dell'agente non contiene orari né indirizzo: l'agente risponderà con informazioni generiche o inventate. Per la misura della latenza il contenuto non conta, ma le risposte non vanno lette come informazioni vere.

1. Buongiorno, a che ora aprite domani mattina?
2. Fate orario continuato o chiudete a pranzo?
3. Il sabato siete aperti?
4. Qual è il vostro indirizzo?
5. C'è un parcheggio lì vicino?
6. Che servizi offrite alle aziende?
7. Vi occupate anche di centralini telefonici?
8. In quanto tempo riuscite a fare un intervento?
9. Potete farmi richiamare da un tecnico domani mattina?
10. Il mio numero è zero tre sette due, uno due tre, quattro cinque sei. (numero finto)

Per chiudere, senza contarla fra le domande: «Perfetto, grazie. Arrivederci.» L'agente saluta e chiude da solo (`termina_chiamata`).
