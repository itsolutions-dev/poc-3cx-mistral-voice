# Risultati del prototipo 3CX ↔ Mistral Voice

> File generato da `yarn report` (examples/mistral-voice) il 2026-12-02T14:38:15.212Z.
> Non modificare a mano le tabelle: rigenerarle dai file JSONL. Le conclusioni vanno nella sezione finale.

Fonti: 1 file JSONL, 4 eventi (bench_result: 3; host_info: 1).

## Host di misura

| Processo | CPU | Core logici | RAM | Sistema | Node |
|---|---|---|---|---|---|
| bench | Intel(R) Xeon(R) Processor @ 2.10GHz | 4 | 16087 MB | linux 6.18.44-fc-v1098 | v22.23.5 |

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

_Nessuna esecuzione registrata._ Eseguire `yarn loadtest --scenario concurrency --calls 5|10|20`.

## 2. Latenza fine frase del cliente → primo audio dell'agente

| Punto di misura | Risultato |
|---|---|
| End-to-end, lato bot (fine prompt consegnato al PBX → primo audio dell'agente ricevuto dal PBX) | n=0 |
| Ponte + Mistral, lato agente (fine parlato del chiamante secondo il VAD → primo frame non silenzioso consegnato a 3CX) | n=0 |

## 3. Interruzioni (obiettivo: 20 prove)

| Punto di misura | Prove | Agente zittito entro la finestra | Tempo fino al silenzio dell'agente | Barge-in → cambio di stato Mistral |
|---|---|---|---|---|
| Lato bot (quello che sente il chiamante) | 0 | 0 | n=0 | — |
| Lato agente (in uscita dal ponte) | 0 | 0 | n=0 | n=0 |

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
| Sessioni avviate durante i test di carico | — |
| ...creazione sessione | n=0 |
| ...join WebRTC | n=0 |

## Benchmark offline del percorso audio del ponte

| Chiamate simulate | Durata | CPU media / max (% di un core) | RSS max | Ritardo event loop p99 max | Ritardo dei cicli a 20 ms (p99) |
|---|---|---|---|---|---|
| 5 | 30 s | 5.4 / 14.9 | 88 MB | 13.0 ms | 1.2 ms |
| 10 | 30 s | 7.4 / 23.3 | 95 MB | 12.1 ms | 2.7 ms |
| 20 | 30 s | 12.8 / 30.4 | 116 MB | 16.7 ms | 5.5 ms |

## Conclusioni

_Da compilare dopo l'esecuzione delle misure._
