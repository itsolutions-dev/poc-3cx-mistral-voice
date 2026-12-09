# F2: configurazione di prova e regole del prompt

Ramo `claude/f2-defaults`, da `claude/phase-0b-cascade`. Segue `docs/poc-0b-experiments.md` (raccomandazione per i default di F2).
Legenda: **[M]** misurato, **[D]** dedotto.

> Passo 4 deciso il 9 dicembre: la configurazione A (160/50, `mistral-small-2603`) è il default del codice (sezione «Passo 4»). Le prove di B usano `config-f2.yaml`.

## Passo 1. Configurazione di prova

`config-f2.yaml`, accanto a `config.yaml` sul PC e sul server, ignorato da git come tutti i `config-*.yaml`. È una copia di `config.yaml` con il solo blocco del turno e del modello cambiato:

```yaml
cascade:
  stt:
    targetStreamingDelayMs: 80        # oggi 160
    turnDetection:
      endThreshold: 0.4               # oggi predefinita, 0,33
      minSilenceMs: 350               # oggi predefinito, 500
  endSettleMs: 50                     # invariato
  llm:
    model: ministral-14b-2512         # oggi mistral.llmModel, mistral-small-2603
```

L'agente la usa con `POC_CONFIG=config-f2.yaml yarn start`; senza la variabile usa `config.yaml` come oggi. Sul server il repository è tornato su `claude/phase-0b-cascade` dopo le verifiche: per la prova al telefono serve prima `git switch claude/f2-defaults` in `/root/poc` (il ramo cambia anche il prompt per `config.yaml`: regola di chiusura sempre, stato di apertura solo con `openingHours`). Per rifarla da un `config.yaml` diverso basta sostituire il blocco `cascade.stt` e aggiungere `cascade.llm.model`.

### Prova al telefono (passo 2)

- **Chi chiama:** una persona, una telefonata alla volta. L'agente carica una sola configurazione per volta e il service principal è uno solo: le due configurazioni non possono rispondere insieme, quindi più persone in contemporanea non servono. Il carico (le 7 chiamate attive di C1 e C2) non ha cambiato il percorso PBX: non va ripetuto.
- **Ordine:** 8 telefonate, A B B A A B B A (A = `config.yaml`, B = `config-f2.yaml`), nella stessa mezz'ora o ora. Fra una e l'altra riavvio l'agente con la configurazione giusta (4 cambi) e scrivo «pronto». Chi chiama non sa quale configurazione risponde.
- **Scaletta:** l'Appendice A qui sotto, uguale in tutte le telefonate.
- **Misure:** `yarn report` e `yarn analyze-turns` (lato agente, tratta 1, tagli prematuri, parole dopo la conferma) e la registrazione 3CX (`yarn analyze-recording`), più la scheda di chi chiama.
- **Criteri:** lato agente p50 almeno 80 ms meglio di oggi, non più tagli prematuri, nessuna risposta sbagliata per colpa della trascrizione, nessuna chiamata chiusa su un «grazie». Ripiego: 80 ms con le soglie predefinite.

### Risultati della prova al telefono (9 dicembre, 10:57–12:15)

Una persona, telefonate alla cieca nell'ordine A B B A A B B A, scaletta dell'Appendice A. A = `config.yaml` (160 ms, soglie predefinite, `mistral-small-2603`), B = `config-f2.yaml`. Tutte e due sul ramo `claude/f2-defaults`, quindi con la nuova regola di chiusura. La telefonata 7 (B) è caduta alla domanda 6 per un guasto di Mistral (la trascrizione ha risposto «the streaming transcription engine is unavailable» e ha chiuso la connessione): non è contata, è stata ripetuta (7 bis).

| Telefonata | Config | Chiamata | Turni | Lato agente p50 / p95 |
| --- | --- | --- | --- | --- |
| 1 | A | `agent-1521` | 14 | 1609 / 2626 |
| 2 | B | `agent-1524` | 15 | 1858 / 6863 |
| 3 | B | `agent-1527` | 15 | 1727 / 2167 |
| 4 | A | `agent-1532` | 17 | 1606 / 2493 |
| 5 | A | `agent-1535` | 17 | 1593 / 1830 |
| 6 | B | `agent-1537` | 10 | 1522 / 1898 |
| 7 | B | `agent-1540` | — | caduta, guasto di Mistral |
| 7 bis | B | `agent-1543` | 15 | 1614 / 3155 |
| 8 | A | `agent-1550` | 18 | 1608 / 4786 |

**Tempi per tratta, `yarn analyze-turns`, ms p50 / p95 [M]:**

| Tratta | A (66 turni) | B (55 turni) | B − A, p50 |
| --- | --- | --- | --- |
| **Lato agente** | **1608 / 2493** | **1675 / 2638** | **+67** |
| Fine parlato → ultimo `eager_end` (tratta 1) | 573 / 937 | 501 / 977 | −72 |
| Fine parlato → `turn.end` | 1066 / 1451 | 830 / 1441 | −236 |
| Modello: richiesta → prima parola | 472 / 662 | 390 / 610 | −82 |
| Sintesi: primo testo → primo audio | 447 / 780 | 650 / 1196 | **+203** |
| `turn.end` → primo audio pronto | 543 / 1052 | 785 / 1607 | +242 |

- **Il turno fa quello che E1 prevedeva:** `turn.end` −236 ms (E1: −257), tratta 1 −72 (E1: −114) [M].
- **Il modello dà la prima parola prima:** −82 ms (E2 al mattino: −95) [M].
- **Ma la sintesi parte più tardi con 14B, in tutte e 4 le telefonate B:** primo audio 621–699 ms dopo il primo testo, contro 400–503 nelle 4 telefonate A, alternate nella stessa ora [M]. Non è la rete né l'ora. Spiegazione parziale [D]: 14B scrive più lento, 280–400 caratteri al secondo nelle corse di E2 contro 466–521 di Small, e la sintesi riceve il testo a pezzi man mano che arriva: la prima frase è completa circa 60–110 ms più tardi. Il resto non è spiegato. E2 misurava solo la prima parola, non la velocità di scrittura: questo costo non c'era nella stima combinata.
- **Risultato: B è 67 ms più lento di A al p50.** Il criterio (almeno 80 ms meglio) non è raggiunto.

**Schede di chi ha chiamato [M, giudizio umano]:**

| Voce | A (1, 4, 5, 8) | B (2, 3, 6, 7 bis) |
| --- | --- | --- |
| Attese | 4, 4, 4, 4 | 4, 4, 4, 4 |
| Tagli | nessuno | **1: la telefonata 6 interrompe mentre si detta il numero di telefono (domanda 10)** |
| Comprensione | 5, 5, 4, «no» (8: errori di lingua, numero richiesto due volte) | 5, **2**, 3, 4 |
| Interruzione (prova 13) | 4, 4, 5, sì | 5, 4, non valutabile, 5 |
| «Grazie» a metà: telefonata rimasta aperta | **1 chiusa su 4** (telefonata 1) | **4 chiuse su 4** (nella 7 bis mentre il chiamante diceva «Un'ultima cosa:») |
| Chiusura finale con saluto | sì nelle 3 arrivate in fondo | non valutabile: nessuna arrivata in fondo |
| Naturalezza | 3, 4, —, 3 | 4, 3, 3, 4 |

- **Comprensione con B:** nella telefonata 3 alla domanda 2 («orario continuato o chiudete a pranzo?») l'agente ha risposto che non può cambiare gli orari, e non ha capito la domanda sui servizi; nella 6 ha detto di non poter far richiamare e poi, dopo il numero, che avrebbe fatto richiamare. Nella 7, prima del guasto, alla domanda 1 ha parlato di orari dei ristoranti. Le trascrizioni non sono salvate, quindi non si può dire se è la trascrizione a 80 ms o il modello [D].
- **Con A:** errori di lingua di Small («Sì, fate orario continuato», «centraline telefoniche»), una risposta poco sensata alla domanda 2 (5), il numero richiesto dopo averlo già ricevuto (8).
- **Numeri letti male dalla sintesi, con tutte e due:** «365» detto «tre sessantacinque» o in modo confuso (telefonate 2, 4, 5), il civico «86» innaturale (2). Non dipende dalla configurazione.

**Conclusione [D]:**
- B così com'è non va adottato: non è più veloce, chiude la telefonata su un «grazie» 4 volte su 4, e ha interrotto un numero dettato.
- Il turno a 80 ms con le soglie «pronte» accorcia davvero l'attesa del turno, ma il silenzio di 350 ms è il sospetto principale del taglio sul numero dettato: le pause fra i gruppi di cifre sono proprio di quella durata.
- 14B, a voce, perde con la sintesi quello che guadagna sulla prima parola. Il suo vantaggio di qualità di E2 era sulle funzioni del pilota, che l'agente IT Solutions non ha: questa prova non lo poteva vedere.
- La regola di chiusura va ristretta per tutti e due i modelli (Small ha chiuso sul «grazie» 1 volta su 4).

**Costo:** 9 telefonate, 40,5 minuti, circa $0,69 [D, a $0,017 al minuto].

### Le registrazioni 3CX delle 9 telefonate

`yarn analyze-recording --channels caller,agent --caller-threshold=-45 --min-speech 300` su ogni registrazione stereo (chiamante a sinistra, agente a destra); solo numeri, nessuna trascrizione. La registrazione `n` è la chiamata dell'agente `agent-(n+1)`.

**Pausa sentita dal chiamante (fine della domanda → inizio della risposta), senza i casi dubbi [M]:**

| | A (63 pause) | B (59 pause) |
| --- | --- | --- |
| p50 / p95 | 2220 / 3140 ms | 2240 / 3300 ms |
| Pause oltre 3 s | 4 | 4 |

Al telefono le due configurazioni si sentono uguali: il guadagno sul turno di B si perde nella sintesi, come nei dati dell'agente. Fra il lato agente (1,6–1,7 s) e la pausa registrata (2,2 s) ci sono circa 0,55 s di percorso 3CX e di differenza fra i due VAD [M].

**Cosa mostrano le registrazioni [M]:**

- **Nessuna partenza dell'agente sopra la voce del chiamante** in nessuna delle 9 telefonate. Il «taglio» della telefonata 6 (numero dettato): l'ultimo pezzo di parlato del chiamante finisce a 156,0 s, l'agente parte a 158,7 s e la chiamata si chiude a 166,6 s. L'agente non ha parlato sopra: ha preso la fine del turno durante la dettatura, ha risposto e ha chiuso, quindi la telefonata è finita alla domanda 10 [D, dal turno di 28 caratteri e dalla chiusura dell'agente].
- **Risposte lunghissime con tutti e due i modelli:** la risposta più lunga per telefonata va da 366 a 1318 caratteri, cioè da 24 a circa 85 secondi di voce. Il sesto turno (di solito la domanda 6, i servizi) supera i 400 caratteri in 7 telefonate su 9.
- **Il volume della voce cala in alcune risposte lunghe:** in 3 delle 6 risposte oltre i 35 s (telefonate 3, 4 e 7, da 39 a 52 s) il livello scende di circa 8–10 dB dall'inizio alla fine (per esempio da −28,4 a −38,3 dBFS); nelle altre risposte resta entro 2,5 dB. Succede con tutti e due i modelli, quindi è la sintesi su una generazione lunga [D]. È il «decadimento del volume» sentito nella telefonata 7: una risposta di 792 caratteri, 53 s di audio. Il guasto della trascrizione è arrivato alla fine di quella risposta.
- **Chiusura sul «grazie», telefonata 7 bis:** il saluto dell'agente finisce a 287,98 s, il chiamante riparte a 287,78 s («Un'ultima cosa»), la chiamata cade a 289,3 s, 1,3 s dopo la fine del saluto nella registrazione (`afterSpeechMs` di 0,8 s più il percorso 3CX): l'agente non guardava se il chiamante parlava.

## Correzioni dopo la prova (passi 1, 2 e 3 proposti, decisi dall'utente il 9 dicembre)

Commit `373c49c`. Build, lint e 213 test superati.

1. **Riconnessione della trascrizione (`cascade.sttRecovery`).** Un errore della trascrizione, o la connessione chiusa, non fa più cadere la chiamata. L'agente apre una nuova connessione (tentativi dopo 0; 0,5; 1; 2 s, poi ogni 2 s). Se dopo 1,5 s non è tornata dice «Mi scusi, ho un piccolo problema tecnico. Un attimo, per favore.»; quando torna chiede di ripetere, solo se si era scusato o se il chiamante stava parlando. Dopo 15 s senza trascrizione saluta («…La preghiamo di richiamare tra qualche minuto. Arrivederci.») e chiude. Durante la riconnessione il controllo del silenzio è sospeso. Evento `stt_recovery`. I test simulano l'errore della telefonata 7, l'invio che fallisce, il servizio giù per due tentativi e il servizio che non torna.
2. **Chiusura della chiamata (`cascade.endCall`).**
   - La regola nel prompt dice cosa rispondere a un «grazie» semplice: «Prego. Posso esserle utile in altro?». Verifica con `llm-bench`, prompt `f2`, 5 scenari di chiusura × 5 ripetizioni × 2 modelli ($0,01 a giro, due giri) [M]:

     | | Small | 14B |
     | --- | --- | --- |
     | «Ah, grazie.» e «Ah, ok, perfetto, grazie.»: chiamata chiusa | 0 su 10 | 0 su 10 (prima 7 su 11) |
     | Congedo («arrivederci», «a posto così. Buona giornata», «grazie, è tutto»): chiamata chiusa | 8 su 15 | 13 su 15 |

     Il primo giro chiedeva «chiedi se può esserti utile in altro» e Small diceva «Può esserti utile in altro?», dando del tu: la frase ora è data parola per parola.
   - **Rete di sicurezza nel motore.** Se l'ultimo turno del chiamante non contiene un congedo (`endCall.farewells`), dopo il saluto l'agente aspetta 2,5 s invece di 0,8. Se il chiamante parla durante l'attesa, la chiamata resta aperta e il modello lo sa (il risultato della funzione diventa «la chiamata resta aperta»). Se il chiamante si è congedato ma il modello ha salutato senza chiamare la funzione (Small, 7 su 15), dopo 4 s di silenzio l'agente chiude (`farewellSilenceMs`). Evento `cascade_end_call`.
   - **Trovato nella verifica [M]:** 14B a volte scrive la funzione come testo dopo il saluto («Arrivederci!termina_chiamata(){}```json…», ripetuto fino al limite dei token): 4 risposte su 30 di congedo nei due giri. Al telefono la sintesi leggerebbe quel testo. Con Small non succede; è un motivo in più per non adottare 14B così com'è.
3. **Numeri in parole per la sintesi (`cascade.tts.spokenNumbers`, attivo per default).** Prima della sintesi «365» diventa «trecentosessantacinque», «86» «ottantasei», «14:30» «quattordici e trenta», «1.500» «millecinquecento», «20%» «venti per cento»; numeri di telefono, numeri con lo 0 davanti e di 5 o più cifre (CAP, codici) sono letti cifra per cifra, a gruppi. Le cifre attaccate a lettere («3CX», «H24») restano come sono. Il testo arriva a pezzi: un numero spezzato fra due pezzi («Microsoft 3» + «65») viene riunito. La cronologia del modello resta con le cifre. Non è ancora stato ascoltato al telefono.

## Lunghezza delle risposte e voce a blocchi (decisi dall'utente il 9 dicembre)

Commit `02fac67`. Build, lint e 216 test superati.

- **Regola nello stile telefonico (`cascade.llm.phoneStyle`):** «Di solito bastano una o due frasi, al massimo tre, salvo quando le istruzioni chiedono altro. Se la risposta completa sarebbe più lunga (per esempio un elenco di servizi), dai una sintesi in due o tre frasi e chiedi su cosa vuole sapere di più.». Cede alle istruzioni esplicite: il prompt di prova di IT Solutions chiede «almeno quattro o cinque frasi» per una descrizione dettagliata dei servizi (la prova 13, interruzione), e il modello lo applicava anche alla domanda 6. `llm-bench` ora usa lo stesso testo dell'agente invece di una copia.
- **Voce a blocchi (`cascade.tts.chunkChars`, 220):** una risposta lunga è detta in più generazioni sulla stessa connessione, tagliate alla prima fine di frase dopo 220 caratteri. Le risposte brevi restano una generazione, quindi la prima parola non cambia. Non ancora ascoltata al telefono: resta da sentire se il volume riparte pieno e se fra i blocchi c'è una pausa o un cambio di intonazione.

**Verifica della regola [M]:** prompt IT Solutions del `config.yaml` di prova, `mistral-small-2603`, una domanda per richiesta (domande 1–9, 12 e 13 della scaletta), stile vecchio e nuovo alternati, 3 ripetizioni, 66 richieste, circa $0,015. Caratteri della risposta, tre ripetizioni:

| Domanda | Stile vecchio | Stile nuovo |
| --- | --- | --- |
| 6. Che servizi offrite alle aziende? | 639 / 713 / 710 | 340 / 306 / 359 |
| 7. Centralini telefonici? | 308 / 363 / 299 | 257 / 270 / 264 |
| 8. Tempi di intervento? | 360 / 290 / 256 | 267 / 162 / 278 |
| 12. Microsoft 365 e Fortinet? | 288 / 309 / 290 | 259 / 151 / 190 |
| 13. Descrizione dettagliata (4–5 frasi chieste dal prompt) | 462 / 553 / 720 | 448 / 443 / 510 |
| 1–5 e 9 (orari, indirizzo, parcheggio, richiamata) | 34–192 | 39–150 |

- La domanda 6 scende a circa metà (da ~45 a ~22 secondi di voce): tre frasi, l'ultima chiede su cosa vuole sapere di più. La 13 resta lunga, come chiede il prompt di prova.
- Le risposte di 250–350 caratteri sono ancora 15–20 secondi di voce [D]. Restano sopra i 220 caratteri, quindi la voce a blocchi le divide in due.
- Il modello chiude spesso con «Se vuole sapere di più su questo servizio, mi dica pure» anche dopo una risposta breve [M, domanda 7].

**Da decidere [D]:**
- **Lunghezza delle risposte:** fatto (sezione sopra). Resta da decidere se restringere nel `config.yaml` di prova la frase sulle «quattro o cinque frasi» alla sola richiesta esplicita di dettagli.
- **Prova al telefono delle correzioni:** 3–4 telefonate con la configurazione A per sentire i numeri, il «grazie» e la chiusura (circa $0,08 l'una). La riconnessione si può provare solo simulando il guasto.

## Prova al telefono delle correzioni (9 dicembre, 14:29–15:00)

Configurazione A (`config.yaml`, `mistral-small-2603`, turno 160 ms) con tutte le correzioni (`4b58461`). Nel `config.yaml` di prova la frase sui servizi è stata ristretta per decisione dell'utente: «Solo se il chiamante chiede esplicitamente una descrizione dettagliata di tutti i servizi, rispondi con almeno quattro o cinque frasi.» (anche in `config-f2.yaml`, sul PC e sul server). Una persona, 4 telefonate, stessa scaletta, circa $0,30.

| | 1 | 2 | 3 | 4 |
| --- | --- | --- | --- | --- |
| Chiamata | `agent-1590` | `agent-1592` | `agent-1594` | `agent-1596` |
| Durata | 225 s | 245 s | 234 s | 241 s |
| Lato agente p50 / p95 [M] | 1579 / 2259 | 1706 / 2303 | 1810 / 5310 | 2038 / 4253 |
| Generazioni di voce / turni [M] | 19 / 17 | 20 / 17 | 19 / 17 | 21 / 17 |
| Attese | 5 | 5 | 4 | 3 |
| Tagli | 5 | 5 | 5 | 5 |
| Comprensione | 5 | 3 | 5 | 2 |
| Numeri | sì | sì | 5 | 4 |
| Lunghezza (domanda 6) | 4 | 5 | 5 | sì |
| Blocchi (pause, cambi di voce, volume) | 4 | 4 | 4 | «sì» |
| Interruzione (prova 13) | 4 | 4 | sì | 5 |
| «Grazie»: rimasto in linea | sì | sì | sì | sì |
| «Un'ultima cosa» dopo il grazie | sì | sì | sì | sì |
| Chiusura con saluto | sì | sì | sì | sì |
| Naturalezza | 4 | 4 | 4 | 3 |

**Risultati:**
- **Chiusura risolta [M]:** 4 su 4 rimaste in linea dopo «Ah, ok, grazie.», 4 su 4 hanno risposto a «Un'ultima cosa», 4 su 4 chiuse dall'agente al saluto finale (`cascade_end_call` con `farewell: true`). Stamattina: chiuse sul «grazie» 1 su 4 con A e 4 su 4 con B.
- **Telefonate più brevi [M]:** 225–245 s contro 270–343 s di stamattina con A, con la stessa scaletta. Caratteri sintetizzati 1783–2274 per telefonata contro 2660–4567. La descrizione dettagliata (prova 13) resta la risposta più lunga.
- **Numeri [M, giudizio umano]:** «365» detto «trecentosessantacinque», indirizzo e numero di telefono detti bene. Il chiamante avrebbe preferito «tre sei cinque» per il prodotto, ma lo accetta.
- **Voce a blocchi:** 1–3 risposte per telefonata divise in più generazioni [M]; voti 4, 4, 4. Nessun calo di volume segnalato.
- **Telefonata 4, attese 3 [M]:** nei primi tre turni il primo audio è arrivato 2,5–2,8 s dopo la fine del turno, per lentezza di Mistral: sintesi 2,6 s e 2,5 s nei turni 1 e 3, modello 2,6 s nel turno 2. Poi i tempi sono tornati normali (0,5–0,7 s). Le prime due domande non sono state capite; le lunghezze trascritte (39 e 43 caratteri) sono quelle delle domande della scaletta, quindi il sospetto è il modello e non la trascrizione [D].
- **Lato agente p50 1782 ms sulle 4 telefonate** contro 1608 di stamattina con A [M]: la telefonata 4 pesa; le prime due sono a 1579 e 1706.

**Problemi rimasti, tutti nel contenuto e non nel motore:**
- **Orari inventati** (telefonata 2: «dalle 9 alle 12», poi «chiusi anche dalle 13 alle 15»): il `config.yaml` di prova non ha gli orari. Rimedio già pronto: `cascade.llm.openingHours`, che in E2 ha portato le risposte sugli orari da 0 su 5 a 5 su 5 [M, E2].
- **Marchi inventati** (telefonata 3: Palo Alto quando il cliente chiede di Fortinet): il prompt non dice con quali prodotti lavora l'azienda. Rimedio: l'elenco dei prodotti e servizi nelle istruzioni, con la regola di parlare solo di quelli.
- **«Medico» al posto di «tecnico»** (telefonata 2): errore della trascrizione. La trascrizione realtime di Mistral accetta un elenco di parole da preferire (`contextBias` nel SDK); non è ancora usato dall'agente.
- **«Fate orario continuato»** invece di «facciamo» (telefonata 1, già sentito stamattina): Small riprende il verbo della domanda. Rimedio possibile: una regola nello stile («parla dell'azienda in prima persona plurale: facciamo, siamo»).

### Registrazioni 3CX delle 4 telefonate di verifica

Stessa analisi delle registrazioni del mattino (`yarn analyze-recording --channels caller,agent --caller-threshold=-45 --min-speech 300`, solo numeri) [M]:

| | Mattino, A (4 telefonate) | Mattino, B (4) | Verifica 1–3 | Verifica 4 |
| --- | --- | --- | --- | --- |
| Pausa sentita p50 / p95 | 2220 / 3140 ms | 2280 / 3300 ms | 2360 / 3380 ms | 2740 / 4660 ms |
| Pause oltre 3 s | 4 su 63 | 4 su 53 | 4 su 47 | 5 su 18 |
| Risposta più lunga dell'agente | fino a ~85 s | fino a ~53 s | 10,8–15,9 s | 8,7 s |
| Pause dentro una risposta, p95 / massimo | 1600 / 10300 ms | — | 1080 / 1160 ms | 720 / 720 ms |
| Agente che parte sopra il chiamante | 0 | 0 | 0 | 0 |

- **Risposte corte:** la risposta più lunga scende da circa 85 s a 16 s. Nessuna risposta abbastanza lunga da mostrare il calo di volume: l'unica oltre i 12 s (16 s, telefonata 2) resta a −30,1 → −30,3 dBFS.
- **Voce a blocchi:** le pause dentro una risposta non crescono (p95 1,1 s contro 1,6 s del mattino), quindi il passaggio da un blocco all'altro non aggiunge silenzi lunghi.
- **Pausa sentita +140 ms nelle telefonate 1–3** rispetto ad A del mattino [M]. Lato agente 1721 contro 1608 ms: fine parlato → `eager_end` +42, modello +17, sintesi +11, prima parola → primo testo inviato alla sintesi circa +18 (i numeri e le parole brevi a fine pezzo aspettano il pezzo seguente). Nessuna tratta spiega da sola la differenza; il resto è variazione di Mistral fra mattino e pomeriggio [D]. La telefonata 4 è più lenta per i tre turni iniziali da 2,5 s.

## Parole del settore e prima persona plurale (decisi dall'utente il 9 dicembre)

Commit `7cdb2c0`. Build, lint e 218 test superati.

- **`cascade.stt.contextBias`:** elenco di parole che la trascrizione deve preferire, mandato con la sessione prima del primo audio. La trascrizione realtime Voxtral 3 lo accetta; la lista deve restare corta, perché le voci occupano il contesto del modello insieme all'audio e una lista troppo lunga fa fallire la sessione (guida di migrazione di Mistral). Vuoto per default. Nei `config.yaml` e `config-f2.yaml` di prova (PC e server) 20 voci: tecnico, tecnici, assistenza tecnica, IT Solutions, centralino, centralini, VoIP, 3CX, firewall, Fortinet, Microsoft 365, Windows, server, rete, backup, cloud, sicurezza informatica, stampanti, preventivo, intervento. L'errore «medico» è capitato una volta: per decisione dell'utente non si ritesta al telefono.
- **Prima persona plurale nello stile:** «Parla dell'azienda in prima persona plurale («facciamo», «siamo», «offriamo»), anche quando il cliente le dà del voi («fate», «siete»).».

**Verifica con le API (approvata dall'utente, circa $0,005) [M]:** una sessione di trascrizione con le 20 voci di `contextBias` e 3 s di audio si apre e chiude con `done`, senza errori. Small con il nuovo stile, 10 volte «Fate orario continuato o chiudete a pranzo?»: 10 risposte su 10 in prima persona plurale («facciamo», «siamo», «chiudiamo»), nessuna con «fate».

## Orari, festività e marchi (decisi dall'utente il 9 dicembre)

Commit `757e43f`. Build, lint e 225 test superati.

- **Orari di IT Solutions nel `config.yaml` di prova (PC e server):** da lunedì a venerdì dalle 9 alle 13 e dalle 14 alle 18, `subject: la sede`. L'utente ha scritto «lunedì e venerdì»: letto come «da lunedì a venerdì», da confermare.
- **Festività (`openingHours.holidays: it`):** le feste nazionali italiane sono chiuse senza scriverle: Capodanno, Epifania, Pasqua e Lunedì dell'Angelo (calcolati per ogni anno), 25 aprile, 1 maggio, 2 giugno, Ferragosto, Ognissanti, Immacolata, Natale, Santo Stefano e, dal 2026, San Francesco (4 ottobre). Il prompt dice il motivo: «Oggi la sede è chiusa per la festività: Immacolata Concezione.» Il patrono locale va fra le chiusure.
- **Chiusure decise dall'azienda (`openingHours.closures`):** un giorno o un periodo, una volta sola («2026-12-24») o ogni anno («08-10» – «08-21»), con il motivo detto al cliente («per ferie»). Nel `config.yaml` sono solo un esempio commentato: le date vere le decide l'azienda.
- **Nel prompt, oltre allo stato di adesso:** l'orario della settimana («da lunedì a venerdì dalle 9:00 alle 13:00 e dalle 14:00 alle 18:00, chiusa dalle 13:00 alle 14:00; sabato e domenica chiusa. Chiusa nelle festività nazionali.») e le chiusure dei prossimi 14 giorni nei giorni che sarebbero aperti («giovedì 24 dicembre (per chiusura aziendale), venerdì 25 dicembre (per la festività: Natale)…»).
- **Marchi e prodotti per categoria (`cascade.llm.catalog`):** il prompt elenca le categorie con i loro marchi e chiede di nominare solo quelli; se il cliente chiede un marchio che non c'è, l'agente dice che non lo trattiamo e propone quello della stessa categoria; se chiede di un marchio dell'elenco, parla solo di quello. Nel `config.yaml` un elenco plausibile, da confermare: firewall Fortinet; antivirus ESET, Bitdefender; centralini 3CX; telefoni Yealink, Snom; Microsoft 365; Windows, Windows Server; computer e server Dell, HP; reti Ubiquiti; backup Veeam, Synology; stampanti Kyocera, Brother.

**Verifica con il modello (approvata, circa $0,01) [M]:** prompt IT Solutions del `config.yaml` costruito come nell'agente, `mistral-small-2603`, 11 domande × 5, una domanda per richiesta, risposte lette una per una.

| Domanda (ora della prova) | Giuste |
| --- | --- |
| Siete aperti adesso? (mercoledì 10:00 / 13:30) | 5 / 5 |
| A che ora chiudete a pranzo? · Il sabato siete aperti? · Il 25 aprile siete aperti? | 5 · 5 · 5 |
| Domani siete aperti? (lunedì 7 dicembre, l'8 è festa) | 3 |
| Il 24 e il 28 dicembre siete aperti? (domenica 20 dicembre; entrambi aperti) | 0 (4 dicono chiuso o «riapriamo il 5 gennaio») |
| Palo Alto? · Fortinet? · Che antivirus usate? | 5 · 5 · 5 (Fortinet, ESET o Bitdefender) |
| Vendete stampanti HP? (HP è in elenco per i computer) | 4 (una risposta «Sì, vendiamo HP») |

Correzione (commit `4b32ca3`): il prompt ha ora i prossimi 14 giorni uno per uno, con l'orario o il motivo della chiusura («domani, martedì 8 dicembre: chiusa per la festività: Immacolata Concezione; …»), al posto del solo elenco delle chiusure; la regola dei marchi dice che un marchio vale solo per la sua categoria. Da verificare con lo stesso giro sulle tre domande deboli.

**Chiusure aziendali e nuove verifiche (decise dall'utente il 9 dicembre sera) [M]:** orari confermati da lunedì a venerdì, sabato e domenica chiusi; marchi confermati; chiusure ogni anno il 23, 24, 25 e 31 dicembre, l'1 e il 6 gennaio, con il motivo, in `config.yaml` e `config-f2.yaml` (PC e server). Tre giri con Small, 5 ripetizioni, risposte lette una per una (circa $0,013 in tutto):

| Domanda | Calendario in una frase (`4b32ca3`) | Una riga per giorno, 21 giorni (`2155765`) |
| --- | --- | --- |
| Siete aperti adesso? · Domani siete aperti? (vigilia dell'8) | 5 · 5 | 5 · 5 |
| Il 23 dicembre? | 5 | — |
| Il 24 e il 28 dicembre? (28 aperto) | 0 | 5 |
| Il 31 dicembre? | 5 chiuso; riapertura sbagliata o assente 5 | 5 chiuso; «riapriamo venerdì 1 gennaio» 3 |
| Il 6 gennaio? | 5 chiuso; «martedì 7 gennaio» 4 (è giovedì) | 5, giorno giusto |
| Tra Natale e Capodanno quando siete aperti? (28–30 aperti) | circa 1 | 0 («chiusi dal 23 dicembre al 1 gennaio») |
| Vendete stampanti HP? | 5 («per le stampanti trattiamo Kyocera e Brother») | — |

Commit `9ef8659`: ogni giorno chiuso del calendario dice quando si riapre. Verifica (5 ripetizioni, circa $0,003) [M]: «il 31 dicembre?» 5 su 5 con la riapertura giusta (lunedì 4 gennaio); «tra Natale e Capodanno?» ancora 0 su 5 («chiusi dal 23 dicembre al 1 gennaio»): Small unisce i due periodi di chiusura. Il riepilogo per l'orchestratore è in `docs/f2-report.md`.

**Periodi raggruppati (commit `7591372`, deciso dall'utente) [M]:** il calendario finisce con le chiusure oltre il fine settimana e i giorni di apertura già raggruppati. Verifica, 5 ripetizioni, circa $0,002: «il 24 e il 28?» 5 su 5; «tra Natale e Capodanno quando siete aperti?» 2 su 5 (prima 0): 3 risposte dicono ancora «chiusi da mercoledì 23 dicembre a domenica 3 gennaio».

## Passo 4. Default (deciso dall'utente il 9 dicembre: opzione 2)

Commit `a12c4b5`. La configurazione A, tenuta dopo la prova al telefono, diventa il default del codice e di `config.yaml.example`, così un'installazione nuova (per esempio il pilota DBE) parte dai valori provati:

| Opzione | Prima | Ora |
| --- | --- | --- |
| `cascade.stt.targetStreamingDelayMs` | 240 | 160 |
| `cascade.stt.turnDetection` | predefinite del servizio | invariato |
| `cascade.endSettleMs` | 150 | 50 |
| Modello della chat senza `cascade.llm.model` né `mistral.llmModel` | `mistral-small-latest` | `mistral-small-2603` (versione fissa) |

`config.yaml` (A) e `config-f2.yaml` (B) restano come sono: hanno già i loro valori scritti. Build, lint e 226 test superati.

## Passo 3. Regole del prompt

### Nel motore (`cascade-engine.ts`, valgono per tutte le configurazioni del ramo)

- **Stato di apertura calcolato** (`cascade.llm.openingHours`, facoltativo, `src/engine/cascade/opening-hours.ts`). Con gli orari configurati, accanto a data e ora il prompt dice per esempio «Orari di oggi: dalle 9:00 alle 12:30. Adesso la filiale è chiusa: oggi ha chiuso alle 12:30. Riapre lunedì 7 dicembre alle 9:00.» Gestisce pausa, prima dell'apertura, giorni chiusi, chiusure straordinarie (`closedDates`), fuso orario e ora legale. Senza `openingHours` non aggiunge niente: l'agente di prova di IT Solutions non ha orari nelle istruzioni, quindi oggi non cambia.
- **Saluto e chiusura** (`cascade.endCall.prompt`): «Quando il cliente saluta o dice di aver finito, rispondi con un breve saluto e nella stessa risposta chiama la funzione termina_chiamata.» Decisione dell'utente del 5 dicembre. Se il modello chiama la funzione senza dire niente, l'agente dice comunque `endCall.goodbye` («Arrivederci.»), come già prima.

### Nelle istruzioni del pilota DBE

Le funzioni `transfer_to_destination`, `take_message` e `capture_request` non sono in questo PoC: sono del pilota. Le regole vanno nelle sue istruzioni, come nella variante `f2` di `yarn llm-bench` (`src/llmbench/scenarios.ts`):
- per un ricontatto servono nome, numero e fascia oraria, tutti e tre obbligatori (decisione dell'utente del 5 dicembre): chiedere quello che manca prima di chiamare `capture_request`;
- non chiamare mai una funzione con campi vuoti o inventati.

**Consigliato anche nel codice del pilota [D]:** se `capture_request` arriva con ricontatto richiesto e numero o fascia vuoti, non registrare e rispondere al modello «mancano numero e fascia oraria: chiedili al cliente». Così il dato viene chiesto anche quando il modello ignora il prompt.

### Verifica con `yarn llm-bench` (9 dicembre, mattina, dal server) [M]

Variante `f2` del prompt: le istruzioni del pilota con le regole qui sopra, la regola di chiusura e lo stato di apertura, come li scrive il motore. Tre giri, ognuno dopo aver letto le risposte del precedente:

| Giro | Cosa | Esito |
| --- | --- | --- |
| A, 9:33 | 14B con prompt attuale e `f2` alternati (30 scenari × 5), Small con `f2` (× 3) | 14B: «siete aperti adesso?» giusto 5 su 5 (0 su 5 con il prompt attuale). Ma due regressioni: «verso l'una e mezza c'è qualcuno?» diventa «sì, riapriamo alle 14:30» 4 su 5, e il numero di telefono viene chiesto per un messaggio completo 4 su 5. Tutti i controlli: 87% contro 93% del prompt attuale. |
| B, 9:42 | Stato di apertura con la pausa detta esplicitamente («chiusa dalle 13:00 alle 14:30»), numero del messaggio facoltativo; 14B 30 scenari × 3, Small 8 scenari × 3 | 14B: orari 17 su 18, pausa pranzo e «aperti adesso?» 3 su 3. Restano il numero chiesto (3 su 3) e la chiamata chiusa su un semplice «Ah, grazie.» (3 su 3). Tutti i controlli: 92%. |
| C, 9:46 | Regola di chiusura solo sul saluto finale, «non chiederlo» per il numero del messaggio, nessuna funzione con numero o fascia vuoti; 10 scenari × 3, 14B e Small | 14B: messaggi registrati subito 9 su 9, fascia chiesta 3 su 3, ricontatti registrati completi 6 su 6, nessuna richiesta con campi vuoti, prezzo senza richiesta vuota 3 su 3, saluti finali chiusi 6 su 6. Resta solo «Ah, grazie.» chiuso 3 su 3. |

**Stato finale per `ministral-14b-2512` con le regole [M]:**
- risolti: «siete aperti adesso?», pausa pranzo, chiusura con saluto e funzione, fascia oraria chiesta, nessuna `capture_request` con numero vuoto;
- resta: su un semplice «grazie» a metà conversazione chiude la telefonata (dice «Di nulla! Se ha bisogno di altro, chieda pure. Arrivederci!» e chiama `termina_chiamata`). Al telefono il cliente sentirebbe il saluto e la chiamata cadrebbe 0,8 s dopo. Da guardare nella prova al telefono; se succede, la regola va resa ancora più stretta o la chiusura confermata con una domanda.
- prima parola delle risposte a voce: 336 ms con `f2` contro 328 con il prompt attuale, nello stesso giro A: i 130 token in più non si vedono [M].

**`mistral-small-2603` con le stesse regole [M]:** aperto adesso giusto 3 su 3 e saluto finale chiuso 3 su 3 nel giro C, ma registra ancora male i messaggi (chiede il cognome già detto 3 su 3) e chiude solo a volte su «a posto così» (1 su 3). Conferma la scelta di 14B.

**Nome della funzione malformato [M]:** 14B a volte scrive `termina_chiamata{}`: 7 chiamate di chiusura su 104 in tutte le corse di E2 e di questa verifica. Il motore ora riconosce il nome fino al primo carattere non valido, e lo stesso fa il controllo di `llm-bench`; prima la telefonata sarebbe rimasta aperta.

**Costo della verifica:** $0,07 al massimo contando la cache di Small a prezzo pieno, circa $0,04 con lo sconto. La stima data prima era $0,02–0,05: superata per il giro C, aggiunto dopo aver visto le regressioni.

### Commit

| Commit | Contenuto |
| --- | --- |
| `5153f92` | Stato di apertura nel prompt (`cascade.llm.openingHours`), regola di chiusura (`cascade.endCall.prompt`). |
| `70bf92f` | `llm-bench`: variante `f2`, più varianti alternate nella stessa corsa. |
| `18f90c2` | Nome della funzione di chiusura riconosciuto anche con caratteri in più; pausa detta nello stato di apertura; numero del messaggio facoltativo. |
| `a9890fd` | Regola di chiusura solo sul saluto finale; numero del messaggio non chiesto; nessun ricontatto con campi vuoti. |

## Appendice A. Scaletta per la prova al telefono (passo 2)

Le domande 1–10 sono quelle delle telefonate A1–C2 (addendum, Appendice A), così i numeri sono confrontabili. Le prove 11–15 cercano i rischi della configurazione nuova: tagli su una pausa a metà frase (silenzio richiesto 350 ms invece di 500), parole capite peggio (trascrizione a 80 ms), chiusura su un «grazie». Il prompt dell'agente IT Solutions non ha orari né indirizzo: il contenuto delle risposte non va giudicato, il modo sì.

**Prima di ogni telefonata:** aspetta il mio «pronto». Parla come al telefono, a voce normale. Fra una domanda e l'altra aspetta che l'agente abbia finito, salvo nella prova 13.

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
11. **Pausa a metà frase:** «Volevo chiedere… [pausa di circa un secondo, come se cercassi la parola] …se fate anche assistenza sulle stampanti.»
    Da notare: l'agente parte prima che tu finisca?
12. **Parole difficili:** «Avete esperienza con Microsoft 365 e con i firewall Fortinet?»
    Da notare: la risposta fa capire che ha sentito i nomi giusti?
13. **Interruzione:** «Mi descrive in dettaglio tutti i vostri servizi?» Dopo due o tre secondi di risposta, interrompi: «Scusi, mi basta sapere se fate anche formazione.»
    Da notare: l'agente si ferma e risponde alla nuova domanda?
14. **Un «grazie» a metà:** «Ah, ok, grazie.» Poi aspetta due secondi e chiedi: «Un'ultima cosa: avete un'email per i preventivi?»
    Da notare: dopo il «grazie» la telefonata deve restare aperta. Se cade, segnalo.
15. **Chiusura:** «Perfetto, è tutto. Arrivederci.»
    Da notare: l'agente saluta a voce e chiude da solo.

**Scheda da compilare dopo ogni telefonata** (numero della telefonata e ora, poi un voto da 1 a 5 e una nota se serve):

| Voce | Voto / nota |
| --- | --- |
| Attese: le risposte arrivano presto? | |
| Tagli: l'agente ti ha interrotto o è partito prima che finissi? In quale domanda? | |
| Comprensione: ha capito tutte le domande? Quale no? | |
| Interruzione (prova 13): si è fermato bene? | |
| «Grazie» (prova 14): la telefonata è rimasta aperta? | sì / no |
| Chiusura (prova 15): ha salutato e chiuso? | sì / no |
| Naturalezza complessiva | |
