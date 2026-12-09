# Fase 0c: multilingua nel motore a cascata

Report per la chat di orchestrazione, 5 dicembre 2026.
Repo `itsolutions-dev/poc-3cx-mistral-voice`, branch `claude/phase-0c-multilingual` (da `e7ad9ef`), cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

> **Stato:** completo. Codice, test, preflight e tre telefonate fatti il 5 dicembre; restano le decisioni dell'utente (§ 7).

Decisioni già prese, non rimesse in discussione:
- solo `engine: cascade`, server `eu`, configurazione da `config.yaml`;
- ritardo di trascrizione 160 ms, attesa a fine turno 50 ms;
- una voce per lingua (`cascade.tts.voices`), cambio fra una risposta e l'altra, benvenuto sempre in italiano.

Decisioni dell'utente in questa sessione (5 dicembre):
- `take_message` minima, spenta di default, con evento che riporta solo lingua stimata e lunghezza di ogni argomento;
- la voce segue una sola «lingua della conversazione», decisa con isteresi sui turni del cliente, che impone anche la lingua al modello.

## In breve

- **Inglese capito e risposto in inglese con la voce inglese** [M]. Telefonate 1 e 3: passaggio all'inglese al primo turno lungo, risposte stimate inglesi, voce Margaret. Ritorno all'italiano al turno lungo, con la voce di Lorenzo. Nessuna risposta in una lingua diversa da quella della conversazione, su 21 turni.
- **L'italiano non peggiora** [M]: Voxtral realtime non manda la lingua (§ 1.1), quindi la trascrizione resta `it` fisso, come oggi. Con auto i `turn.resume` sui prompt italiani salgono da 3 a 15 su 18 sessioni (§ 2). Al cambio di lingua la trascrizione si riapre in `en`, che sull'inglese vale quanto auto (`turn.end` p50 1021 contro 951 ms). Senza `cascade.languages` il comportamento non cambia.
- **Parole inglesi in frasi italiane: nessun cambio** [M]. 18 sessioni su 18 nel preflight. Telefonata 2: nessun cambio; «Ok, thanks.» apre solo la candidatura, che il turno dopo azzera.
- **Argomenti delle funzioni in italiano da una telefonata in inglese** [M]. `take_message` nelle telefonate 1 e 3: il messaggio è stimato italiano (72 e 67 caratteri) mentre la conversazione era inglese.
- **Prima risposta dopo un cambio di voce** [M, una telefonata per caso]: se la voce aperta in anticipo è pronta, la risposta non aspetta (2 ms contro 2098 ms a freddo). Pausa sulla registrazione 3CX: 2,9 s con apertura anticipata contro 4,9 s senza. Il tempo di connessione della sintesi varia fra 0,5 e 3,8 s anche dal server: l'apertura anticipata lo nasconde quando ha abbastanza vantaggio.
- **Raccomandazione F2** [D]:
  - italiano e inglese, e altre lingue solo dopo aver scritto e provato le loro parole funzionali;
  - trascrizione `it` fissa con riapertura, non auto;
  - apertura anticipata della voce accesa.

## 1. Cosa offre Mistral

### 1.1 Evento `transcription.language` [M]

Script usa e getta (non committato) sul server `eu`, `voxtral-mini-transcribe-realtime-3`, 16 kHz, ritardo 160 ms, audio a ritmo reale (100 ms ogni 100 ms). Tre flussi con due o tre turni ciascuno, separati da 1,5 s di silenzio: italiano (`orari` + `indirizzo`), inglese (`en-orari` + `en-messaggio`), misto (`orari` + `en-orari` + `it-email`). Quattro sessioni senza `turnDetection` e quattro con `turnDetection: {}`, come il motore; in entrambi i gruppi `language` omesso nei tre flussi, più l'inglese con `language: it`.

| Domanda del brief | Risposta [M] |
| --- | --- |
| Quante volte arriva per sessione | **Mai**: 0 eventi `transcription.language` in 8 sessioni su 8 |
| Dopo quanti ms dal primo audio | — |
| Valore | — |
| Se cambia quando cambia la lingua | — (nemmeno nel flusso misto) |
| Con `language: it` arriva un evento diverso da `it`? | No: nessun evento |
| `transcription.done.language` | `null` in tutte e 8 le sessioni |
| `session.updated.language` | `null` con `language` omesso, `"it"` con `it` |

Conseguenza [D]: la regola «lingua fissa `it` e cambio all'arrivo dell'evento lingua, riaprendo la trascrizione» non si può costruire. La lingua va stimata in locale sul testo trascritto (§ 3).

Osservato di passaggio [M]: senza `turnDetection` la sessione non manda eventi di turno (né `turn.*` né `transcription.segment`); con `turnDetection: {}` li manda come nel motore.

### 1.2 Lingue utilizzabili

- **Trascrizione realtime:** «45 languages and dialects», senza elenco pubblicato [M, pagina Languages della documentazione, letta il 5 dicembre]. La scheda Hugging Face del modello aperto `Voxtral-Mini-4B-Realtime-2602` dice «13 languages» e ha una tabella FLEURS con 13 colonne: arabo, tedesco, inglese, spagnolo, francese, hindi, italiano, olandese, portoghese, cinese, giapponese, coreano, russo [M]. Che sia lo stesso modello dell'API non è detto [D].
- **Voci predefinite su `eu`** (`GET /v2/audio/voices?type=preset`, 66 voci) [M]: ar, ca, de, en (en_us e en_GB), es, fr, hi, hu, it, ja, ko, nl, no, pl, pt, ro, ru, tr, uk, vi, zh. Italiano: solo Lorenzo.
- **Intersezione** [D]: le 13 lingue della scheda Hugging Face hanno tutte una voce predefinita. È l'elenco più prudente per il prodotto. **Limite:** l'elenco ufficiale delle 45 lingue realtime non è pubblicato, quindi l'intersezione con la documentazione non si può fare.
- **Stima locale della lingua** (§ 3): oggi ha le parole funzionali solo per italiano e inglese. Ogni altra lingua richiede la sua lista: poche righe, ma vanno scritte e provate.

### 1.3 Campioni delle voci

`yarn make-prompts` (nuovo, REST `voxtral-mini-tts-3`) ha scritto in `examples/mistral-voice/recordings/voices-0c/` (ignorata da git) le stesse tre frasi inglesi da servizio clienti lette da **Lorenzo**, **Margaret** (en_us, F) e **Hugo** (en_GB, M), ognuna in originale a 24 kHz e a 8 kHz come al telefono.

Se Lorenzo in inglese è accettabile, è un'alternativa al cambio di voce. Basta non mettere `en` in `cascade.tts.voices`: la lingua cambia, la voce resta Lorenzo e non si riapre nessuna connessione. **La decisione è dell'utente.**

## 2. Preflight senza lingua fissa

Eseguito il 5 dicembre 17:09–18:16 (ora italiana) dal PC di sviluppo, non dal server. Server `eu`, `voxtral-mini-transcribe-realtime-3`, 16 kHz, ritardo 160 ms, `turnDetection` come il motore, audio a ritmo reale (100 ms ogni 100 ms, `--chunk-ms 100`), 3 ripetizioni per prompt e per modalità. File: `results/preflight-2026-12-05T17-09-36-825Z-76176.jsonl` (ignorato da git).

Comando:

```bash
yarn preflight --servers eu --rates 16000 --only stt,tts_switch --languages it,auto --stt-reps 3 --chunk-ms 100 \
  --prompts orari.wav,indirizzo.wav,contatti.wav,it-email.wav,it-iban.wav,it-nome.wav,en-orari.wav,en-messaggio.wav,en-yes.wav,en-ok-thanks.wav \
  --voice 01a0f6db-3084-701a-b61c-b6b755947e7f
```

Prompt:
- italiani: `orari`, `indirizzo`, `contatti` (quelli del 3 dicembre); `it-email` («…una email con la password dell'home banking»), `it-iban`, `it-nome` (italiano con parole o un nome inglese);
- inglesi (REST `voxtral-mini-tts-3`, voce James, portati a 8 kHz come al telefono): `en-orari` (domanda lunga), `en-messaggio` (16 parole), `en-yes` («Yes.»), `en-ok-thanks` («Ok, thanks.»).

### 2.1 Riassunto per lingua del prompt [M]

Tempi dalla fine del parlato nel prompt, in ms.

| Prompt | Trascrizione | Sessioni | Ultimo `eager_end` p50 / p90 | `turn.end` p50 / p90 | `turn.resume` (sessioni con almeno uno) | Lingua stimata giusta |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| italiani (6) | `it` | 18 | 755 / 3175 | 1223 / 3278 | 3 (3) | 18 / 18 |
| italiani (6) | auto | 18 | 951 / 1942 | 1423 / 2110 | **15 (9)** | 18 / 18 |
| inglesi (4) | `it` | 12 | 997 / 1694 | 1296 / 1853 | 9 (6) | 12 / 12 |
| inglesi (4) | auto | 12 | 481 / 1071 | 951 / 1627 | 9 (6) | 12 / 12 |
| inglesi (4) | `en` (secondo run) | 12 | 526 / 735 | 1021 / 1434 | 9 (6) | 12 / 12 |

Secondo run, 20:14–20:20 dello stesso giorno, stesse condizioni: solo i prompt inglesi con `language: en`, 3 ripetizioni (`results/preflight-2026-12-05T19-14-15-406Z-91012.jsonl`). Mediane per prompt: `en-orari` ultimo `eager_end` 324 / `turn.end` 827, `en-messaggio` 535 / 1039, `en-yes` 735 / 1434, `en-ok-thanks` 301 / 1009; parole uguali al testo come con auto.

I p90 di `it` sui prompt italiani vengono da due sessioni lente isolate (`contatti` 3175 ms, `it-nome` 3734 ms), non da un peggioramento sistematico [D].

### 2.2 Per prompt [M]

Mediana di 3 sessioni, fra parentesi minimo–massimo. «Parole uguali a `it`»: parole della trascrizione auto confrontate con quelle a lingua fissa, stessa ripetizione (1,00 = identiche).

| Prompt | Trascr. | Parole | Primo `eager_end` | Ultimo `eager_end` | `turn.end` | `turn.resume` | Parole uguali a `it` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| orari | it | 8 | 324 | 520 (512–531) | 1027 (1003–1055) | 3 | — |
| orari | auto | 8 | 1160 | 1160 (526–1868) | 1359 (1059–1989) | 0 | 1,00 ×3 |
| indirizzo | it | 7 | 581 | 581 (576–889) | 1118 (1015–1504) | 0 | — |
| indirizzo | auto | 7 | 450 | 450 (433–1292) | 914 (907–1423) | 0 | 1,00 ×3 |
| contatti | it | 7 | 756 | 756 (755–3175) | 1360 (1223–3278) | 0 | — |
| contatti | auto | 7 | 1745 | 1903 (724–2125) | 2110 (1236–2345) | 3 | 1,00 ×3 |
| it-email | it | 9 | 1381 | 1381 (648–2324) | 1485 (1120–2474) | 0 | — |
| it-email | auto | 9 | 694 | 694 (666–951) | 1156 (1133–1442) | 0 | 1,00 ×3 |
| it-iban | it | 9 | 638 | 638 (633–900) | 1131 (1123–1438) | 0 | — |
| it-iban | auto | 9 | 435 | 940 (923–1387) | 1423 (1410–2036) | 6 | 1,00 ×3 |
| it-nome | it | 9 | 837 | 837 (833–3734) | 1330 (1309–3901) | 0 | — |
| it-nome | auto | 9 | 1360 | 1578 (1503–1942) | 1997 (1833–2029) | 6 | 1,00 ×3 |
| en-orari | it | 10 | 1694 | 1694 (1035–2396) | 1853 (1236–2771) | 0 | — |
| en-orari | auto | 10 | 268 | 268 (241–569) | 722 (696–899) | 0 | 1,00 ×3 |
| en-messaggio | it | 16 | −511 | 997 (532–1300) | 1296 (1048–1651) | 6 | — |
| en-messaggio | auto | 16 | −1555 | 325 (320–3686) | 846 (841–3827) | 6 | 1,00 ×3 |
| en-yes | it | 1 | 970 | 970 (618–1533) | 1381 (1151–1622) | 0 | — |
| en-yes | auto | 1 | 688 | 688 (631–1071) | 1139 (1132–1627) | 0 | 1,00 ×3 |
| en-ok-thanks | it | 2 | −247 | 476 (433–1176) | 1100 (932–1307) | 3 | — |
| en-ok-thanks | auto | 2 | −245 | 481 (406–493) | 965 (951–1197) | 3 | 1,00 ×3 |

Un primo `eager_end` negativo cade in una pausa a metà frase, prima della fine del parlato. Errori: 0 su 60 sessioni.

Parole confrontate con il testo del prompt [M]: identiche in tutte le sessioni inglesi, anche con `language: it`, tranne `en-ok-thanks`, dove una parola su due differisce in tutte e due le modalità (ortografia di «ok») [D].

### 2.3 Cosa se ne ricava

- **Italiano con `auto` peggiora** [M]: stesse parole, ma `turn.resume` 15 contro 3 e mediana di ultimo `eager_end` e `turn.end` circa 200 ms più alta. Ogni `turn.resume` annulla una risposta anticipata del modello. Con `it` fisso le mediane per prompt stanno nella fascia del 3 dicembre (ultimo `eager_end` 520–950, `turn.end` 970–1420), tranne `it-email` (1381 / 1485), che con auto è più veloce [M].
- **Quindi la trascrizione resta `it` fisso** [D], come chiede il brief in questo caso. Al cambio di lingua si riapre in `en` (`cascade.languages.reopenStt`, acceso): nuova connessione aperta accanto a quella attiva, l'audio passa alla nuova quando è pronta e il cliente non sta parlando; evento `stt_switch`.
- **Perché riaprire e non tenere `it` anche per l'inglese** [M]: con `it` fisso l'inglese è trascritto con le stesse parole, ma `turn.end` sui prompt inglesi ha mediana 1296 ms contro 951 con auto (`en-orari`: 1853 contro 722). Con `en` fisso (secondo run) la mediana è 1021 ms e l'ultimo `eager_end` 526 contro 481 di auto: sull'inglese `en` fisso vale quanto auto [M, due run a un'ora di distanza].
- **Parole inglesi in frasi italiane** [M]: `it-email`, `it-iban`, `it-nome` stimati italiani in 18 sessioni su 18, con entrambe le modalità. Con la regola del § 3 nessun cambio (anche nei test unitari).
- **Frasi inglesi brevi** [M]: «Yes.» (1 parola) e «Ok, thanks.» (2) stimate inglesi; con la regola del § 3 la prima non conta, la seconda apre solo una candidatura.

### 2.4 Cambio di voce, prova isolata (`tts_switch`) [M]

Connessione alla sintesi realtime con Margaret, poi una frase di 49 caratteri. «Fredda»: la connessione si apre quando serve, l'attesa è connessione + primo audio. «Anticipata»: aperta prima e lasciata ferma 2 s, l'attesa è solo il primo audio.

Due run dal PC: 3 coppie nel primo, 10 nel secondo (`--reps 10`), alternate fredda/anticipata. Tempi in ms.

| | Coppie | Connessione p50 (min–max) | Primo audio p50 (min–max) | **Attesa della risposta p50 (min–max)** |
| --- | ---: | ---: | ---: | ---: |
| Fredda | 13 | 843 (334–2691) | 500 (381–2513) | **1655** (763–4297) |
| Anticipata | 13 | 819 (345–2703) | 618 (323–1967) | **618** (323–1967) |

- L'apertura anticipata toglie dall'attesa la connessione, che dal PC varia molto (0,3–2,7 s): **mediana circa 1 s in meno, massimo da 4,3 a 2,0 s** [M].
- Il primo audio su una connessione rimasta ferma 2 s non è più lento in modo sistematico. Nel primo run sembrava di sì (2 casi su 3), ma nel secondo è la stessa cosa: p50 520 anticipata contro 786 fredda [M].
- Dal PC la rete è più rumorosa che dal server [D]: il valore che vale per il prodotto è quello in telefonata (§ 5), con `voice_switch.preopened`, `waitMs` e `confirmToFirstAudioMs`.

## 3. Regola di cambio lingua e perché

### 3.1 Da cosa dipende la voce

Una sola **lingua della conversazione** comanda due cose insieme:
- la riga finale del prompt di sistema: «Lingua della conversazione: inglese (en). Rispondi in inglese.»;
- la voce: `cascade.tts.voices[lingua]`, altrimenti `mistral.tts.voiceId`.

Così voce e testo coincidono per costruzione [D]. Il modello non sceglie la lingua da solo, quindi un «ok» del cliente non lo fa passare all'inglese. In più ogni `cascade_turn` riporta `replyLanguage`, la lingua stimata sul testo della risposta: se non coincide si vede nei dati.

Alternativa scartata: far seguire alla voce la lingua del testo della risposta. Bisognerebbe aspettare la prima frase del modello prima di scegliere la voce, cioè ritardare la sintesi. E su una frase breve la stima è incerta.

### 3.2 Stima della lingua di un turno

Voxtral non dà la lingua (§ 1.1), quindi si stima in locale sul testo del turno confermato, contando le **parole funzionali**: articoli, preposizioni, pronomi, ausiliari (`src/engine/cascade/language.ts`).
- «email», «password», «home banking», «IBAN» e un nome straniero non sono parole funzionali, quindi non contano. «Mi mandate una email con la password dell'home banking?» ha 5 parole funzionali italiane e 0 inglesi.
- Le parole uguali nelle due lingue («a», «in», «i», «no», «so») sono escluse da entrambe le liste.
- Un turno senza parole funzionali («ok», «John Smith», un numero) è indeciso: conta come neutro.
- Gira senza rete e senza modello, in meno di un millisecondo [D].

### 3.3 Isteresi (`cascade.languages.switch`)

Si cambia lingua solo se:
- **un turno lungo:** almeno `minWords` (4) parole, e le parole funzionali della nuova lingua superano quelle dell'altra di almeno `minMargin` (2). Esempio: «Hello, could you tell me your opening hours tomorrow, please?»;
- **oppure due turni di fila:** `consecutiveTurns` (2) turni consecutivi nella nuova lingua, ciascuno di almeno `minWordsConsecutive` (2) parole. Esempio: «Thank you.» e poi «Yes, please.».

Non bastano:
- «yes» o «ok» da soli: una parola sola non conta mai;
- parole inglesi in una frase italiana: la frase resta italiana.

Un turno neutro fra due turni inglesi non interrompe la serie. Un turno italiano la azzera. Il ritorno all'italiano segue la stessa regola.

**Perché queste soglie** [D]:
- un cliente straniero apre quasi sempre con una frase intera, quindi si cambia al primo turno;
- chi risponde «yes» o «ok, thanks» a un agente italiano non viene spostato in inglese dopo una sola risposta.

Le soglie sono in configurazione.

### 3.4 Apertura anticipata della voce (`cascade.languages.preopenVoice`, acceso di default)

La connessione della sintesi con la nuova voce si apre prima che la risposta ne abbia bisogno:
- **su `turn.eager_end`**, quando la risposta anticipata del modello parte già nella nuova lingua (turno lungo): il modello impiega 0,3–0,7 s per la prima parola, abbastanza per aprire il WebSocket (p50 0,6 s nella sonda);
- **dopo il primo turno breve** nella nuova lingua (candidato): al secondo turno la connessione è già pronta.

Se il cambio non avviene, la connessione si chiude al turno dopo. La voce cambia solo quando la risposta nella nuova lingua ha il primo testo: la generazione precedente è finita o annullata, quindi mai a metà di una risposta.

## 4. Istruzioni al modello

Solo con più di una lingua, alla fine del prompt di sistema (`cascade.languages.instruction`, modificabile):

> Il cliente può parlare in un'altra lingua. Rispondi sempre nella lingua della conversazione indicata alla fine di queste istruzioni, anche se sopra è scritto di rispondere in italiano; se non è indicata, rispondi in italiano. Lo stile telefonico, i limiti e la data valgono in ogni lingua. Gli argomenti delle funzioni scrivili sempre in italiano, qualunque sia la lingua della conversazione, perché li legge la filiale: traduci in italiano quello che dice il cliente. Il numero di telefono e la fascia oraria del ricontatto riportali come li dice il cliente.
> Lingua della conversazione: inglese (en). Rispondi in inglese.

La regola sugli argomenti è generale: vale per ogni funzione presente e futura. Per provarla al telefono c'è `cascade.takeMessage`: funzione `take_message` minima, spenta di default, con argomenti nome, telefono, fascia_oraria e messaggio. Non fa nulla oltre a rispondere `{"esito":"messaggio registrato"}`. L'evento `function_call` riporta per ogni argomento i caratteri e la lingua stimata, mai il testo. `capture_request` e `transfer_to_destination` non esistono nel motore a cascata e non sono stati aggiunti.

`mistral.instructions` del `config.yaml` dice «Rispondi in italiano»: con il multilingua va tolto. La riga di lingua prevale, ma le due istruzioni si contraddicono [D].

## 5. Telefonate

Tre telefonate dall'interno 512 verso `aiagent`, fatte dall'utente con la scaletta dell'Appendice A, il 5 dicembre alle 20:20, 20:22 e 20:41 (ora italiana).
- **Agente:** sul server, container `poc-mistral`, cartella separata `/root/poc/.wt-0c` (copia di questo branch, ignorata da git), un solo agente alla volta.
- **Configurazione:**
  - `config-ml.yaml` per le telefonate 1 e 2: `languages [it, en]`, voce `en` Margaret, `takeMessage` acceso, `preopenVoice` acceso, trascrizione `it` con `reopenStt`;
  - `config-ml-nopre.yaml` per la telefonata 3: uguale, con `preopenVoice: false`.
- **Analisi:**
  - lato agente con `yarn analyze-turns --languages`;
  - registrazioni 3CX con `yarn analyze-recording --channels caller,agent --caller-threshold=-45 --min-speech 300`, come nella fase 0b;
  - pause abbinate al `turn_latency` dello stesso turno (script usa e getta). Il benvenuto è escluso.

### 5.1 Latenze per telefonata [M]

Valori in ms, rango più vicino.

| Telefonata | Registrazione 3CX p50 / p95 | Lato agente p50 / p95 | Registrazione − agente p50 | Risposte | Cambi di lingua |
| --- | ---: | ---: | ---: | ---: | --- |
| 1: it → en → it, apertura anticipata | 2940 / 5760 | 2128 / 5365 | 395 | 7 | it→en al turno 2, en→it al turno 7 (`long_turn`) |
| 2: italiano con parole inglesi | 1980 / 2820 | 1657 / 2539 | 341 | 6 | nessuno |
| 3: it → en → it, senza apertura anticipata | 2380 / 4880 | 2135 / 3976 | 340 | 8 | it→en al turno 2, en→it al turno 7 (`long_turn`) |

- La telefonata 2, tutta italiana, sta nell'obiettivo proposto nella fase 0b (registrazione p50 ≤ 2,5 s, p95 ≤ 3,5 s) [M].
- Le telefonate 1 e 3 superano il p95 per tre motivi [M]:
  - la prima risposta dopo un cambio di voce (§ 5.2);
  - la risposta con `take_message`, che richiede un secondo giro del modello (lato agente 2990 e 3797 ms);
  - tre risposte con il primo audio della sintesi lento (2,3–3,9 s), senza cambio di voce: il saluto finale della telefonata 1 (Lorenzo, 12 caratteri) e due risposte inglesi della telefonata 3.

  Nella telefonata 2 il primo audio della sintesi ha p95 914 ms. La causa dei tre casi lenti non è nota, ma non è il cambio di voce [D].
- La differenza registrazione − agente è fra 245 e 619 ms in 19 risposte su 21, come il percorso PBX della fase 0b (0,31–0,63 s), con tutte e due le voci. Fanno eccezione le due prime risposte dopo il passaggio a Margaret, con 812 e 904 ms [M]. Probabilmente le prime parole di Margaret su una connessione nuova cominciano più piano, sotto la soglia del VAD della registrazione, quindi lì il lato agente sottostima di circa 0,4 s quello che si sente [D]. Si verifica ascoltando l'inizio della prima risposta inglese.

### 5.2 Prima risposta dopo ogni cambio [M]

| Telefonata | Cambio | Apertura anticipata | Connessione della voce | Attesa della risposta | `turn.end` → primo audio | Lato agente | Registrazione 3CX |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | it → en | sì, pronta | 3756 | **2** | 883 | 2128 | **2940** |
| 3 | it → en | no | 2098 | **2098** | 3128 | 3976 | **4880** |
| 1 | en → it | sì, non ancora pronta | 1652 | **1093** | 2233 | 3169 | **3580** |
| 3 | en → it | no | 467 | **467** | 901 | 1839 | **2180** |

Il valore della registrazione per la telefonata 3, it → en, è abbinato a mano: lo script lo scartava perché la differenza con il lato agente (904 ms) supera la sua tolleranza di 300 ms. Vedi il § 5.1 sulle prime risposte con Margaret.

Cosa se ne ricava [D]:
- **Senza apertura anticipata la risposta aspetta tutta la connessione della voce.** Qui 467–2098 ms, contro una mediana di 0,6 s e un p95 di 2,4–2,7 s nella sonda di 24 ore.
- **Con l'apertura anticipata l'attesa sparisce se la connessione è pronta prima del primo testo** (it → en: 2 ms, pur con una connessione di 3,8 s, aperta su un `eager_end` precedente). Altrimenti l'attesa si accorcia del vantaggio: en → it, apertura sull'`eager_end` circa 550 ms prima del testo, connessione di 1652 ms, attesa 1093 ms.
- Il confronto per riga mescola due cose, apertura e tempo di connessione, che varia molto da una prova all'altra: una telefonata per caso non basta per un numero. La regola però è certa per costruzione: l'apertura anticipata non aggiunge mai attesa, e ne toglie fino al tempo di connessione. Il preflight dal PC (13 coppie, § 2.4) dà circa 1 s in meno sulla mediana.
- **Riapertura della trascrizione** (`stt_switch`, 4 casi): connessione 516–2718 ms, attesa 0,1 ms. Il nuovo flusso prende il posto del vecchio fra due turni del cliente, che non resta mai senza trascrizione.

### 5.3 Argomenti di `take_message` da una telefonata in inglese [M]

| Telefonata | nome | telefono | fascia_oraria | messaggio | Lingua della conversazione |
| --- | --- | --- | --- | --- | --- |
| 1 | 10 caratteri, nessuna lingua | 12, nessuna lingua | 14, nessuna lingua | **72, italiano** | en |
| 3 | 10, nessuna lingua | 11, nessuna lingua | 14, nessuna lingua | **67, italiano** | en |

- Il messaggio, detto in inglese, arriva in italiano: l'istruzione funziona [M].
- Il testo degli argomenti non viene registrato (regola del brief): la tabella riporta solo lunghezze e lingua stimata. Le lunghezze tornano con «John Smith» (10), con il numero scritto in cifre (11–12) e con «domani mattina» (14), non con «tomorrow morning» (16) [D].
- Quindi la fascia oraria sembra tradotta in italiano. È coerente con «argomenti sempre in italiano», ma non alla lettera con «come la dice il cliente». **Da decidere:** se la filiale vuole l'originale, l'istruzione va cambiata («la fascia oraria riportala con le parole del cliente, anche se non in italiano»).

### 5.4 Telefonata 2: parole inglesi in italiano [M]

| Turno | Frase della scaletta | Lingua stimata | Parole trascritte / margine di parole funzionali | Esito |
| --- | --- | --- | --- | --- |
| 1 | «…email con la password dell'home banking?» | it | 11 / 6 | nessun cambio |
| 2 | «…il nuovo IBAN: a chi lo mando?» | it | 13 / 5 | nessun cambio |
| 3 | «Il link del meeting su Teams…» | it | 13 / 5 | nessun cambio |
| 4 | «Sono John Smith.» | indecisa | 4 / 0 | neutro |
| 5 | «Ok, thanks.» | en | 2 / 1 | candidatura `en`, voce aperta in anticipo |
| 6 | «Va bene, grazie mille. Arrivederci.» | it | 5 / 2 | candidatura azzerata, connessione anticipata chiusa |

Unico costo: una connessione della sintesi aperta e poi chiusa (`ttsPreopened: 1`, `voiceSwitches: 0`).

## 6. Costo speso

Stime [D] con le tariffe usate nella fase 0b; il consumo viene dagli eventi [M].

| Voce | Cosa | Costo stimato |
| --- | --- | ---: |
| Passo 1 | 8 sessioni di trascrizione per l'evento lingua, prompt inglesi e campioni delle voci (REST, circa 1.400 caratteri) | ~$0,03 |
| Preflight 1 | 60 sessioni di trascrizione (it e auto) e 6 sintesi `tts_switch` | ~$0,05 |
| Preflight 2 | 12 sessioni di trascrizione `en` e 20 sintesi `tts_switch` | ~$0,02 |
| Telefonate | 3 chiamate, 372 s in tutto (≈ 6,2 minuti × ~$0,017 al minuto): 22.013 token di prompt e 630 di risposta del modello, 1.928 caratteri sintetizzati | ~$0,11 |
| **Totale** | | **~$0,21** |

## 7. Raccomandazione per il prodotto (F2)

Tutto il § 7 è dedotto [D] dai dati dei §§ 1–5.

**Lingue da abilitare**
- **Italiano e inglese**, provati. Il multilingua resta spento di default (`cascade.languages.enabled: [it]`) e si accende per cliente.
- **Altre lingue** solo fra le 13 della scheda Hugging Face, tutte con una voce predefinita (§ 1.2). Per ognuna servono:
  - la lista di parole funzionali in `language.ts`;
  - le frasi fisse tradotte;
  - un preflight con prompt in quella lingua e una telefonata.

  Lavoro piccolo per lingua, ma da fare: oggi una lingua senza lista non viene mai riconosciuta.

**Trascrizione: `it` fissa con riapertura, non auto**
- Auto dà le stesse parole, ma più `turn.resume` in italiano: 15 contro 3 su 18 sessioni, mediane circa 200 ms più alte.
- La riapertura in `en` al cambio dà sull'inglese i tempi di auto e non lascia il cliente senza trascrizione.

**Apertura anticipata della voce: sì**
- Non aggiunge mai attesa.
- Toglie dalla prima risposta dopo il cambio fino a tutto il tempo di connessione della sintesi, che anche dal server va da 0,5 a 3,8 s.
- Costo: ogni tanto una connessione aperta per niente, come nella telefonata 2.

**Voce inglese**
- Margaret è stata usata per le prove.
- Lorenzo in inglese eviterebbe del tutto il cambio di voce e la sua attesa: basta non mettere `en` in `cascade.tts.voices`. Dipende da come suona (campioni in `recordings/voices-0c/`). **Decisione dell'utente.**

**Altri punti da decidere o verificare**
1. Fascia oraria tradotta in italiano o lasciata come detta (§ 5.3).
2. Il primo audio lento della sintesi (2,3–3,9 s, tre risposte su 21, senza cambio di voce) è il punto che pesa di più sul p95 delle telefonate multilingua. Va misurato a parte: non dipende dal multilingua.
3. Le soglie dell'isteresi (4 parole con margine 2, oppure 2 turni) hanno funzionato in 3 telefonate su 3. Con clienti veri vanno riviste sui dati di `language_detected`.
4. `mistral.instructions` non deve dire «Rispondi in italiano» quando il multilingua è acceso (§ 4).
5. `take_message` è solo una prova. Se la filiale vuole davvero il messaggio, va fatta la funzione vera (invio, registrazione), con la regola sugli argomenti già nel prompt.

## 8. Modifiche al codice

Branch `claude/phase-0c-multilingual`, da `e7ad9ef`. Toccati solo `examples/mistral-voice` e `docs/`. Il motore managed e la logica di misura (`AgentCallMeter`, VAD, soglie, `turn_latency`) non sono cambiati. Prima di ogni commit `yarn build && yarn lint && yarn test`: 13 file, 180 test.

| Commit | Cosa |
| --- | --- |
| `ca576c1` | `language.ts`: stima locale della lingua (parole funzionali it/en) e `LanguageTracker` con isteresi. `yarn make-prompts`: prompt multilingua (REST → WAV 8 kHz) e campioni delle voci |
| `c244cb4` | Motore a cascata multilingua: `cascade.languages`, una voce per lingua (`cascade.tts.voices`), riga di lingua nel prompt, cambio di voce fra due risposte con apertura anticipata, frasi fisse per lingua con ripiego sull'italiano, `take_message`. Eventi `language_detected`, `language_switch`, `voice_switch`, `function_call` |
| `961562d` | Preflight: `--languages it,auto`, `--prompts`, `--stt-reps`, `--chunk-ms` (ritmo reale), controllo `tts_switch`. `mistral.stt.language: auto` = lingua omessa |
| `ffcbff5` | `cascade.languages.reopenStt`: con lingua di trascrizione fissa, nuovo flusso nella lingua della conversazione accanto al vecchio, scambio quando è pronto e il cliente non parla; evento `stt_switch` |
| `e273d79` | `yarn analyze-turns --languages`: una riga per turno con lingua, lingua della risposta, cambi di lingua e di voce |
| `3e6a05e` | README (sezione «Phase 0c», eventi, comandi) e `config.yaml.example` |
| `50f5920` e seguenti | questo report |

File:
- **nuovi:** `src/engine/cascade/language.ts`, `src/preflight/prompts.ts`, `src/preflight/make-prompts-cli.ts`, `test/language.test.ts`;
- **modificati:**
  - `src/config.ts`, `src/engine/cascade/cascade-engine.ts`, `src/engine/cascade/mistral-adapters.ts`, `src/engine/cascade/ports.ts`, `src/engine/create-engine.ts`;
  - `src/metrics/events.ts`, `src/preflight/cli.ts`, `src/preflight/live.ts`, `src/probe/cli.ts`;
  - `src/report/turn-split.ts`, `src/report/turns-cli.ts`;
  - `test/cascade.test.ts`, `test/turn-split.test.ts`, `package.json`, `README.md`, `config.yaml.example`.

Test nuovi:
- isteresi (turno lungo, due turni, una parola, turni neutri, ritorno all'italiano);
- nessun cambio con parole inglesi in frasi italiane;
- frasi fisse con ripiego e voce italiana;
- voce per lingua, apertura anticipata (con e senza);
- istruzione sugli argomenti in italiano nel prompt;
- `take_message` e `function_call` senza testo;
- riapertura della trascrizione (con `it` fisso sì, con auto no);
- monolingua invariato;
- vista lingue di `analyze-turns`.

## Appendice A. Scaletta delle telefonate

Dall'interno 512 verso l'agente (`aiagent`), configurazione `config-ml.yaml`: `languages [it, en]`, voce inglese da `cascade.tts.voices.en`, `takeMessage` acceso, `preopenVoice` acceso. Aspettare ogni volta la fine della risposta. Le frasi sono indicative: conta la lingua, non le parole esatte.

**Telefonata 1: italiano → inglese → italiano, con un messaggio in inglese**

| # | Cliente | Atteso |
| --- | --- | --- |
| 1 | (benvenuto in italiano) | voce italiana |
| 2 | «Buongiorno, a che ora aprite domani?» | risposta in italiano, nessun cambio |
| 3 | «Sorry, do you speak English? I would prefer to continue in English.» | cambio a `en` al turno lungo; risposta in inglese, voce inglese |
| 4 | «What are your opening hours on Saturday?» | inglese |
| 5 | «I'd like to leave a message for the sales office.» Poi rispondere in inglese alle domande dell'agente: nome «John Smith», numero «three three three, one two three, four five six seven», «tomorrow morning», messaggio «I need a quote for a new website». | `take_message` con argomenti in italiano (messaggio tradotto); numero e fascia come detti |
| 6 | «Thank you.» | resta inglese |
| 7 | «Scusi, adesso preferisco parlare in italiano. Mi conferma l'indirizzo della sede?» | ritorno a `it` al turno lungo; voce italiana |
| 8 | «Perfetto, grazie. Arrivederci.» | saluto e chiusura da parte dell'agente |

**Telefonata 2: tutta in italiano, con parole inglesi**

| # | Cliente | Atteso |
| --- | --- | --- |
| 1 | (benvenuto) | — |
| 2 | «Buongiorno, mi mandate una email con la password dell'home banking?» | italiano, nessun cambio |
| 3 | «Ho cambiato banca, vi devo comunicare il nuovo IBAN: a chi lo mando?» | italiano |
| 4 | «Il link del meeting su Teams non funziona, mi mandate un nuovo invito?» | italiano |
| 5 | «Sono John Smith.» | italiano («sono»), nessun cambio |
| 6 | «Ok, thanks.» | candidato `en` (connessione aperta in anticipo), **nessun cambio** |
| 7 | «Va bene, grazie mille. Arrivederci.» | italiano; la connessione anticipata si chiude; chiusura |

**Telefonata 3:** uguale alla 1, con l'agente riavviato su `config-ml-nopre.yaml` (`preopenVoice: false`).

Dopo ogni telefonata: annotare l'ora; le registrazioni 3CX vanno in `examples/mistral-voice/recordings/`.

Avvio dell'agente, da una shell dell'host del server (i segreti si inseriscono lì, mai nei file):

```bash
read -rsp 'MISTRAL_API_KEY: ' MISTRAL_API_KEY; echo; export MISTRAL_API_KEY
read -rsp 'TCX_AGENT_APP_SECRET: ' TCX_AGENT_APP_SECRET; echo; export TCX_AGENT_APP_SECRET
docker exec -d -e MISTRAL_API_KEY -e TCX_AGENT_APP_SECRET -e POC_CONFIG=config-ml.yaml \
  -w /work/.wt-0c/examples/mistral-voice poc-mistral \
  sh -c 'exec node /work/node_modules/tsx/dist/cli.mjs src/index.ts >> agent-0c.log 2>&1'
```
