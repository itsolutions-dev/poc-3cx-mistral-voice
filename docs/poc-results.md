# Risultati del prototipo 3CX ↔ Mistral Voice

> File generato da `yarn report` (examples/mistral-voice) il 2026-12-03T13:18:44.703Z.
> Non modificare a mano le tabelle: rigenerarle dai file JSONL. Le conclusioni vanno nella sezione finale.

Fonti: 18 file JSONL, 12234 eventi (process_sample: 10485; turn_latency: 1159; availability_probe: 156; call_started: 108; call_ended: 108; interruption: 95; session_ready: 53; call_error: 30; host_info: 18; run_marker: 16; bench_result: 6).

## Host di misura

| Processo | CPU | Core logici | RAM | Sistema | Node |
|---|---|---|---|---|---|
| agent | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| agent | Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz | 16 | 15973 MB | linux 6.12.115+deb13.1-amd64 | v24.23.0 |
| bench | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| bench | Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz | 16 | 15973 MB | linux 6.12.115+deb13.1-amd64 | v24.23.0 |
| bot | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| probe | 12th Gen Intel(R) Core(TM) i9-12900HK | 20 | 32439 MB | win32 10.0.26300 | v26.13.0 |
| probe | Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz | 16 | 15973 MB | linux 6.12.115+deb13.1-amd64 | v24.23.0 |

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
| 81b8f9d8 | 1 | 2026-12-02 16:09:42 | 1 / 0 | 33.4 / 97.8 / 123.3 | 235 MB | 22.6 ms | 133.0 ms | 0 |
| 761cf79d | 5 | 2026-12-02 16:11:19 | 5 / 0 | 144.3 / 261.3 / 427.9 | 303 MB | 208.3 ms | 240.1 ms | 0 |
| 2a4fa096 | 10 | 2026-12-02 16:34:49 | 10 / 0 | 275.9 / 386.2 / 513.4 | 524 MB | 429.9 ms | 451.8 ms | 131 |
| d2e05691 | 16 | 2026-12-02 16:38:59 | 16 / 6 | 282.9 / 409.2 / 506.4 | 615 MB | 314.1 ms | 317.4 ms | 56 |
| dbe72139 | 5 | 2026-12-03 12:16:16 | 5 / 0 | 121.8 / 139.9 / 182.0 | 380 MB | 49.9 ms | 67.5 ms | 0 |
| 5cc30127 | 10 | 2026-12-03 13:06:44 | 10 / 0 | 209.3 / 235.5 / 281.9 | 517 MB | 64.5 ms | 125.0 ms | 0 |

Errori per esecuzione:

- **81b8f9d8** (1 chiamate) — errori agente: nessuno. Errori bot: nessuno. Frame del chiamante scartati prima che Mistral li leggesse: 0.
- **761cf79d** (5 chiamate) — errori agente: nessuno. Errori bot: nessuno. Frame del chiamante scartati prima che Mistral li leggesse: 35.
- **2a4fa096** (10 chiamate) — errori agente: nessuno. Errori bot: scenario/agent_overlap: 4. Frame del chiamante scartati prima che Mistral li leggesse: 959.
- **d2e05691** (16 chiamate) — errori agente: init/SDKError (fatal): 6. Errori bot: scenario/AxiosError (fatal): 4; scenario/scenario_failed (fatal): 2; scenario/agent_overlap: 2. Frame del chiamante scartati prima che Mistral li leggesse: 476.
- **dbe72139** (5 chiamate) — errori agente: nessuno. Errori bot: nessuno. Frame del chiamante scartati prima che Mistral li leggesse: 0.
- **5cc30127** (10 chiamate) — errori agente: nessuno. Errori bot: scenario/agent_overlap: 1. Frame del chiamante scartati prima che Mistral li leggesse: 85.

## 2. Latenza fine frase del cliente → primo audio dell'agente

| Punto di misura | Risultato |
|---|---|
| End-to-end, lato bot (fine prompt consegnato al PBX → primo audio dell'agente ricevuto dal PBX) | n=481, p50 4161 ms, p95 5640 ms, max 7221 ms |
| Ponte + Mistral, lato agente (fine parlato del chiamante secondo il VAD → primo frame non silenzioso consegnato a 3CX) | n=678, p50 2529 ms, p95 3576 ms, max 5226 ms |

Per esecuzione:

| Run | Chiamate | End-to-end (bot) | Ponte + Mistral (agente) |
|---|---|---|---|
| 81b8f9d8 | 1 | n=4, p50 2666 ms, p95 3697 ms, max 3697 ms | n=4, p50 2262 ms, p95 3358 ms, max 3358 ms |
| 761cf79d | 5 | n=61, p50 3438 ms, p95 4259 ms, max 4775 ms | n=61, p50 2673 ms, p95 3529 ms, max 3985 ms |
| 2a4fa096 | 10 | n=109, p50 4853 ms, p95 5996 ms, max 7221 ms | n=109, p50 2688 ms, p95 3831 ms, max 5226 ms |
| d2e05691 | 16 | n=117, p50 4430 ms, p95 5741 ms, max 6277 ms | n=117, p50 2583 ms, p95 3668 ms, max 4440 ms |
| dbe72139 | 5 | n=65, p50 3317 ms, p95 4504 ms, max 4855 ms | n=65, p50 2156 ms, p95 3259 ms, max 3655 ms |
| 5cc30127 | 10 | n=125, p50 3777 ms, p95 5270 ms, max 6110 ms | n=124, p50 2696 ms, p95 3645 ms, max 4249 ms |

## 3. Interruzioni (obiettivo: 20 prove)

| Punto di misura | Prove | Agente zittito entro la finestra | Tempo fino al silenzio dell'agente | Barge-in → cambio di stato Mistral |
|---|---|---|---|---|
| Lato bot (quello che sente il chiamante) | 40 | 37 | n=37, p50 1121 ms, p95 2444 ms, max 2520 ms | — |
| Lato agente (in uscita dal ponte) | 47 | 47 | n=47, p50 94 ms, p95 1882 ms, max 2004 ms | n=17, p50 1302 ms, p95 1835 ms, max 1835 ms |

Per esecuzione (Barge-in gestiti dal ponte > 0 = mitigazione `bridge.localBargeInMuteMs` attiva):

| Run | Inizio (UTC) | Bot: zittito / prove | Bot: tempo fino al silenzio | Agente: tempo fino al silenzio | Agente: barge-in → cambio di stato Mistral | Barge-in gestiti dal ponte |
|---|---|---|---|---|---|---|
| 42579b94 | 2026-12-02 16:14:58 | 17 / 20 | n=17, p50 1982 ms, p95 2520 ms, max 2520 ms | n=25, p50 1435 ms, p95 1899 ms, max 2004 ms | n=16, p50 1302 ms, p95 1835 ms, max 1835 ms | 0 |
| 16bbfef1 | 2026-12-03 08:05:31 | 20 / 20 | n=20, p50 1032 ms, p95 1132 ms, max 1134 ms | n=22, p50 91 ms, p95 95 ms, max 96 ms | n=1, p50 362 ms, p95 362 ms, max 362 ms | 22 |

## 4. Disponibilità delle sessioni vocali sul server configurato

| Voce | Valore |
|---|---|
| Periodo delle sonde | 2026-12-02 16:43:22 → 2026-12-03 07:38:48 |
| Sonde riuscite | 100.00% (156/156) |
| Fallimenti per fase | nessuno |
| Fallimenti per codice | nessuno |
| Creazione sessione (REST) | n=156, p50 216 ms, p95 404 ms, max 1112 ms |
| Join WebRTC | n=156, p50 493 ms, p95 1604 ms, max 2914 ms |
| Dal join al primo audio dell'agente | n=156, p50 1208 ms, p95 2209 ms, max 3347 ms |
| Host media assegnati | livekit.mistral.ai: 156 |
| Sessioni avviate durante i test di carico | 89.83% (53/59) |
| ...creazione sessione | n=53, p50 228 ms, p95 662 ms, max 1006 ms |
| ...join WebRTC | n=53, p50 3112 ms, p95 12272 ms, max 13378 ms |

## Benchmark offline del percorso audio del ponte

| Host | Chiamate simulate | Durata | CPU media / max (% di un core) | RSS max | Ritardo event loop p99 max | Ritardo dei cicli a 20 ms (p99) |
|---|---|---|---|---|---|---|
| 12th Gen Intel(R) Core(TM) i9-12900HK (win32) | 5 | 30 s | 8.4 / 58.6 | 72 MB | 24.7 ms | 15.1 ms |
| Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz (linux) | 5 | 30 s | 17.7 / 39.0 | 97 MB | 12.3 ms | 1.8 ms |
| 12th Gen Intel(R) Core(TM) i9-12900HK (win32) | 10 | 30 s | 13.3 / 66.8 | 76 MB | 29.3 ms | 16.6 ms |
| Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz (linux) | 10 | 30 s | 26.6 / 40.3 | 105 MB | 15.4 ms | 6.0 ms |
| 12th Gen Intel(R) Core(TM) i9-12900HK (win32) | 20 | 30 s | 28.6 / 69.4 | 93 MB | 51.5 ms | 63.1 ms |
| Intel(R) Xeon(R) Silver 4208 CPU @ 2.10GHz (linux) | 20 | 30 s | 38.3 / 61.0 | 124 MB | 20.3 ms | 10.1 ms |

## Conclusioni

> **Stato: 2026-12-03, dopo fumo, concorrenza a 5 / 10 / 16, interruzioni (20 prove senza e 20 con la mitigazione locale), benchmark offline, sonda di disponibilità di 1 ora (PC) e di 12 ore (server Linux).**
> Manca la ripetizione delle prove di concorrenza con l'agente su un host Linux (procedura in `docs/poc-vm-linux.md`). `yarn report` rigenera tutto il file: questa sezione va reinserita dopo ogni rigenerazione.
>
> Legenda: **[M]** misurato (valore da questo report o dai JSONL in `results/`), **[D]** dedotto o ipotesi non verificata.

### Condizioni di misura e limiti

- [M] **Host di misura: portatile Windows di sviluppo** (i9-12900HK, 20 core logici, 32 GB), con agente e bot sullo stesso host in processi separati, insieme a IDE e antivirus. Non è rappresentativo di un server di produzione: i valori di CPU e di ritardo dell'event loop valgono per questo host.
- [M] Agente e bot in processi separati. Il bot resta scarico anche a 10 chiamate (CPU p95 28% di un core, ritardo event loop p99 ≤ 37 ms), quindi non spiega il degrado dell'agente; la contesa sulla CPU dell'host resta possibile.
- [M] Endpoint Mistral **globale** (`api.mistral.ai`): su `api.eu.mistral.ai` le rotte `/v1/audio/sessions` rispondono 404 `no Route matched` (GET e POST, verificato il 2026-12-02). Host media assegnato: `livekit.mistral.ai`.
- [M] Voce TTS Lorenzo (`01a0f318-…`) con `voxtral-mini-tts-3`: `voxtral-mini-tts-latest` (2603) la rifiuta ("voice is not supported by this speech v1 tokenizer").
- [M] Modelli: TTS `voxtral-mini-tts-3` fissato; LLM e STT non specificati, quindi predefiniti del provider (la documentazione indica `mistral-small-latest` per l'LLM, nulla per lo STT; la risposta di `init` non riporta i modelli effettivi). Dalle prove successive `config.yaml` fissa `mistral-small-2603` e `voxtral-mini-transcribe-realtime-3`.
- [M] I prompt del chiamante sintetico sono generati con lo stesso TTS e la stessa voce dell'agente, non registrati da una persona.
- [M] Il mixer Mistral non invia frame a zero quando l'agente tace, ma rumore di basso livello. La soglia di silenzio è `bridge.outputSilenceDbfs = -45 dBFS` (commit `81bef3d`): sul run di fumo 1631 frame sotto −95 dBFS, valle tra −60 e −45 dBFS, parlato tra −40 e −15 dBFS. Dopo la correzione, 0 interruzioni spurie lato agente con 1 e 5 chiamate.
- [M] Il run etichettato "16" ha avuto **10 sessioni attive**: Mistral ha rifiutato le altre 6 con HTTP 429 `Your organization has reached its limit of 10 concurrent voice sessions`. È quindi una seconda misura a 10 sessioni, con 6 tentativi di chiamata in più falliti all'avvio.

### 1. Chiamate contemporanee

- [M] **Limite Mistral: 10 sessioni vocali contemporanee per organizzazione** (429 su `init`, 6 errori su 16 chiamate). Con il contratto attuale 16 o 20 chiamate non sono possibili, indipendentemente dal ponte.
- [M] Il limite non è nella documentazione pubblica né nel pannello Rate limits (che mostra solo TPM/RPS per modello). Il supporto Mistral (agente AI, 2026-12-02) indica che l'organizzazione è al Tier 2 del piano Pay-as-you-go (Scale) e che i tier salgono con il fatturato cumulativo (100 $ → Tier 3, 500 $ → Tier 4, oltre 2.000 $ tramite supporto); non ha indicato il numero di sessioni per tier.
- [M] 5 chiamate: 5/5 sessioni, 0 errori, 0 overflow; CPU agente a regime media 150% di un core; ritardo event loop p99 a regime mai sopra 100 ms (2 secondi su 172 sopra 50 ms); 35 frame del chiamante scartati (0,07%).
- [M] 10 chiamate (due run, 2a4fa096 e d2e05691): 20/20 sessioni avviate senza errori lato agente. A regime (dopo i primi 25 s):
  - CPU agente media 292% e 303% di un core (≈30% per chiamata, come a 1 e 5);
  - ritardo event loop p99 sopra 100 ms in 32 secondi su 175 e in 16 su 179, con picchi di 430 e 314 ms;
  - overflow del buffer d'uscita: 131 e 56 (da 3 a 21 per chiamata, su tutte le chiamate);
  - frame del chiamante scartati: 959 (0,96%) e 476 (0,48%), distribuiti su tutte le chiamate;
  - buco massimo tra frame in uscita: 452 e 317 ms (p95 sulle chiamate).
- [M] RSS dell'agente: 303 MB a 5 chiamate, 524–615 MB a 10.
- [D] Il degrado a 10 chiamate non viene dal nostro codice audio (benchmark: 13% di un core per 10 chiamate simulate, cicli a 20 ms p99 17 ms). L'ipotesi più probabile è il lavoro per frame del modulo WebRTC (`@livekit/rtc-node`) sul thread JS, più la garbage collection; non è profilato. Gli stalli dell'event loop ritardano sia la lettura del flusso 3CX in ingresso (frame scartati oltre il limite di 200 ms) sia la consegna in uscita (buchi e overflow).
- [D] Lo 0,5–1% di frame del chiamante persi, a raffiche di centinaia di ms, può tagliare sillabe e peggiorare il riconoscimento vocale; non verificato all'ascolto.
- **Giudizio: accettabile a 5 chiamate per processo; non accettabile a 10** su questo host (stalli dell'event loop fino a 430 ms, overflow e perdita di audio su tutte le chiamate). Oltre 10 il limite è contrattuale (Mistral), non tecnico. Passi successivi: profilo CPU dell'agente a 10 chiamate (`--cpu-prof`), prova su un host Linux, più processi agente con 5 chiamate ciascuno, richiesta a Mistral di alzare il limite.

### 2. Latenza fine frase → primo audio dell'agente

- [M] End-to-end lato bot (include il percorso nel PBX), p50 / p95: 2666 / 3697 ms a 1 chiamata (n=4), 3438 / 4259 ms a 5, 4853 / 5996 ms e 4430 / 5741 ms a 10.
- [M] Ponte + Mistral lato agente, p50 / p95: 2262 / 3358 ms a 1, 2673 / 3529 ms a 5, 2688 / 3831 ms e 2583 / 3668 ms a 10. Il valore lato agente cresce poco con il carico.
- [M] La differenza bot − agente (p50) sale con il carico: 0,4 s a 1 chiamata, 0,8 s a 5, 1,8–2,2 s a 10.
- [M] Collegamento WebRTC (`session.connect()`) sulle 27 sessioni dei test di carico: p50 9490 ms, p95 12272 ms, max 13378 ms; creazione sessione REST p50 224 ms. La distribuzione è bimodale: 0,8–3,1 s oppure 9,1–13,4 s, senza legame con l'ordine di avvio. Le sessioni lente sono 2 su 5 a 5 chiamate, 6 su 10 in entrambi i run a 10, 15 su 27 in totale.
- [D] I ~2,6 s lato agente sono a valle del ponte: fine turno di Mistral, LLM, TTS, WebRTC; i dati non permettono di ripartirli tra queste fasi. La quota che cresce con il carico (bot − agente) è tra la consegna all'AudioWriter 3CX e il PBX: coerente con gli stalli dell'event loop dell'agente, perché il bot resta scarico; non verificato.
- [D] La quota di collegamenti lenti cresce con il numero di sessioni contemporanee. Potrebbe essere una coda lato Mistral (assegnazione dell'agente alla stanza) o un timeout seguito da un ripiego di rete (per esempio da UDP a TCP/TURN); non verificato. Per il chiamante sono ~10 s di silenzio prima del benvenuto.
- **Giudizio: non accettabile.** Già a 1–5 chiamate il p50 end-to-end è 2,7–3,4 s, il doppio di quanto un chiamante tollera senza percepire un'attesa (riferimento indicativo ≤ 1,5 s); a 10 sale a 4,4–4,9 s. Il collegamento da ~10 s si aggiunge all'inizio di ogni chiamata.

### 3. Interruzioni

- [M] 20 prove valide su 20 tentativi: nessuna scartata con `agent_finished_before_barge_in`.
- [M] Lato bot (ciò che sente il chiamante): agente zittito in 17 prove su 20; tempo fino al silenzio p50 1982 ms, p95 2520 ms. Le 3 prove fallite sono consecutive (12ª–14ª); lato agente, in quelle stesse prove, l'uscita si ferma dopo 1,9–2,0 s.
- [M] Lato agente, solo il run di interruzione: 25 eventi, tempo fino al silenzio p50 1435 ms, p95 1899 ms; inizio interruzione → cambio di stato Mistral (`speaking → listening`) p50 1302 ms, p95 1835 ms (n=16). I 25 eventi includono 6 eventi con tempo < 100 ms: il VAD vede un secondo segmento di parlato nello stesso prompt di interruzione. Per questo la riga "lato agente" sottostima il tempo.
- [M] Nei run a 10 chiamate ci sono state 6 sovrapposizioni (`agent_overlap`: l'agente parlava ancora quando il bot ha finito la domanda), con 5 interruzioni registrate lato agente. Il report le esclude dalle prove (commit `97d972a`).
- [D] La parte più lunga è di Mistral (~1,3 s per riconoscere l'interruzione). Il ponte svuota il buffer 3CX al cambio di stato; i ~0,5 s in più lato bot sono il percorso nel PBX più il rilevamento del bot. Nelle 3 prove fallite l'agente probabilmente ha ripreso a parlare entro 400 ms, quindi il bot non ha visto una pausa abbastanza lunga.
- **Giudizio senza mitigazione: non accettabile.** Circa 2 s per zittire l'agente, e 3 casi su 20 in cui non si zittisce in modo percepibile.

**Con la mitigazione locale** (run 16bbfef1, 2026-12-03, commit `3a5b464`, `bridge.localBargeInMuteMs: 2000`): il ponte svuota il buffer 3CX e mette in muto l'agente appena il proprio VAD sente il chiamante sopra l'agente, senza aspettare Mistral; il muto finisce quando Mistral inizia una nuova risposta o dopo 2 s.

- [M] Lato bot: agente zittito in **20 prove su 20**; tempo fino al silenzio p50 **1032 ms**, p95 1132 ms, max 1134 ms (senza mitigazione: 17/20, p50 1982 ms, p95 2520 ms).
- [M] Lato agente: uscita verso 3CX ferma p50 91 ms, p95 95 ms dopo l'inizio dell'interruzione; 22 barge-in gestiti dal ponte su 20 prove; 1768 frame dell'agente scartati dal muto (≈ 35 s in tutto, ≈ 1,6 s per barge-in).
- [M] Limite di misura: con la mitigazione la prova lato agente si chiude prima che Mistral cambi stato, quindi il ritardo di Mistral è registrato in 1 prova su 22 (362 ms). Questa prova non dice se Mistral abbia sempre interrotto la vecchia risposta o se in qualche caso l'agente l'abbia ripresa allo scadere del muto.
- [D] I ≈ 1,6 s di audio scartato per barge-in coincidono con il tempo di reazione di Mistral misurato senza mitigazione (≈ 1,3–1,4 s più la coda del mixer): indicano che Mistral ha poi fermato la risposta, non che l'agente l'abbia ripresa. Da confermare ascoltando una registrazione 3CX o registrando il cambio di stato anche dopo la chiusura della prova.
- [D] Il ponte ora reagisce in ≈ 0,1 s; il secondo che resta lato bot è a valle e a monte del ponte: percorso nel PBX in entrambe le direzioni e audio già consegnato al PBX prima dello svuotamento. Non è riducibile dal ponte.
- [D] Rischio in produzione: con linee reali l'eco della voce dell'agente o il rumore di fondo potrebbero far scattare il muto e tagliare frasi. Il bot non ha eco: va provato con telefoni veri prima di attivarla.
- **Giudizio con mitigazione: accettabile con riserva.** 20 su 20 e ≈ 1 s sono un miglioramento netto e restano entro un tempo che un chiamante tollera; la riserva riguarda i falsi barge-in su linee reali e la verifica che la risposta interrotta non riprenda.

### 4. Disponibilità

- [M] 156 sonde, una sessione singola ogni 5 minuti, dal 2026-12-02 16:43 al 2026-12-03 07:38 UTC: **156/156 riuscite**, nessun errore. Sono 12 sonde dal PC (16:43–17:38) e 144 dal server Linux (Debian 13, Xeon Silver 4208, 19:43–07:38, 12 ore consecutive). Il periodo tra le due serie (17:38–19:43) non è coperto.
- [M] Sulle 156 sonde: creazione sessione p50 216 ms, p95 404 ms, max 1112 ms; join WebRTC p50 493 ms, p95 1604 ms, max 2914 ms; dal join al primo audio del benvenuto p50 1208 ms, p95 2209 ms, max 3347 ms. Host media sempre `livekit.mistral.ai`.
- [D] Le 144 sonde del server dovrebbero aver usato i modelli fissati nel `config.yaml` copiato dal PC (`mistral-small-2603`, `voxtral-mini-transcribe-realtime-3`, `voxtral-mini-tts-3`); gli eventi della sonda non registrano i modelli, quindi va confermato sul server. Se è così, Mistral li accetta.
- [M] Nessuna delle 156 sonde ha avuto il collegamento lento (massimo 2,9 s), che nei test di carico ha colpito 2 sessioni su 5 a 5 chiamate e 6 su 10 a 10 chiamate. Due sessioni singole del test di fumo sul PC, però, avevano impiegato 9,5 e 11,0 s.
- [D] Il collegamento lento è legato alle sessioni contemporanee (o alla loro creazione ravvicinata) e forse alla rete del PC, non alla disponibilità del servizio. Da verificare ripetendo i test di carico con l'agente sul server.
- [M] Sul server `eu` non è possibile misurare: la rotta delle sessioni vocali non esiste (404).
- [M] Le sessioni rifiutate nei test di carico (6 su 33) sono tutte 429 per il limite di 10 sessioni contemporanee, non indisponibilità.
- [D] Su 156 tentativi senza fallimenti, la disponibilità è alta, ma il campione non permette di stimare un valore da SLA (per esempio 99,9%): servirebbero settimane di sonde.
- **Giudizio: accettabile** per una notte e un pomeriggio di misura (156/156, nessun errore). Il requisito di residenza UE dei dati, con il servizio di oggi, non è soddisfatto.

### Benchmark offline del ponte

- [M] Costo del nostro codice audio: 5 / 10 / 20 chiamate simulate → CPU media 8,4 / 13,3 / 28,6% di un core; ritardo dei cicli a 20 ms p99 15 / 17 / 63 ms.
- **Giudizio: accettabile fino a 10 chiamate.** A 20 il ritardo dei cicli a 20 ms (63 ms p99) indica un event loop già sotto pressione su questo host Windows, senza ancora WebRTC.

### Problemi trovati durante l'esecuzione

1. [M] L'endpoint UE di Mistral non espone le sessioni vocali → misure sull'endpoint globale (commit `942280d`).
2. [M] Le chiavi API di service account non possono creare sessioni vocali (403 `service accounts cannot own audio resources`); serve una chiave di proprietà di un utente.
3. [M] `voxtral-mini-tts-latest` non supporta la voce italiana Lorenzo; serve `voxtral-mini-tts-3`. La sintesi `/v1/audio/speech` richiede il modello esplicito.
4. [M] Il mixer Mistral non invia silenzio digitale: corretto con la soglia di livello (commit `81bef3d`). Prima della correzione la latenza lato agente risultava ~0,3 s (solo l'attesa del VAD) e ogni domanda del chiamante veniva registrata come un'interruzione.
5. [M] Limite di 10 sessioni vocali contemporanee per organizzazione (HTTP 429): le prove a 16 e 20 chiamate non sono eseguibili senza un aumento del limite da parte di Mistral.
6. [M] Il collegamento WebRTC impiega 9–13 s in 15 sessioni su 27 (6 su 10 a 10 chiamate).
7. [M] Il report assegnava le chiamate dell'agente al run in base all'istante di chiusura, escludendo l'ultima chiamata di ogni run, e mescolava le sovrapposizioni dei test di carico con le prove di interruzione: corretto nel commit `97d972a`.
8. [M] Senza mitigazione l'agente continua a parlare per ≈ 1,3 s dopo il barge-in, finché Mistral non cambia stato: mitigato nel ponte con `bridge.localBargeInMuteMs` (commit `3a5b464`), 20/20 e ≈ 1 s lato chiamante.
