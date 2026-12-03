# Fase 0b: motore a cascata. Risultati e attività per gli sviluppi

Report per la chat di orchestrazione, 3 dicembre 2026.
Repo `itsolutions-dev/poc-3cx-mistral-voice`, branch `claude/phase-0b-cascade` (non pushato), cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

## 1. Decisione proposta

**Motore a cascata per la v1** (Voxtral realtime STT → chat `mistral-small-2603` con function calling → Voxtral realtime TTS), al posto della sessione vocale gestita da Mistral (`managed`).

Motivi, confrontati con la fase 0 sullo stesso server Linux [M]:

| | Managed (fase 0) | Cascata (fase 0b) |
| --- | --- | --- |
| Latenza lato bot p50, 5 chiamate | 3317 ms | 2358–2647 ms |
| Latenza lato bot p50, 10 chiamate | 3777 ms | 2756–2890 ms |
| Latenza lato agente p50, 10 chiamate | 2696 ms | 1486–1499 ms |
| Interruzione: l'agente tace (lato bot) p50 / p95 | 1032 / 1132 ms (run migliore) | 583 / 618 ms, 20/20 |
| Collegamento a inizio chiamata | WebRTC p50 9,5 s, fino a 13,4 s (15 sessioni su 27 sopra 9 s) | 2 WebSocket p50 ~0,3 s, max 1,3 s |
| Server UE (`eu`) | sessioni vocali 404 | funziona |
| Limite di concorrenza | 10 sessioni vocali per organizzazione (429) | nessun limite di sessioni; limiti per modello, nessun 429 a 10 chiamate |

Contro [D]:
- è codice nostro da mantenere (turni, interruzioni, pause, riconnessioni);
- dipende da tre servizi Mistral per chiamata, quindi tre punti di guasto (vedi problema 3).

**Criteri di uscita della fase 0b**

| Criterio | Esito |
| --- | --- |
| Latenza lato bot a 10 chiamate p50 ≤ 1,5 s, p95 ≤ 2,5 s | **non raggiunto** [M]: p50 2,8 s, p95 4,2 s |
| Interruzioni 20/20 a circa 1 s | **raggiunto** [M]: 20/20, 0,6 s |
| Residenza UE (preferenza) | **raggiunta** [M]: tutto su `api.eu.mistral.ai` |
| Costo al minuto misurato e ripartito | **consumi misurati** [M], **prezzi mancanti**: vedi § 4 |

La latenza oltre il criterio va attribuita così:
- lato agente, cioè ponte, Voxtral, modello e sintesi, siamo a circa 1,5 s di p50 [M];
- il resto, 0,3–2,6 s secondo la chiamata, si accumula fra l'agente e il bot di carico: nel PBX o nella ricezione del bot [D];
- con lo stesso codice e lo stesso run, una chiamata ha avuto p50 1,8 s lato bot e un'altra 4,1 s [M];
- lo stesso scarto c'era con il motore managed (1,1–1,2 s di p50) [M].

## 2. Misure

**Configurazione delle misure:**
- agente su server Linux in Docker (4 CPU, 4 GB);
- bot di carico su PC Windows;
- un solo agente per Client ID `aiagent`;
- run da 180 s;
- prompt italiani 8 kHz.

### 2.1 Concorrenza (config iniziale: ritardo STT 240 ms, attesa a fine turno 150 ms)

| Chiamate | Lato bot p50 / p95 | Lato agente p50 / p95 | Fine turno → primo audio p50 / p95 | Errori |
| --- | --- | --- | --- | --- |
| 1 | 1832 / 2170 ms | 1507 / 1869 ms | 702 / 999 ms | 0 |
| 5 | 2647 / 3198 ms | 1742 / 2247 ms | 812 / 1245 ms | 0 |
| 10 | 2890 / 5342 ms | 1499 / 1876 ms | 624 / 1014 ms | 0 lato agente |

**Dettagli del run a 10 chiamate [M]:**
- 2 chiamate su 10 avevano circa 5 s lato bot a ogni turno, ma 1,3–1,9 s lato agente: senza quelle, lato bot 2798 / 3410 ms;
- CPU dell'agente al massimo 97% di 4 core;
- ritardo dell'event loop p99 ≤ 16 ms;
- 0 overflow in uscita.

### 2.2 Ripartizione del tempo lato agente, 10 chiamate [M]

- **Dalla fine del parlato alla fine del turno di Voxtral:** circa 0,8 s di p50. È la quota più grande.
- **Dalla fine del turno al primo audio:** circa 0,6 s. Il modello parte già alla fine anticipata del turno (`eager_end`) e dà la prima parola circa 130 ms dopo la fine del turno; la sintesi dà il primo audio in circa 430 ms.
- **Risposte anticipate scartate:** circa 2 per turno con ritardo 240, circa 1,5 con ritardo 160. Costano richieste al modello, vedi § 4.

### 2.3 Interruzione, 20 prove [M]

| | p50 / p95 |
| --- | --- |
| Lato bot (l'agente tace) | 583 / 618 ms |
| Lato agente (uscita fermata) | 90 / 93 ms |
| Conferma dell'interruzione con le parole | ~0,9 s |

20 interruzioni su 20. L'agente si mette in pausa appena il volume del chiamante supera la soglia locale. Annulla la risposta solo quando la trascrizione conferma almeno 2 parole; altrimenti riprende da dove si era fermato (voci di sottofondo, «sì»).

### 2.4 Turno con funzione (fakeTool), 5 chiamate [M]

| Durata della funzione | Fine turno → primo audio con la funzione | Senza funzione | Costo |
| --- | --- | --- | --- |
| 300 ms | 1448 / 1937 ms | 784 / 1222 ms | ~660 ms |
| 1000 ms | 2175 / 2505 ms | 828 / 1008 ms | ~1350 ms |

[D] Il costo è la durata della funzione più circa 350 ms per il secondo giro del modello. Con funzioni reali serve una frase d'attesa (`fakeTool.fillerText` oggi, da generalizzare).

### 2.5 Tuning, una modifica alla volta, 5 chiamate [M]

| Config | Lato agente p50 / p95 | Lato bot p50 / p95 | Fine parlato → fine turno p50 | Fine turno → audio p50 |
| --- | --- | --- | --- | --- |
| Ritardo 240, attesa 150 (partenza) | 1742 / 2247 | 2647 / 3198 | 832 | 812 |
| Ritardo 160 | 1467 / 1801 | 2367 / 2769 | 753 | 644 |
| Ritardo 120 | 1493 / 1944 | 2786 / 3324 | 758 | 707 |
| Ritardo 160, `minSilenceMs` 350 | 1455 / 1858 | 2711 / 3152 | 614 | 772 |
| **Ritardo 160, attesa 50** | **1389 / 1747** | **2358 / 2719** | 763 | 609 |
| Idem, **10 chiamate** | 1486 / 2049 | 2756 / 4207 | 784 | 621 |

**Conclusioni del tuning:**
- **Config scelta:** `targetStreamingDelayMs: 160`, `endSettleMs: 50`, `minSilenceMs` di default (500).
- **Ritardo 120:** non migliora rispetto a 160 [M].
- **`minSilenceMs` 350:** anticipa la fine del turno ma non la latenza, perché la generazione è già il collo di bottiglia [D]. Spezza le frasi: 18 turni su 43 hanno ricevuto parole dopo la fine del turno, fino a 261 ms dopo [M]. Scartato.
- **Attesa 50:** sicura con 500 ms di silenzio. Dopo la fine del turno arriva solo la punteggiatura, entro 1 ms [M].
- **A 10 chiamate:** il guadagno visto a 5 chiamate (circa 350 ms) non si ripete. Lato agente 1486 contro 1499 ms di p50. [D] La variazione fra un run e l'altro, circa ±250 ms secondo l'ora e il carico Mistral, copre l'effetto. Resta stabile il calo delle risposte anticipate scartate (da 2,1 a 1,5 per turno), quindi meno richieste al modello.
- **Lato bot:** varia di circa 400 ms fra run per il percorso nel PBX, quindi le decisioni sono prese sul lato agente.

### 2.6 Preflight, senza PBX [M]

- Trascrizione, sintesi e chat funzionano su `eu` e su `global`.
- STT 16 kHz e 8 kHz danno le stesse parole.
- Lorenzo è accettato solo da `voxtral-mini-tts-3`: la versione `-latest` lo rifiuta.
- La sintesi realtime restituisce PCM float32 a 24 kHz.
- Primo audio della sintesi: 550–830 ms su una connessione nuova, 290–545 ms sulle successive.
- Prima parola del modello: p50 563 ms su `eu`, 409 ms su `global`.
- Dalla fine del parlato: ultimo `eager_end` dopo 520–950 ms, `turn.end` dopo 970–1420 ms.

### 2.7 Errori visti [M]

Nessun 429 in tutto il giorno.

Nel run di conferma a 10 chiamate, alle 22:39:
- 1 connessione della sintesi chiusa dal server: chiamata terminata, `tts_failed`;
- 3 errori 503 della chat (`upstream connect error`): risposte perse, chiamate proseguite.

Nel run fakeTool a 300 ms, una trascrizione è rimasta ferma circa 12 s e poi ha recuperato tutto di colpo [D: lato Mistral].

## 3. Problemi aperti

1. **Latenza lato bot sopra il criterio.** Va capito quanto è PBX e quanto è il bot:
   - il bot non misura quanto è in ritardo l'audio che riceve;
   - con lo stesso run si va da 1,8 a 4,1 s secondo la chiamata [M];
   - in due run è successo che il bot non sentisse l'agente (5 `no_answer`) mentre l'agente aveva risposto [M].
2. **Il bot di carico non chiude la chiamata quando lo stream audio di 3CX si chiude in anticipo** (`Premature close`): il run resta appeso. Il 3 dicembre è stato fermato a mano dopo 27 minuti, con 9 chiamate su 10 complete [M].
3. **Robustezza verso Mistral.** Una connessione della sintesi chiusa dal server chiude la chiamata, e un 503 della chat fa perdere la risposta [M]. Servono:
   - riconnessione della sintesi;
   - un nuovo tentativo sulla chat;
   - una frase di cortesia se fallisce.
4. **Spegnimento dell'agente.** SIGINT diretto al processo: esce in pochi secondi [M]. Un Ctrl-C mandato al gruppo di processi da fuori non l'ha fermato [M], causa non chiarita.
5. **Costo al minuto:** consumi misurati, prezzi Mistral da fornire, vedi § 4.
6. **`yarn report`:** la sezione «Fase 0b» (passo 4) non è ancora scritta. Va estesa con:
   - attribuzione via `session_ready.engine`;
   - tabelle a 1, 5 e 10 chiamate;
   - ripartizione di `cascade_turn`;
   - interruzioni;
   - costo.

   Poi va rigenerato `docs/poc-results.md`, rimettendo le Conclusioni esistenti. Le latenze lato agente delle pause poi riprese andrebbero escluse.
7. **Configurazione di Studio non usata.** Il codice non usa l'agente di Studio «PBX - IT Solutions Agent» V2: istruzioni, voce e lingua vengono da `config.yaml`. Studio ha lingua Auto-detect e voce Margaret; il `config.yaml` ha `it` e Lorenzo.
8. **Errore 401 di `CallControlSDK`.** Una riga `[CallControlSDK] entity update error: 401` vista in una chiamata, non indagata.

## 4. Consumi per minuto di conversazione [M]

64 chiamate di oggi con il motore a cascata, 209 minuti in totale, compreso il traffico dei test. Ogni minuto di chiamata consuma:

| Servizio | Consumo per minuto |
| --- | --- |
| Trascrizione realtime | 57 s di audio inviato (56 s contati da Mistral, che arrotonda al secondo) |
| Chat `mistral-small-2603` | 8,8 richieste, 2383 token in ingresso, 170 in uscita |
| Sintesi realtime | 655 caratteri, 42 s di audio |

Nota [D]: i token in ingresso sono gonfiati dalle risposte anticipate scartate e dal prompt di sistema ripetuto a ogni richiesta. Costo al minuto = consumi × prezzi Mistral. **I prezzi li fornisce l'utente: non sono stimati qui.** Il prezzo di vendita è costo × 3 + canone mensile.

## 5. Stato del codice (motore a cascata, tutto in `examples/mistral-voice`)

Già fatto e provato al telefono dall'utente:
- **Interruzioni con pausa e conferma:**
  - pausa immediata;
  - annullamento solo con almeno 2 parole;
  - soglia locale `bridge.localBargeInDbfs: -35` contro voci lontane;
  - attesa delle parole che arrivano dopo un turno vuoto («non ho capito»);
  - la pausa riprende dopo 2 s senza parole e dopo 3 s al massimo.
- **Risposta anticipata** su `eager_end`, confrontata parola per parola (la punteggiatura non conta).
- **Prompt:**
  - istruzioni;
  - stile telefonico;
  - `cascade.llm.limits` (non può cambiare voce o nome né trasferire);
  - data e ora correnti (`cascade.llm.timeZone`).
- **Chiusura:**
  - funzione `termina_chiamata` dopo il saluto (`agent_hangup`);
  - silenzio: domanda dopo 10 s, chiusura dopo altri 10 s (`idle_hangup`).
- **Misura:**
  - eventi JSONL `cascade_turn`, `cascade_barge_in`, `call_usage`, `stt_trace` (solo tipo e lunghezza, mai il testo);
  - `yarn preflight` per controllare gli endpoint senza PBX.
- **Test:** 106 test unitari, `yarn build && yarn lint && yarn test`.

Config consigliata (nel `config.yaml` locale e del server; i default del codice sono ancora 240 e 150):

```yaml
engine: cascade
mistral: { server: eu }
cascade:
  stt: { targetStreamingDelayMs: 160 }
  endSettleMs: 50
bridge: { localBargeInDbfs: -35, localBargeInMuteMs: 2000 }
```

## 6. Attività proposte per gli sviluppi, in ordine

1. **Robustezza verso Mistral** (problema 3):
   - riaprire la connessione della sintesi se il server la chiude;
   - un nuovo tentativo sulla chat dopo un 503 o un errore di rete;
   - se fallisce ancora, una frase fissa («Mi scusi, può ripetere?») invece del silenzio;
   - eventi e test per ciascun caso.
2. **Funzioni reali** al posto di `fakeTool`: definizione delle funzioni da config, frase d'attesa sopra ~500 ms, limite di tempo per funzione.
3. **Bot di carico e misura del percorso PBX** (problemi 1 e 2):
   - chiudere la chiamata del bot quando lo stream si chiude;
   - misurare in ricezione quanto è in ritardo l'audio;
   - ripetere il run a 10 chiamate per capire se il criterio di 1,5 s si può valutare lato chiamante.
4. **`yarn report` fase 0b e prezzi** (problemi 5 e 6). Serve che l'utente fornisca i prezzi Mistral:
   - STT realtime, per minuto;
   - `mistral-small-2603`, per milione di token in ingresso e in uscita;
   - TTS, per carattere o per minuto.
5. **Default del codice:** portare `targetStreamingDelayMs` a 160 e `endSettleMs` a 50 dopo un secondo run di conferma.
6. **Multilingua** (fuori dalla fase 0b, prompt già consegnato all'orchestrazione):
   - trascrizione senza lingua fissa, verificata con `yarn preflight` su un prompt inglese senza peggiorare l'italiano;
   - risposta nella lingua del cliente;
   - scelta della voce da parte dell'utente: Lorenzo per tutte le lingue, oppure una voce per lingua riaprendo la connessione TTS fra una risposta e l'altra;
   - frasi fisse per lingua.
7. **Allineamento con Studio** (problema 7): decidere se la configurazione di riferimento è il `config.yaml` o l'agente di Studio. Il motore a cascata non legge gli agenti di Studio, quindi le impostazioni andrebbero copiate.
8. **Voce femminile** (opzionale): Margaret esiste per `voxtral-mini-tts-3` [M, schermata Studio]. Va verificata con `yarn preflight` e la qualità in italiano valutata al telefono.

## 7. Regole da mantenere

- **Segreti** solo come variabili d'ambiente: `MISTRAL_API_KEY` (chiave di un utente; le chiavi di service account ricevono 403 sulle sessioni vocali), `TCX_AGENT_APP_SECRET`, `TCX_BOT_APP_SECRET`.
- **Testi:** trascrizioni mai in chiaro nei log (`maskText`).
- **Motore managed e logica di misura** (AgentCallMeter, VAD, soglie): non si cambiano.
- **Un solo agente per Client ID `aiagent`.** Sul server la sessione tmux non esiste più: ogni `docker exec` apre una shell a sé, quindi va verificato che il vecchio agente sia fermo prima di avviarne un altro.
- **Host:** il bot deve girare su un host che non va in sospensione.
- **Conferme:** chiedere conferma prima di run fatturati, push e modifiche fuori da `examples/mistral-voice` e `docs/`.
- **Commit:** prima di ogni commit `yarn build && yarn lint && yarn test`. I test vanno lanciati da PowerShell su Windows (da Git Bash Vitest fallisce).
- **Risultati:** distinguere sempre [M] e [D].

## 8. Commit della fase 0b (branch `claude/phase-0b-cascade`, non pushati)

| Commit | Contenuto |
| --- | --- |
| `383ebf3` | VoiceEngine e motore a cascata |
| `e0b3fb4` | `yarn preflight`: controllo degli endpoint senza PBX |
| `fd68f0b` | Audio trascritto misurato dai byte inviati |
| `576c972` | Soglia locale per le interruzioni, istogramma dei livelli del chiamante |
| `b02e30c` | Pausa e conferma sulle interruzioni; risposte anticipate tenute se cambia solo la punteggiatura |
| `f621401` | Parole dopo un turno vuoto, limiti di pausa, `stt_trace` |
| `432fe48` | Prompt: niente trasferimenti né cambi di voce |
| `575f253` | Data nel prompt, `termina_chiamata`, chiusura per silenzio |
| `ae95e86` | Chiusura per silenzio dopo 10 + 10 s |

I dati grezzi sono nei JSONL in `examples/mistral-voice/results/`. Gli `agent-*` sono sul server e in copia sul PC; i `bot-*` sono sul PC.
