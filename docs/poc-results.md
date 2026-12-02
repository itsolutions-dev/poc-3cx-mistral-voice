# Risultati del prototipo 3CX ↔ Mistral Voice

> File generato da `yarn report` (examples/mistral-voice) il 2026-12-02T16:23:58.943Z.
> Non modificare a mano le tabelle: rigenerarle dai file JSONL. Le conclusioni vanno nella sezione finale.

Fonti: 5 file JSONL, 1804 eventi (process_sample: 1537; turn_latency: 173; interruption: 45; call_started: 14; call_ended: 14; session_ready: 7; run_marker: 6; host_info: 5; bench_result: 3).

## Host di misura

| Processo | CPU | Core logici | RAM | Sistema | Node |
|---|---|---|---|---|---|
| agent | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| bench | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| bot | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |

## Metodo

- **Topologia.** Due Programmable Extension sullo stesso PBX: l'agente (`yarn start`) e un chiamante sintetico (`yarn loadtest`) che chiama l'agente con `makeCall`, riproduce prompt WAV registrati e ascolta le risposte. I due processi girano separati, così la CPU del bot non entra nelle misure dell'agente.
- **Ritardo dell'event loop.** Misurato con `monitorEventLoopDelay` a risoluzione 10 ms: i valori includono i 10 ms del campionamento, quindi circa 10 ms significa event loop libero.
- **Orologi.** Ogni processo usa `performance.timeOrigin + performance.now()` (monotono). Le misure lato bot e lato agente non si confrontano tra loro evento per evento: ognuna è calcolata su un solo orologio.
- **Latenza end-to-end (bot).** T0 = istante in cui l'ultimo frame del prompt è consegnato al PBX (`onceDrained` dell'AudioWriter); T1 = inizio del primo segmento vocale dell'agente ricevuto (VAD a energia, retrodatato al primo frame sonoro). Include il percorso media del PBX in entrambe le direzioni; esclude la rete PSTN e il telefono.
- **Latenza ponte + Mistral (agente).** T0 = fine dell'ultimo frame sonoro del chiamante (VAD); T1 = primo frame non silenzioso consegnato all'AudioWriter di 3CX. Include il rilevamento di fine turno di Mistral, LLM, TTS e WebRTC.
- **Interruzioni.** Il bot chiede una risposta lunga, attende un ritardo casuale (1,5–3 s) dopo l'inizio della risposta e, se l'agente sta ancora parlando, riproduce un prompt di interruzione. "Tempo fino al silenzio" = dall'inizio dell'interruzione alla fine dell'ultimo frame sonoro dell'agente prima di una pausa di almeno 400 ms. Lato agente si registra anche l'istante del passaggio `speaking → listening` riportato da Mistral, su cui il ponte svuota il buffer d'uscita.
- **Disponibilità.** `yarn probe` crea periodicamente una sessione sul server configurato, la apre e attende il primo audio del messaggio di benvenuto, poi la chiude. Si registra anche l'host media assegnato (verifica di residenza dei dati).
- **Benchmark offline.** `yarn bench` misura solo il costo del nostro codice audio (ricampionamento, framing, VAD, scarto dei silenzi) con timer reali a 20 ms, senza rete né WebRTC. Non sostituisce la misura 1.

## 1. Chiamate contemporanee (5, 10, 20)

| Run | Chiamate | Inizio (UTC) | Bot avviate / fallite | CPU agente media / p95 / max (% di un core) | RSS max | Ritardo event loop p99 max | Max buco tra frame in uscita (p95 sulle chiamate) | Overflow buffer |
|---|---|---|---|---|---|---|---|---|
| 81b8f9d8 | 1 | 2026-12-02 16:09:42 | 1 / 0 | 33.4 / 97.8 / 123.3 | 235 MB | 22.6 ms | — | 0 |
| 761cf79d | 5 | 2026-12-02 16:11:19 | 5 / 0 | 144.3 / 261.3 / 427.9 | 303 MB | 208.3 ms | 240.1 ms | 0 |

Errori per esecuzione:

- **81b8f9d8** (1 chiamate) — errori agente: nessuno. Errori bot: nessuno. Frame del chiamante scartati prima che Mistral li leggesse: 0.
- **761cf79d** (5 chiamate) — errori agente: nessuno. Errori bot: nessuno. Frame del chiamante scartati prima che Mistral li leggesse: 35.

## 2. Latenza fine frase del cliente → primo audio dell'agente

| Punto di misura | Risultato |
|---|---|
| End-to-end, lato bot (fine prompt consegnato al PBX → primo audio dell'agente ricevuto dal PBX) | n=65, p50 3414 ms, p95 4259 ms, max 4775 ms |
| Ponte + Mistral, lato agente (fine parlato del chiamante secondo il VAD → primo frame non silenzioso consegnato a 3CX) | n=108, p50 2483 ms, p95 3485 ms, max 3985 ms |

Per esecuzione:

| Run | Chiamate | End-to-end (bot) | Ponte + Mistral (agente) |
|---|---|---|---|
| 81b8f9d8 | 1 | n=4, p50 2666 ms, p95 3697 ms, max 3697 ms | n=4, p50 2262 ms, p95 3358 ms, max 3358 ms |
| 761cf79d | 5 | n=61, p50 3438 ms, p95 4259 ms, max 4775 ms | n=61, p50 2673 ms, p95 3529 ms, max 3985 ms |

## 3. Interruzioni (obiettivo: 20 prove)

| Punto di misura | Prove | Agente zittito entro la finestra | Tempo fino al silenzio dell'agente | Barge-in → cambio di stato Mistral |
|---|---|---|---|---|
| Lato bot (quello che sente il chiamante) | 20 | 17 | n=17, p50 1982 ms, p95 2520 ms, max 2520 ms | — |
| Lato agente (in uscita dal ponte) | 25 | 25 | n=25, p50 1435 ms, p95 1899 ms, max 2004 ms | n=16, p50 1302 ms, p95 1835 ms, max 1835 ms |

## 4. Disponibilità delle sessioni vocali sul server configurato

| Voce | Valore |
|---|---|
| Periodo delle sonde | — → — |
| Sonde riuscite | — |
| Fallimenti per fase | nessuno |
| Fallimenti per codice | nessuno |
| Creazione sessione (REST) | n=0 |
| Join WebRTC | n=0 |
| Dal join al primo audio dell'agente | n=0 |
| Host media assegnati | nessuno |
| Sessioni avviate durante i test di carico | 100.00% (7/7) |
| ...creazione sessione | n=7, p50 304 ms, p95 466 ms, max 466 ms |
| ...join WebRTC | n=7, p50 3112 ms, p95 9954 ms, max 9954 ms |

## Benchmark offline del percorso audio del ponte

| Chiamate simulate | Durata | CPU media / max (% di un core) | RSS max | Ritardo event loop p99 max | Ritardo dei cicli a 20 ms (p99) |
|---|---|---|---|---|---|
| 5 | 30 s | 8.4 / 58.6 | 72 MB | 24.7 ms | 15.1 ms |
| 10 | 30 s | 13.3 / 66.8 | 76 MB | 29.3 ms | 16.6 ms |
| 20 | 30 s | 28.6 / 69.4 | 93 MB | 51.5 ms | 63.1 ms |

## Conclusioni

> **Stato: provvisorie (2026-12-02).** Eseguite: fumo (1 chiamata), concorrenza a 5, interruzioni (20 prove),
> benchmark offline. Mancano: concorrenza a 10 e 16 (la licenza 3CX ammette 16 chiamate simultanee, non 20)
> e la sonda di disponibilità. `yarn report` rigenera tutto il file: questa sezione va reinserita dopo ogni rigenerazione.
>
> Legenda: **[M]** misurato (valore da questo report o dai JSONL in `results/`), **[D]** dedotto o ipotesi non verificata.

### Condizioni di misura e limiti

- [M] Agente e bot sullo stesso host (portatile Windows, i9-12900HK, 20 core logici), in processi separati: il piano chiedeva host separati, quindi la CPU del bot può influire sull'agente.
- [M] Endpoint Mistral **globale** (`api.mistral.ai`): su `api.eu.mistral.ai` le rotte `/v1/audio/sessions` rispondono 404 `no Route matched` (GET e POST, verificato il 2026-12-02). Host media assegnato: `livekit.mistral.ai`.
- [M] Voce TTS Lorenzo (`01a0f318-…`) con `voxtral-mini-tts-3`: `voxtral-mini-tts-latest` (2603) la rifiuta ("voice is not supported by this speech v1 tokenizer").
- [M] I prompt del chiamante sintetico sono generati con lo stesso TTS e la stessa voce dell'agente, non registrati da una persona.
- [M] Prima correzione del codice dopo il primo run reale: il mixer Mistral non invia frame a zero quando l'agente tace, ma rumore di basso livello (36 frame a zero su ~3950). La soglia di silenzio è ora `bridge.outputSilenceDbfs = -45 dBFS` (commit `81bef3d`). Istogramma dei livelli d'uscita sul run di fumo: 1631 frame sotto −95 dBFS, valle tra −60 e −45 dBFS, parlato tra −40 e −15 dBFS: la soglia cade nella valle. Dopo la correzione nessuna interruzione spuria nei run di concorrenza (0 eventi `interruption` lato agente con 1 e 5 chiamate).

### 1. Chiamate contemporanee

- [M] 5 chiamate per ~200 s: 5/5 sessioni avviate, 0 errori lato agente e lato bot, 0 overflow del buffer d'uscita.
- [M] CPU agente a regime (5 chiamate attive, dopo i primi 25 s): media 151% di un core (≈30% per chiamata, coerente con il 29% misurato con 1 chiamata); picchi fino a 428%.
- [M] Ritardo event loop p99: a regime ≤ 24 ms, con un solo picco a 68 ms; il massimo del run (208 ms) cade a +8 s, mentre 5 sessioni si collegano insieme.
- [M] Frame del chiamante scartati prima della lettura di Mistral: 35, di cui 34 su una sola chiamata; causa non individuata.
- [M] Buco massimo tra frame in uscita dal mixer: 226–240 ms per chiamata a 5 chiamate, 133 ms con 1 chiamata.
- [D] Il costo del nostro percorso audio è piccolo (benchmark: 28,6% di un core per 20 chiamate simulate), quindi quasi tutta la CPU è di WebRTC/LiveKit (modulo nativo). Estrapolando linearmente, 16 chiamate richiederebbero ≈ 5 core: va misurato.
- [D] Buchi di 240 ms nell'uscita del mixer possono produrre audio a scatti per il chiamante, se il buffer del writer 3CX si svuota; non verificato all'ascolto.
- **Giudizio: accettabile a 5 chiamate** (nessun errore, event loop libero a regime). Da confermare a 10 e 16; il picco all'avvio simultaneo delle sessioni e i buchi in uscita vanno tenuti d'occhio.

### 2. Latenza fine frase → primo audio dell'agente

- [M] End-to-end lato bot (include il percorso nel PBX): p50 3414 ms, p95 4259 ms, max 4775 ms (n=65; a 5 chiamate p50 3438 ms).
- [M] Ponte + Mistral lato agente: p50 2483 ms, p95 3485 ms (n=108). Sulle stesse frasi del run a 1 chiamata, la differenza bot − agente è costante: 0,34–0,40 s.
- [M] Collegamento WebRTC (`session.connect()`): bimodale, 1,0–3,1 s oppure 9,5–10,0 s (3 sessioni su 7; anche il primo run di fumo, escluso dal report, 11,0 s). Creazione sessione REST: p50 304 ms.
- [D] I ~2,5 s lato agente sono tutti a valle del ponte: rilevamento di fine turno di Mistral, LLM, TTS e WebRTC. Il ponte non aggiunge ritardi rilevanti (buffer d'ingresso limitato a 200 ms, nessun overflow). I dati attuali non permettono di ripartire i 2,5 s tra queste fasi.
- [D] I collegamenti da ~10 s fanno pensare a un timeout seguito da un ripiego, per esempio da UDP a TCP/TURN; non verificato. Per il chiamante sono ~10 s di silenzio prima del benvenuto.
- **Giudizio: non accettabile** per una conversazione telefonica naturale. 3,4 s di p50 sono il doppio di quanto un chiamante tollera senza percepire un'attesa (riferimento indicativo ≤ 1,5 s), e il collegamento da ~10 s si somma all'attesa della risposta del PBX.

### 3. Interruzioni

- [M] 20 prove valide su 20 tentativi: nessuna scartata con `agent_finished_before_barge_in`.
- [M] Lato bot (ciò che sente il chiamante): agente zittito in 17 prove su 20; tempo fino al silenzio p50 1982 ms, p95 2520 ms. Le 3 prove fallite sono consecutive (12ª–14ª); lato agente, in quelle stesse prove, l'uscita si ferma dopo 1,9–2,0 s.
- [M] Lato agente: dall'inizio dell'interruzione al cambio di stato di Mistral (`speaking → listening`) p50 1302 ms, p95 1835 ms (n=16). Le 25 prove lato agente includono 5–6 eventi extra con tempo ~0: il VAD vede un secondo segmento di parlato del prompt di interruzione. Per questo la riga "lato agente" del report sottostima il tempo.
- [D] La parte più lunga è di Mistral (~1,3 s per riconoscere l'interruzione). Il ponte svuota il buffer 3CX al cambio di stato; i ~0,5 s in più lato bot sono il percorso nel PBX più il rilevamento del bot. Nelle 3 prove fallite l'agente probabilmente ha ripreso a parlare entro 400 ms, quindi il bot non ha visto una pausa abbastanza lunga.
- **Giudizio: non accettabile.** Circa 2 s per zittire l'agente, e 3 casi su 20 in cui non si zittisce in modo percepibile. Possibile mitigazione da provare: svuotare il buffer 3CX appena il VAD locale rileva il chiamante mentre l'agente parla, senza aspettare Mistral.

### 4. Disponibilità

- [M] Sonda non ancora eseguita. Durante i test di carico 7 sessioni su 7 si sono avviate; il primo tentativo era fallito con 403 `service accounts cannot own audio resources` (chiave di service account), risolto con una chiave di proprietà di un utente.
- [M] Sul server `eu` non è possibile misurare: la rotta delle sessioni vocali non esiste.
- **Giudizio: da misurare.** Il requisito di residenza UE dei dati, con il servizio di oggi, non è soddisfatto.

### Benchmark offline del ponte

- [M] Costo del nostro codice audio: 5 / 10 / 20 chiamate simulate → CPU media 8,4 / 13,3 / 28,6% di un core; ritardo dei cicli a 20 ms p99 15 / 17 / 63 ms.
- **Giudizio: accettabile fino a 10 chiamate.** A 20 il ritardo dei cicli a 20 ms (63 ms p99) indica un event loop già sotto pressione su questo host Windows, senza ancora WebRTC.

### Problemi trovati durante l'esecuzione

1. [M] L'endpoint UE di Mistral non espone le sessioni vocali → misure sull'endpoint globale (commit `942280d`).
2. [M] Le chiavi API di service account non possono creare sessioni vocali (403); serve una chiave di proprietà di un utente.
3. [M] `voxtral-mini-tts-latest` non supporta la voce italiana Lorenzo; serve `voxtral-mini-tts-3`. La sintesi `/v1/audio/speech` richiede il modello esplicito.
4. [M] Il mixer Mistral non invia silenzio digitale: corretto con la soglia di livello (commit `81bef3d`). Prima della correzione la latenza lato agente risultava ~0,3 s (solo l'attesa del VAD) e ogni domanda del chiamante veniva registrata come un'interruzione.
5. [M] Il collegamento WebRTC impiega ~10 s in 3 sessioni su 7.
