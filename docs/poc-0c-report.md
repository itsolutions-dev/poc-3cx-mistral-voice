# Fase 0c: multilingua nel motore a cascata

Report per la chat di orchestrazione, 5 dicembre 2026.
Repo `itsolutions-dev/poc-3cx-mistral-voice`, branch `claude/phase-0c-multilingual` (da `e7ad9ef`), cartella `examples/mistral-voice`.
Legenda: **[M]** misurato, **[D]** dedotto.

> **Stato:** codice, test e preflight fatti; telefonate da fare (scaletta in Appendice A).

Decisioni già prese, non rimesse in discussione:
- solo `engine: cascade`, server `eu`, configurazione da `config.yaml`;
- ritardo di trascrizione 160 ms, attesa a fine turno 50 ms;
- una voce per lingua (`cascade.tts.voices`), cambio fra una risposta e l'altra, benvenuto sempre in italiano.

Decisioni dell'utente in questa sessione (5 dicembre):
- `take_message` minima, spenta di default, con evento che riporta solo lingua stimata e lunghezza di ogni argomento;
- la voce segue una sola «lingua della conversazione», decisa con isteresi sui turni del cliente, che impone anche la lingua al modello.

## In breve

PREFLIGHT_SUMMARY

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

CALLS

## 6. Costo speso

COST

## 7. Raccomandazione per il prodotto (F2)

RECOMMENDATION

## 8. Modifiche al codice

CHANGES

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

Dopo ogni telefonata: annotare l'ora; le registrazioni 3CX vanno in `examples/mistral-voice/recordings/`.
