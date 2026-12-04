# Fase 0b, addendum: bot di carico, latenza percepita, disponibilità della cascata

Addendum a `docs/poc-0b-report.md`, 4 dicembre 2026.
Branch `claude/phase-0b-cascade` (non pushato), cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

> **Stato: bozza.** Codice e procedure sono pronti e provati con test unitari. I run fatturati e la prova al telefono non sono ancora fatti: le tabelle dei risultati sono vuote (`—`).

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
| — | server | 1 | — | — | — | — | — |
| — | server | 5 | — | — | — | — | — |
| — | PC | 1 | — | — | — | — | — |
| — | PC | 5 | — | — | — | — | — |

Lettura: _da scrivere dopo i run_.

## 3. Latenza percepita da un telefono vero

### 3.1 Metodo

- **Registrazione acustica:** chiamata da un cellulare in vivavoce al numero dell'agente; un secondo dispositivo registra la stanza.
- **Registrazione della chiamata fatta da 3CX**, se attiva.
- **Analisi:** `yarn analyze-recording` trova i segmenti di parlato con il VAD a energia esistente (soglia automatica = rumore di fondo + 15 dB). Le pause sotto 700 ms restano dentro un turno. Assumendo che i turni si alternino a partire dal benvenuto dell'agente, misura le pause chiamante → agente. Segnala i casi dubbi:
  - turni corti;
  - un turno con il volume dell'altra parte;
  - pause vicine alla soglia di fusione;
  - attese oltre 6 s;
  - un numero di domande diverso da quello atteso.
- **Due misure:**
  - la registrazione acustica è la latenza vera, rete mobile compresa;
  - la registrazione di 3CX esclude la rete mobile e la tratta fino al PBX.

  La differenza fra le due è la parte della rete telefonica [D].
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
