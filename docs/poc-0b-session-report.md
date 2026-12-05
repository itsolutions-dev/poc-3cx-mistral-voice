# Report di sessione: chiusura del prototipo fase 0b (4–5 dicembre 2026)

Per l'agente orchestratore. Repository `itsolutions-dev/poc-3cx-mistral-voice`, branch `claude/phase-0b-cascade` (pushato), cartella `examples/mistral-voice`.

Documenti di riferimento:
- `docs/poc-0b-addendum.md`: prima tornata, fino al 4 dicembre pomeriggio. È riassunta nelle sezioni 1–6 di questo report;
- `docs/poc-0b-addendum-2.md`: ultima tornata, 4 sera – 5 dicembre. È riassunta nella sezione 0.

Legenda: **[M]** misurato, **[D]** dedotto.

## 0. Ultima tornata (4 sera – 5 dicembre): affidabilità, dove va il tempo, sintesi speculativa

### 0.1 Stato

| Punto del brief | Stato |
| --- | --- |
| 1. Sonda di 24 ore, report, addendum § 4.2 | **Fatto**: 283/288 giri completi, 5 errori, tutti di Mistral |
| 2. Ripartizione del lato agente per turno, turno da 7,7 s, leva per 0,4 s | **Fatto** (`yarn analyze-turns`) |
| 3. `cascade.speculativeTts`, eventi, test, run del bot 1 e 5 × 180 s | **Fatto**; spenta di default |
| 4. Telefonate dal 512: 2 con l'opzione spenta, 2 accesa, 2 sotto carico | **Fatto**; più 2 a riposo con il nuovo `phoneStyle` |
| Fuori brief, chiesto dall'utente: niente offerte di aiuto a ogni risposta | **Fatto** (`5f9d036`); l'utente conferma che sono sparite |
| Fuori brief, chiesto dall'utente: `usage` grezzo della sintesi | **Fatto** (`605efa7`, evento `tts_usage`) |

### 0.2 Esiti principali

- **Lato agente nelle telefonate, 2,1 s di mediana**, ripartiti così [M]:
  - 0,69 s dalla fine del parlato all'ultimo `eager_end`;
  - 0,47 s fino a `turn.end`;
  - 0,29 s fino alla prima parola del modello;
  - 0,64 s fino al primo audio della sintesi.
- **Le telefonate costano circa 0,37 s più del bot** [M]. La causa è `turn.resume`: Voxtral annuncia la fine del turno, la ritira e la riannuncia in 25 turni su 29.
- **Turno da 7,7 s:** una sola richiesta al modello Mistral con 6,1 s alla prima parola [D, forte]. Succede in 2 turni su 993.
- **Sintesi speculativa:** non accorcia la mediana, perché la prima parola del modello arriva quasi sempre dopo la conferma del turno. Una riapertura della connessione dopo uno scarto ha allungato un turno di 1,8 s [M]. **Non di default.** Diventa utile solo con un modello più rapido (simulazione: p50 1,86 s con 250 ms in meno di modello) [D].
- **Telefonate, pausa registrata da 3CX** [M]:
  - 8 telefonate, mediana 2,0–2,54 s;
  - le 4 del 5 dicembre, con il codice attuale: p95 2,54–3,2 s, **dentro l'obiettivo di 2,5 / 3,5 s**, a riposo e con 7 chiamate attive. Campione piccolo [D].
- **Percorso PBX** (pausa registrata meno lato agente): 0,31–0,63 s di mediana, e con 7 chiamate attive non cresce [M]. **Non c'è niente da segnalare a 3CX** [D].
- **`usage` della sintesi** [M]:
  - `prompt_tokens` sono i token del testo, 2,47 caratteri per token;
  - `completion_tokens` sono i campioni audio a 24 kHz;
  - non riporta né caratteri né secondi: i caratteri si contano lato nostro (`ttsChars`).
- **Effetto collaterale del nuovo `phoneStyle`** [M]: in un run l'agente ha chiuso 2 chiamate del bot su 6 dopo la 17ª–18ª domanda ripetuta. Al telefono non è successo.
- **Sonda di 24 ore** [M]: 283 giri completi su 288 (98,3%). Mediane: trascrizione 1042 ms, chat 415 ms, sintesi 527 ms. I 5 errori sono tutti di Mistral: 3 × 503, un timeout della sintesi, una connessione rifiutata dalla trascrizione. Nessun errore nostro.

### 0.3 Modifiche al codice (tutte in `examples/mistral-voice`)

| Commit | Contenuto |
| --- | --- |
| `2a1312c` | `yarn analyze-turns` (`src/report/turn-split.ts`, `turns-cli.ts`): ripartizione del lato agente per turno, per `callId` o per run del bot; test |
| `be9a54d` | `cascade.speculativeTts` (spenta di default): sintesi su `eager_end` con audio trattenuto fino alla conferma. Nuovi campi negli eventi `cascade_turn` e `call_usage`: `firstSentenceChars`, caratteri scartati, connessioni riaperte. 7 test, README |
| `5f9d036` | `phoneStyle` di default: non offrire altro aiuto dopo ogni risposta, al massimo una volta a un ringraziamento o a un saluto |
| `605efa7` | Evento `tts_usage`: `usage` di ogni `speech.audio.done`, letto dal WebSocket (l'SDK lo riempie con valori di default), con i caratteri inviati e la durata dell'audio |
| `66b26b6`, `38bbab6`, `3c6c9de`, `b2e0f7c`, … | `docs/poc-0b-addendum-2.md` e questo report |

- Non toccati: il motore managed, `AgentCallMeter`, il VAD, le soglie, `turn_latency`.
- `yarn build && yarn lint && yarn test`: 154 test passati, sul PC (PowerShell) e sul server.
- Il server è a `605efa7`.

### 0.4 Stato dell'ambiente al 5 dicembre

- **Server** `root@172.22.10.205`, container `poc-mistral`, repository in `/root/poc` (`/work` nel container). I risultati sono in `examples/mistral-voice/results`:
  - **agente a cascata acceso**, uno solo, con `config.yaml` (`speculativeTts` spento), avviato il 5 dicembre alle 08:51 UTC; log `agent-phone-load.log`;
  - **sonda di 24 h finita** il 5 dicembre alle 11:55 UTC; il file è copiato anche sul PC.
- **PC:** `results/` contiene i JSONL copiati dal server. `recordings/` contiene le registrazioni 3CX, ignorate da git; quelle del 4 dicembre sono in `recordings/OLD`.

### 0.5 Cosa resta da decidere (utente)

- Se fermare l'agente sul server.
- Se accorciare il lato agente:
  - modello più rapido, oppure richiesta di riserva dopo 1,5 s;
  - connessione della sintesi di riserva, per rendere utile `speculativeTts`;
  - riaprire la sintesi quando Mistral la chiude, invece di chiudere la chiamata.
- Se la scaletta del bot va resa meno ripetitiva, perché con il nuovo `phoneStyle` l'agente può chiudere la chiamata.

---

Le sezioni 1–6 qui sotto sono il report del 4 dicembre pomeriggio, lasciato com'era. Dove non coincide con la sezione 0, vale la sezione 0: per esempio sul push, sullo stato del server e sulla sonda.

## 1. Stato in breve

| Punto del brief | Stato |
| --- | --- |
| 1a. Bot: chiusura con lo stream chiuso, tempo massimo del run, test | **Fatto** |
| 1b.1. Ritardo in ricezione del bot (`bot_rx_timing`) | **Fatto** |
| 1b.2. Andata, agente e ritorno con il bot sul server (`yarn analyze-path`) | **Fatto** |
| 1b.3. Run 1 e 5 chiamate × 180 s, bot sul server e sul PC | **Fatto**, più un run diagnostico |
| 2. Latenza percepita da un telefono vero, cascata e managed | **Fatto**, con le registrazioni 3CX. Registrazione acustica non fatta |
| 3. Sonda di disponibilità della cascata, 24 h | **In corso**, fino al 5 dicembre verso le 11:55 UTC |
| Addendum con obiettivo di latenza riferito al cliente | **Scritto**; manca il § 4 (sonda) |

Decisioni del brief rispettate: motore a cascata, server `eu`, configurazione da `config.yaml`, ritardo STT 160 ms, attesa a fine turno 50 ms. Il motore managed non è stato toccato, né la logica di misura dell'agente (`AgentCallMeter`, VAD, soglie). Le misure nuove sono solo aggiunte.

Unica modifica di comportamento, chiesta esplicitamente dall'utente: lo stile della cascata (`phoneStyle`), § 2.6.

## 2. Esiti

### 2.1 Bot di carico

- **Causa del run appeso del 3 dicembre** [M, sul codice dell'SDK `@3cx/call-control-sdk` 0.1.x]: a chiamata chiusa l'`AudioWriter` riprova a riaprire la POST senza fine, e `onceDrained` non arriva più. Il bot lo aspettava senza limite.
- **Cosa cambia:**
  - con lo stream di ricezione chiuso il bot ferma lo scenario, chiude la chiamata e registra `stream_closed`;
  - limiti di tempo su prompt e `drop`;
  - tempo massimo del run, pari alla durata prevista più 120 s.
- **Esito:** tutti i run successivi sono finiti con `outcome: completed` e `callsLeft: 0` [M].

### 2.2 Dove si perde il tempo fra agente e bot (ms, p50 / p95) [M]

| Run | Bot su | Chiamate | Andata | Lato agente | Ritorno | Lato bot |
| --- | --- | --- | --- | --- | --- | --- |
| `f91e9f55` | server | 1 | 70 / 73 | 1645 / 1918 | 184 / 206 | 1815 / 2076 |
| `27faccd1` | server | 5 | 82 / 91 | 1607 / 1985 | **870** / 1205 | 2454 / 2985 |
| `4aea3868` | PC | 1 | 375 / 518 | 1526 / 2088 | 646 / 884 | 2403 / 3151 |
| `a874d8f9` | PC | 5 | 231 / 415 | 1651 / 2150 | **1217** / 1610 | 2955 / 3586 |
| `6874f95b` | server | 5 (diagnostico) | 65 / 100 | 1527 / 1870 | **927** / 1175 | 2480 / 2896 |

Nel run `f91e9f55` l'orologio è lo stesso per i due processi: correzione 0 ms, nessun valore negativo [M].
- **Il lato agente non cambia con il carico:** 1,5–1,65 s [M].
- **Il bot sul PC aggiunge la rete dell'ufficio:** andata più ritorno circa 1020 ms, contro 254 dal server; 138 buchi in ricezione in una sola chiamata [M]. Per misurare il percorso PBX vale il bot sul server [D].

### 2.3 Ritardo con 5 chiamate: nasce dentro 3CX

- **Com'è il ritardo** [M]: fisso per chiamata (±20 ms su tutti i turni), da 0,5 a 1,2 s in più. Nasce nei primi 2–6 s: lo stream verso il bot arriva a raffiche ogni secondo, con 0,6–0,86 s di audio al secondo, e poi non recupera più.
- **Cosa lo esclude dal nostro lato** (run diagnostico `6874f95b`, con l'evento nuovo `agent_tx_stream` e `ss` sull'host) [M]:
  - nessuna coda nell'agente: 0–60 ms di audio fermo nel processo;
  - nessuna coda nel kernel dell'agente: un record TLS in volo, 3CX conferma in circa 22 ms;
  - nessuna coda in ricezione nel bot;
  - event loop sotto i 30 ms e CPU sotto il 40% in agente e bot.
- **Cosa lo spiega** [M]: il ritardo in più coincide con quello accumulato dal bot in ricezione (984/918, 749/708, 721/680, 380/371 ms).
- **Conclusione** [D, forte]: il ritardo si accumula dentro 3CX, sulla tratta verso lo stream di ricezione dell'API, quando più chiamate partono insieme. È scartata l'ipotesi che 3CX accodi l'audio inviato prima che la chiamata sia pronta [M].
- **Al telefono non è dimostrato** [D]: delle due telefonate fatte sotto carico, una è come quella a riposo, l'altra ha circa 300 ms in più (§ 2.4).

### 2.4 Latenza percepita (registrazioni 3CX, telefonate dall'interno 512)

| Telefonata | Motore | Carico | Registrazione 3CX p50 / p95 | Lato agente p50 / p95 | Registrazione − agente p50 |
| --- | --- | --- | --- | --- | --- |
| B | cascata | nessuno | 2,88 / 4,68 s | 2,18 / 2,62 s | 0,66 s |
| C | managed (`global`) | nessuno | 2,70 / 3,12 s | 2,20 / 2,56 s | 0,52 s |
| D | cascata, nuovo `phoneStyle` | nessuno | 2,16 / 3,08 s | 1,83 / 2,75 s | 0,33 s |
| 1143 | cascata | 4 chiamate del bot all'avvio | 2,62 / 2,76 s | 2,06 / 2,11 s | 0,56 s |
| 1149 | cascata | 4 chiamate del bot per tutta la telefonata | 3,06 / 5,48 s | 2,17 / 2,65 s | 0,97 s |

- **Base dei numeri** [M]: 6–10 risposte abbinate per telefonata.
- **La differenza registrazione − agente** comprende il percorso PBX in andata e ritorno più lo scarto fra i due VAD sulla fine della domanda. Senza un orologio comune le due direzioni non si separano.
- **I due motori sono equivalenti nella mediana** [D]; il managed ha la coda più corta. Non giustifica di cambiare la decisione sulla cascata.
- **D contro B:** non è un effetto della modifica [D]. È una sola telefonata per parte, e il primo audio arriva prima che conti la lunghezza della risposta.
- **Registrazione acustica non fatta:** la tratta fra il telefono del chiamante e il PBX non è misurata.

### 2.5 Registrazione delle chiamate in 3CX

- **Cosa dice la documentazione ufficiale** [M]: la registrazione automatica è un'impostazione dell'utente (Users → Options → Call Recordings). Il route point della Call Control API non ha un'opzione di registrazione, e l'API non ha un'azione per avviarla.
- **Cosa vale in pratica:** una chiamata da un cellulare al route point non viene registrata [D]. Una chiamata da un interno con la registrazione attiva sì [M].
- **Formato del file** [M]: stereo, chiamante a sinistra e agente a destra. Nel canale del chiamante entra un'eco debole dell'agente, fra −44 e −59 dBFS, contro −33…−41 dBFS della voce.

### 2.6 Stile della cascata

Nelle telefonate la cascata chiudeva ogni risposta offrendo altro aiuto, il managed no. Nuovo default di `cascade.llm.phoneStyle` (`config.ts`): «Non chiudere le risposte chiedendo se puoi aiutare in altro: chiedilo solo se il cliente sembra aver finito.» Esito:
- risposte più corte del 13% [M];
- all'ascolto l'agente è più discreto, come il managed [M, giudizio dell'utente].

Le misure fatte dopo questo cambio non sono identiche a quelle precedenti.

### 2.7 Sonda di disponibilità della cascata (parziale, dalle 11:55 alle 16:35 UTC) [M]

| Servizio | Riuscite | p50 / p95 |
| --- | --- | --- |
| Trascrizione (fine parlato → `turn.end`) | 57/57 | 1055 / 1260 ms |
| Chat (prima parola) | 57/57 | 492 / 981 ms |
| Sintesi (primo audio) | 57/57 | 447 / 810 ms |

Nessun errore finora. Costo stimato per le 24 h: circa $0,33 [D].

### 2.8 Obiettivo di latenza proposto (addendum § 5) [D]

- **Dove si misura:** sulla registrazione stereo di 3CX, con `yarn analyze-recording --channels caller,agent --caller-threshold=-45 --min-speech 300`.
- **Valori:** **p50 ≤ 2,5 s e p95 ≤ 3,5 s**, a riposo e con le chiamate contemporanee previste. Nessuna chiamata con un ritardo fisso in più oltre 0,3 s.
- **Leve:**
  - lato agente −0,4 s di mediana, sul rilevamento della fine della domanda: richiede una decisione, perché oggi i parametri sono bloccati dal brief;
  - eliminare i turni rari da 7–8 s;
  - segnalare a 3CX il ritardo sotto carico, se le telefonate lo confermano.

## 3. Modifiche al codice (commit, non pushati)

| Commit | Contenuto |
| --- | --- |
| `df7a411` | Bot: chiusura con lo stream chiuso, limiti a prompt e drop, tempo massimo del run; eventi `bot_rx_timing` e `bot_turn` |
| `96ed698` | `yarn analyze-path`: andata, agente e ritorno; `process_sample.wallMinusClockMs` |
| `45dd39d` | `yarn analyze-recording`: pause fra i turni in una registrazione |
| `92f11a8` | `yarn probe --engine cascade` e sezione 4b di `yarn report` |
| `48ac9c0` | `analyze-path --csv` crea la cartella di uscita |
| `ef84341` | Agente: evento diagnostico `agent_tx_stream`, via `diagnostics_channel`, senza toccare SDK e percorso audio |
| `e9fa446` | `analyze-recording --channels` e `--caller-threshold`; `recordings/` e `config-*.yaml` esclusi da git |
| `2f1a656` | Nuovo default di `cascade.llm.phoneStyle`, con test e README |
| `0511cc1`, `41a301f`, `a072b85`, `b325e6e`, `95b4111`, `530a819`, `3fdfd77`, `bd7b2d6`, `9bcd108` | Addendum |

- **Verifica:** `yarn build && yarn lint && yarn test` passano, 144 test, sul PC (PowerShell) e sul server.
- **Allineamento:** il server è a `3fdfd77` per il codice; i commit successivi sono solo documentazione.

## 4. Stato dell'ambiente

- **Server Linux**, container `poc-mistral`, repository in `/root/poc` (`/work` nel container):
  - **agente a cascata acceso**, uno solo, con `config.yaml` (`eu`, nuovo stile), avviato alle 16:15 UTC; log `agent-cascade2.log`;
  - **sonda di 24 h in corso**: `results/probe-2026-12-04T11-55-35-748Z-4229.jsonl`, log `probe.log`;
  - `config-managed.yaml` (`engine: managed`, `server: global`): si usa con `POC_CONFIG=config-managed.yaml`;
  - `/root/poc/ss-sample.sh`: campiona le code TCP verso 3CX durante un loadtest. Va avviato con `systemd-run`, perché un processo lanciato con `nohup` muore con la sessione SSH.
- **PC Windows**, cartella `examples/mistral-voice`:
  - `results/` contiene tutti i JSONL dei run e delle telefonate;
  - `recordings/` contiene le registrazioni 3CX (ignorate da git: i nomi dei file contengono dati personali).

## 5. Cosa resta da fare

1. ~~Dopo le 11:55 UTC del 5 dicembre: sonda, § 4 dell'addendum, stato di bozza.~~ Fatto: vedi la sezione 0.
2. **Fermare l'agente a cascata sul server** quando l'utente non lo usa più. L'utente non ha ancora detto se gli serve.
3. **Decisioni dell'utente:**
   - push del branch;
   - se ridurre il lato agente: oggi i parametri dei turni sono bloccati dal brief;
   - se segnalare a 3CX il ritardo sotto carico;
   - se fare altre telefonate sotto carico per chiudere quella domanda.
4. **Non fatto:** registrazione acustica col cellulare in vivavoce; costo del motore managed, perché la tariffa delle sessioni non è nota.

## 6. Regole e insidie da conoscere

- **Regole del brief, sempre valide:**
  - segreti solo come variabili d'ambiente, inseriti dall'utente da una shell dell'host con `docker exec -d -e NOME`;
  - trascrizioni mai in chiaro;
  - un solo agente per il Client ID `aiagent`: verificare prima di avviarne un altro. Il 4 dicembre ne sono partiti due per errore, ed è stato fermato quello in più;
  - conferma dell'utente prima di ogni run fatturato e prima di modifiche fuori da `examples/mistral-voice` e `docs/`;
  - push solo su richiesta.
- **Insidie:**
  - `tmux` nel container muore: usare `docker exec -d`;
  - Vitest va lanciato da PowerShell, non da Git Bash;
  - in PowerShell gli elenchi con la virgola vanno tra apici (`--run 'a,b'`);
  - il segreto di `aibot` incollato sul server il 4 dicembre era sbagliato (32 caratteri, `invalid_client`). Dal PC il bot funziona;
  - non c'è ffmpeg né sox: le registrazioni devono essere in WAV.
