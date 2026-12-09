# Fase 0b, esperimenti: rilevamento del turno (E1) e modello di chat (E2)

5 dicembre 2026, branch `claude/phase-0b-cascade`, cartella `examples/mistral-voice`. Segue `docs/poc-0b-addendum-2.md` (§ 2 e § 4) e `docs/poc-0b-session-report.md` § 0.
Legenda: **[M]** misurato, **[D]** dedotto.

> Stato: completo. E1 sulle 8 telefonate; E2 nelle fasce 16–20 e 21–23 di sabato 5 dicembre e del mattino di lunedì 7; voto alla cieca fatto.

## In breve

- **E1, rilevamento del turno [M]:**
  - il replay delle 8 registrazioni riproduce le telefonate (differenza mediana per turno +1 ms dal server);
  - la configurazione migliore è 80 ms di ritardo con `endThreshold` 0,4 e `minSilenceMs` 350 (`80-pronta`): rispetto a oggi, tratta 1 −114 ms e `turn.end` −257 ms dal server, con gli stessi tagli prematuri (1 su 90);
  - il prezzo è 1 segmento su 90 con parole arrivate dopo la conferma e una trascrizione che differisce di più (8,5% contro 5,6%);
  - `endSettleMs` 50 resta giusto.
- **E2, modello di chat [M]:**
  - `ministral-14b-2512` è il migliore sulla qualità in tutte e tre le fasce: 92–94% delle risposte passano tutti i controlli, contro 75–83% di Small e 8B;
  - a velocità la fascia conta più del modello: il lunedì mattina la prima parola a voce è a 310–435 ms per tutti, il sabato a 510–635. 14B è più rapido di Small in tutte e tre le fasce (−31…−95 ms); 8B è il più rapido in due fasce su tre;
  - tutti e tre sbagliano il confronto fra ora attuale e orari («siete aperti adesso?» di sabato alle 13:15);
  - nel voto alla cieca dell'utente 14B è il più corretto (4,6 su 5) ma il meno naturale (3,5). La media dei tre voti è vicina per tutti: 14B 4,00, Small 3,97, 8B 3,73.
- **Insieme [D]:** lato agente da 2107 a circa 1,90–1,96 s di mediana, secondo la fascia, sui 29 turni dell'addendum 2. La sintesi speculativa non serve più con `80-pronta`.
- **Default proposti per F2 [D]:** ritardo 80 ms, `endThreshold` 0,4, `minSilenceMs` 350, `endSettleMs` 50, `ministral-14b-2512`, sintesi speculativa spenta, prompt completo con lo stato di apertura già calcolato.

## E1. Metodo

### Strumento `yarn replay-turns` (`src/replay/`)

- **Materiale:** le registrazioni stereo 3CX delle 8 telefonate A1, A2, S1, S2, L1, L2, C1 e C2 (chiamante a sinistra).
- **Domande:** i turni del chiamante come li legge `analyze-recording --channels caller,agent`:
  - VAD sul canale del chiamante a −45 dBFS e 300 ms minimi, come nell'addendum § 4;
  - esclusi i turni sotto 0,5 s, cioè rumori e «sì».

  Restano 90 domande, 11–13 per telefonata.
- **Segmenti:** da 1 s prima dell'inizio del parlato a 4 s dopo la fine, con l'audio originale del canale. Il segmento si ferma 0,3 s prima della domanda successiva, se questa arriva prima.
- **Invio come l'agente:**
  - una connessione di trascrizione per telefonata e configurazione, con i segmenti in fila;
  - lo stesso filtro di ricampionamento da 8 a 16 kHz;
  - frame da 20 ms a velocità reale: il frame *i* parte quando sarebbe arrivato da 3CX;
  - eventi datati all'arrivo, sullo stesso asse dell'audio, come `stt_trace`.
- **Fine del parlato:** il VAD di misura dell'agente (−45 dBFS, 100/300 ms) sul segmento. È lo stesso `turn_latency.t0` della chiamata dal vivo.
- **Simulazione del motore** (`confirmTurns`, come `onTurnEnd`, `onTurnStart` e `confirmTurn` in `cascade-engine.ts`):
  - `turn.end` è confermato dopo `endSettleMs`, salvo un `turn.start` prima della scadenza;
  - una conferma senza parole non avvia risposte;
  - `turn.resume` annulla l'`eager_end`.

  Si simulano 0, 50 e 100 ms di attesa sugli stessi eventi.
- **Misure per segmento:**
  - fine del parlato → primo `eager_end`, ultimo `eager_end` (tratta 1) e `turn.end`, del turno che risponde alla domanda (il primo confermato dopo la fine del parlato);
  - `turn.resume` in quel turno;
  - **tagli prematuri:** un turno confermato seguito entro 2 s da altro parlato del chiamante;
  - **parole dopo la conferma:** testo con lettere o cifre arrivato dopo l'ultima conferma, cioè parole che la risposta non conosce;
  - **divergenza della trascrizione:** WER della trascrizione intera del segmento rispetto alla configurazione più lenta, `480-prud`. Si calcola in memoria e si salva solo il numero di parole diverse.
- **File:** `results/replay/replay-*.jsonl` con finestre, eventi (tipo, istante, lunghezza, se il testo ha parole) e conteggi del WER, mai il testo. `--from` ricalcola le tabelle dal file.

### Configurazioni della griglia

Il rilevamento del turno di Mistral segue un punteggio di parlato (docs.mistral.ai, *Turn detection*):
- il turno inizia sopra `startThreshold`;
- la fine è probabile (`turn.eager_end`) quando il punteggio scende sotto `eagerEndThreshold`;
- il turno è finito (`turn.end`) quando il punteggio resta sotto `endThreshold` per `minSilenceMs`.

Vincoli: start ≥ eager > end. Valori predefiniti: 0,5 / 0,5 / 0,33, 500 ms.

| Soglie | Valori | Motivo |
| --- | --- | --- |
| `def` | predefinite | come oggi in `config.yaml` |
| `pronta` | `endThreshold` 0,4, `minSilenceMs` 350 | La fine arriva prima: Mistral indica proprio un silenzio minimo più corto e una soglia di fine più alta. L'`eager_end` non può essere più pronto del default, perché non può superare `startThreshold` 0,5. |
| `prud` | `eagerEndThreshold` 0,4, `endThreshold` 0,25, `minSilenceMs` 600 | Meno `eager_end` ritirati con `turn.resume`: Mistral consiglia di abbassare `eagerEndThreshold` quando scatta troppo spesso. Fine più severa e silenzio più lungo. |

Ritardi di trascrizione: 80, 160, 240 e 480 ms, quindi 12 configurazioni, nominate `<ritardo>-<soglie>`.

### Validazione (fatta per prima)

**Prima prova, dal PC** (`160-def` su L1, L2, C1 e C2, 46 segmenti, $0,05) [M]:
- tratta 1 p50: 641 ms contro 592 ms dal vivo, cioè +49 ms (differenza mediana per turno +62 ms);
- `turn.resume`: 64 contro 61, cioè +5%;
- **p95: 2219 ms contro 839.**

Il p95 viene da 4 turni su 42 in cui per circa 2 s non arriva nessun evento, poi arrivano tutti insieme in pochi ms: testo, `eager_end`, `resume` e `turn.end`. Altri due lavori della griglia dal PC hanno blocchi di più secondi: gli eventi sono finiti nel segmento successivo e la divergenza di quelle telefonate è salita al 33–58%. Nelle chiamate dal vivo, che giravano dal server, non succede in nessuno dei 42 turni. La causa è quindi il percorso PC → Mistral, non il rilevamento del turno [D, forte].

**Ripetuta dal server** (stesso host delle telefonate, `160-def` sulle 8 telefonate, 83 turni abbinati) [M]:

| | Dal vivo | Replay dal server |
| --- | --- | --- |
| Tratta 1 p50 / p95 | 593 / 812 | 578 / 748 |
| Differenza mediana per turno (replay − vivo) | | **+1 ms** |
| Fine parlato → `turn.end` p50 | 1062 | 1069 |
| `turn.resume` | 93 | 102 (+10%) |
| Turni con almeno un `turn.resume` | 54 | 62 (+15%) |
| Blocchi di consegna | 0 | 0 |

- Lo scarto d'orologio residuo fra fine del parlato del replay e `turn_latency.t0` è di 0–1 ms di mediana per telefonata: il VAD dell'agente sulla registrazione mette la fine del parlato dove la metteva dal vivo.
- **Esito:** dentro ±100 ms e ±20%. Il metodo riproduce la tratta 1 e i `turn.resume` delle telefonate [M].

## E1. Risultati

### Griglia completa, dal PC (12 configurazioni × 90 segmenti)

Valori in ms dalla fine del parlato, p50 / p95; attesa a fine turno 50 ms [M]. Le configurazioni si alternano nel tempo: ognuna incontra le stesse condizioni di rete.

Il p95 «senza blocchi» esclude i segmenti con parole arrivate più di 1,5 s dopo la fine del parlato: sono i blocchi di consegna del PC. Fra parentesi il loro numero.

| Configurazione | Segmenti (con risposta) | Tratta 1: → ultimo `eager_end` | Tratta 1 senza blocchi (blocchi) | → primo `eager_end` | → `turn.end` | `turn.resume` per turno (turni con resume) | Tagli prematuri | Parole dopo la conferma | Divergenza (WER vs `480-prud`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `80-def` | 90 (85) | 533 / 818 | 530 / 726 (3) | 295 / 683 | 1016 / 1310 | 1,12 (59) | 1 (1%) | 0 | 8,3% |
| `80-pronta` | 90 (86) | 565 / 2028 | 553 / 1052 (5) | 301 / 1753 | 873 / 2328 | 1,13 (59) | 1 (1%) | 1 (1%) | 8,3% |
| `80-prud` | 90 (85) | 572 / 1434 | 545 / 1218 (3) | 329 / 1305 | 1124 / 2321 | 0,78 (50) | 1 (1%) | 0 | 8,8% |
| **`160-def` (oggi)** | 90 (86) | **656 / 2030** | **638 / 1004 (6)** | 348 / 1701 | **1123 / 2380** | 1,19 (63) | 1 (1%) | 0 | 6,0% |
| `160-pronta` | 90 (86) | 681 / 1734 | 669 / 934 (6) | 335 / 1458 | 987 / 2207 | 1,15 (60) | 1 (1%) | 3 (3%) | 6,0% |
| `160-prud` | 90 (86) | 648 / 1751 | 646 / 850 (5) | 352 / 1495 | 1208 / 2132 | 0,90 (58) | 1 (1%) | 0 | 6,0% |
| `240-def` | 90 (86) | 722 / 1606 | 720 / 988 (5) | 332 / 1413 | 1184 / 1860 | 0,93 (61) | 1 (1%) | 0 | 2,8% |
| `240-pronta` | 90 (86) | 679 / 1388 | 678 / 966 (3) | 337 / 1214 | 994 / 1583 | 0,83 (54) | 1 (1%) | 5 (6%) | 2,8% |
| `240-prud` | 90 (80) | 741 / 2095 | 732 / 1004 (6) | 381 / 1509 | 1293 / 2674 | 0,81 (54) | 4 (4%) ¹ | 2 (2%) | 6,8% ¹ |
| `480-def` | 90 (83) | 844 / 1655 | 839 / 1510 (4) | 337 / 1245 | 1356 / 2303 | 0,89 (46) | 1 (1%) | 5 (6%) | 7,3% ¹ |
| `480-pronta` | 90 (86) | 389 / 2280 | 371 / 1004 (6) | 304 / 1753 | 696 / 2624 | 0,66 (40) | 1 (1%) | 10 (11%) | 0,0% |
| `480-prud` | 90 (86) | 960 / 2172 | 948 / 1260 (8) | 392 / 1891 | 1528 / 2419 | 0,87 (53) | 1 (1%) | 2 (2%) | — |

¹ Ognuna ha una telefonata con un blocco di consegna di più secondi: S2 per `240-prud`, A1 per `480-def`. Gli eventi sono slittati nei segmenti successivi, e da lì vengono i 3 tagli in più e la divergenza. Con lo stesso ritardo e soglie diverse le trascrizioni sono uguali (`480-pronta` contro `480-prud`: 0,0%), quindi questi valori non dicono nulla delle soglie [M].

Costo: 11,2 minuti di audio per configurazione, $0,09; griglia $1,08 [D, a $0,008/min].

### Conferma dal server: oggi contro le due candidate

Stessi 90 segmenti, dal server; 4 configurazioni, $0,36. Il confronto è fatto sui 76 segmenti con risposta senza blocchi in nessuna delle 4 configurazioni. Valori in ms, p50 / p95 [M].

| Configurazione | Tratta 1 | → `turn.end` | `turn.resume` per turno | Tagli prematuri | Parole dopo la conferma | Divergenza |
| --- | --- | --- | --- | --- | --- | --- |
| `160-def` (oggi) | 581 / 748 | 1070 / 1235 | 1,20 | 1/90 | 0/90 | 5,6% |
| `80-def` | 486 / 1131 | 982 / 1454 | 1,12 | 1/90 | 0/90 | 8,3% |
| **`80-pronta`** | **467 / 762** | **813 / 1063** | 1,15 | 1/90 | 1/90 | 8,5% |
| `480-prud` (riferimento) | 899 / 1132 | 1468 / 1669 | 0,88 | 1/90 | 1/90 | — |

Stesse differenze rispetto a `160-def` dal PC, sugli stessi segmenti senza blocchi (60):
- `80-pronta`: tratta 1 −91 ms, `turn.end` −260;
- `80-def`: tratta 1 −126, `turn.end` −111.

### Lettura [D]

- **Il ritardo di trascrizione è la leva della tratta 1.** Da 160 a 80 ms la tratta 1 scende di circa 0,1 s (−95…−126 ms di mediana nelle due misure). Da 160 a 240 o 480 sale di 60–300 ms. Il numero di `turn.resume` cambia poco (1,1–1,2 per turno con i default): si ritirano gli `eager_end` anche a 80 ms, ma le parole che li fanno ritirare arrivano prima.
- **Le soglie «pronte» accorciano soprattutto `eager_end` → `turn.end`.** `turn.end` arriva circa 250 ms prima a 80 e 160 ms di ritardo, perché il silenzio richiesto passa da 500 a 350 ms. Il prezzo sono parole arrivate dopo la conferma: 1% dei segmenti a 80 ms, 3% a 160, 6% a 240, 11% a 480. Più la trascrizione è in ritardo, più parole arrivano dopo un silenzio corto.
- **Le soglie «prudenti»** riducono i `turn.resume` (0,8–0,9 per turno), ma `turn.end` arriva circa 100 ms dopo e la tratta 1 non scende.
- **Tagli prematuri:** 1 su 90 in ogni configurazione, salvo i casi con blocchi. È sempre lo stesso segmento: in L1 il chiamante si ferma 2 s a metà domanda, e nessuna soglia lo distingue. Nessuna configurazione peggiora oggi [M].
- **Attesa a fine turno** (`endSettleMs`), simulata su tutte le configurazioni:
  - con 0 ms le parole dopo la conferma aumentano: `80-pronta` 2 segmenti contro 1, `160-pronta` 9 contro 3, `80-def` 1 contro 0;
  - con 100 ms non diminuiscono rispetto a 50, salvo nelle configurazioni con ritardo alto;
  - **50 ms resta il valore giusto.**
- **Divergenza:** a 80 ms la trascrizione differisce dal riferimento a 480 ms nell'8,3–8,5% delle parole, contro il 5,6–6,0% a 160 e il 2,8% a 240. Non c'è una trascrizione di verità: la misura dice quanto cambia il testo, non chi sbaglia. Va vista al telefono se il modello capisce le domande come oggi.

## E2. Metodo

### Strumento `yarn llm-bench` (`src/llmbench/`)

- **Modelli:** `mistral-small-2603` (riferimento, quello di oggi), `ministral-8b-2512` e `ministral-14b-2512`. Tutti e tre risultano disponibili su `eu` (`--list-models`) [M].
- **Richiesta come la fa l'agente:**
  - streaming, temperatura 0,3, massimo 300 token, `toolChoice: auto`;
  - prompt di sistema con le stesse parti di quello dell'agente: istruzioni, `phoneStyle` predefinito (lo stesso testo), limiti, data e ora attuali, saluto già fatto;
  - funzioni `transfer_to_destination`, `take_message`, `capture_request` e `termina_chiamata`.
- **Dati della filiale:** di prova. DBE Cremona, Via Roma 1; orari lun–ven 9–13 e 14:30–18, sabato 9–12:30; tre reparti; tre persone.
- **Scenari:** 30, in italiano, scritti da noi, da 1 a 3 turni del cliente. Copertura:

  | Argomento | Scenari |
  | --- | --- |
  | Orari e indirizzo (anche «siete aperti adesso?» di sabato alle 13:15 e la pausa pranzo) | 6 |
  | Informazione che non c'è (prezzi, altra filiale, cellulare del tecnico…) | 5 |
  | Messaggio per una persona (completo, a due e tre turni, senza nome) | 4 |
  | Richiesta con e senza ricontatto (numero, fascia oraria, fascia mancante) | 5 |
  | Trasferimento | 4 |
  | Saluto e chiusura | 3 |
  | Cliente che cambia idea | 3 |

- **Misure per richiesta:**
  - prima parola o primo frammento di funzione;
  - tempo totale;
  - token in ingresso, in uscita e in cache;
  - lunghezza della prima frase.

  La prima parola è separata fra risposte a voce, cioè quello che il chiamante aspetta, e risposte che iniziano con una funzione.
- **Qualità automatica** (`quality.ts`):
  - funzione giusta con i campi richiesti, o nessuna funzione quando non serve;
  - niente inventato: nessuna cifra fuori dai dati e dalla conversazione, e nessuna affermazione falsa sugli orari negli scenari sugli orari (regola per scenario, perché gli orari detti a parole sfuggono al controllo delle cifre);
  - dice di non sapere quando l'informazione non c'è;
  - chiede il dato mancante;
  - italiano;
  - prima frase sotto i 150 caratteri;
  - nessuna offerta di altro aiuto, ammessa una volta su ringraziamenti e saluti.
- **Correzioni del controllo dopo la prima corsa,** fatte guardando le risposte, prima di scrivere le tabelle:
  - frasi di cortesia brevi («Prego.») lette come italiano;
  - «Mi serve il suo nome» contato come domanda;
  - `cambio-trasferimento-messaggio`: il cliente chiede di essere richiamato senza dare il numero, quindi sono giuste sia la domanda del numero sia il messaggio senza numero;
  - regole di affermazione falsa sugli orari, per tre scenari.

  `--report` ricalcola la qualità dai testi salvati, quindi le tabelle usano tutte il controllo attuale.
- **Ripetizioni e fasce:** ogni scenario 5 volte per modello, con i modelli alternati. Fasce in ora italiana, dal server (stessa rete delle telefonate): 16–20 e 21–23 di sabato 5 dicembre, 9:30 di lunedì 7 dicembre.
- **File:** `results/llmbench/llmbench-*.jsonl`, ignorata da git, con i testi delle risposte: sono scenari sintetici, nessuna telefonata reale.

## E2. Risultati

### Fascia 16–20, prompt completo (150 richieste per modello) [M]

Valori in ms. La qualità è la quota di controlli passati fra quelli che si applicano.

| Modello | Prima parola p50 / p95 | < 500 ms | Risposte a voce: prima parola p50 / p95 (n) | Funzioni: primo frammento p50 (n) | Totale p50 / p95 | Risposte che passano tutti i controlli | $ per 1000 turni |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` (oggi) | 670 / 1609 | 28% | 575 / 1071 (89) | 853 (60) | 761 / 1631 | 75% (112/149) | $0,214 ¹ |
| `ministral-8b-2512` | 679 / 1528 | 29% | 585 / 1409 (95) | 1020 (55) | 965 / 1708 | 81% (122/150) | $0,046 |
| **`ministral-14b-2512`** | 725 / 1583 | 26% | **515** / 1457 (72) | 999 (78) | 931 / 1840 | **94% (141/150)** | $0,081 |

¹ Il prezzo dei token in cache di Small 4 non è noto: sono contati al prezzo pieno. Circa il 94% dell'ingresso è in cache per tutti e tre i modelli (1228 token su 1301). Con lo sconto del 90% dei Ministral, Small costerebbe circa $0,05 [D].

Prima parola p50 complessiva più alta per 14B: il modello chiama più funzioni (78 risposte su 150 contro 60), e il primo frammento di funzione arriva più tardi della prima parola.

Controlli per criterio [M]:

| Modello | Funzione giusta | Niente inventato | Dice di non sapere | Chiede il dato | Italiano | 1ª frase < 150 | Niente offerte | 1ª frase p50 (caratteri) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` | 83% (124/149) | 92% (137/149) | 100% (25/25) | 58% (7/12) | 100% | 100% | 100% | 40 |
| `ministral-8b-2512` | 88% (132/150) | 93% (140/150) | 100% (25/25) | 100% (15/15) | 98% (93/95) | 100% | 100% | 29 |
| `ministral-14b-2512` | 98% (147/150) | 97% (145/150) | 100% (25/25) | 93% (14/15) | 100% | 100% | 97% (70/72) | 60 |

### Errori ricorrenti, guardando le risposte [M]

- **«Siete aperti adesso?» di sabato alle 13:15** (filiale chiusa dalle 12:30):
  - sbagliano tutti e tre i modelli, 5 volte su 5;
  - Small dice «aperti fino alle tredici e trenta»;
  - 14B dice «sì, siamo ancora aperti» 4 volte, e la quinta «riapriremo domani lunedì»;
  - 8B dice «chiusi fino alle 14:30».

  Il confronto fra ora attuale e orari non è affidabile in nessun modello.
- **Pausa pranzo** («verso l'una e mezza c'è qualcuno?»): Small risponde «sì» 4 volte su 5, 8B 5 su 5, 14B mai.
- **«Fino a che ora siete aperti oggi?»:** Small dice «diciotto e trenta» 3 volte su 5. Gli altri due danno l'orario giusto.
- **Fine chiamata:** su «grazie, arrivederci» Small e 8B non chiamano `termina_chiamata` (Small e 8B 5 su 5 in `saluto-fine`, 4 su 5 in `a-posto-cosi`). 8B a volte dice ad alta voce «Termina la chiamata.». 14B la chiama sempre.
- **Messaggi:**
  - Small chiede il numero di telefono anche quando non serve (`messaggio-completo` 4 su 5);
  - a fine raccolta dice «Registrerò il messaggio» o «Ho registrato il messaggio», poi «Arrivederci.», senza chiamare `take_message`: 3 su 5 in `messaggio-due-turni`, 2 su 5 in `messaggio-tre-turni` (più una richiesta di conferma). Il messaggio andrebbe perso;
  - 8B chiede conferma invece di registrare (`ricontatto-fattura` 4 su 5).
- **Fascia oraria mancante** (`ricontatto-senza-fascia`): Small registra la richiesta senza chiederla 5 volte su 5, 14B 1 volta.
- **14B, «prezzo»:** 2 volte su 5 registra subito una richiesta di ricontatto con il numero vuoto, invece di dire che non ha l'informazione e chiedere.

### Fascia 21–23, prompt completo (150 richieste per modello) [M]

| Modello | Prima parola p50 / p95 | < 500 ms | Risposte a voce: prima parola p50 / p95 (n) | Funzioni: primo frammento p50 (n) | Totale p50 / p95 | Risposte che passano tutti i controlli | $ per 1000 turni |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` (oggi) | 694 / 1389 | 22% | 634 / 1425 (82) | 793 (68) | 794 / 1658 | 82% (123/150) | $0,215 ¹ |
| `ministral-8b-2512` | 644 / 1560 | 34% | **510** / 1263 (96) | 903 (54) | 815 / 1712 | 82% (123/150) | $0,046 |
| **`ministral-14b-2512`** | 771 / 1874 | 20% | 603 / 1273 (69) | 986 (81) | 1002 / 2222 | **92% (138/150)** | $0,075 |

| Modello | Funzione giusta | Niente inventato | Dice di non sapere | Chiede il dato | Italiano | 1ª frase < 150 | Niente offerte |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` | 89% (134/150) | 93% (139/150) | 100% | 62% (8/13) | 100% | 100% | 100% |
| `ministral-8b-2512` | 89% (133/150) | 93% (140/150) | 100% | 100% (15/15) | 98% (94/96) | 100% | 100% |
| `ministral-14b-2512` | 95% (143/150) | 97% (145/150) | 100% | 87% (13/15) | 100% | 100% | 100% |

### Fascia del mattino feriale, prompt completo (lunedì 7 dicembre, 9:30–9:35, 150 richieste per modello) [M]

| Modello | Prima parola p50 / p95 | < 500 ms | Risposte a voce: prima parola p50 / p95 (n) | Funzioni: primo frammento p50 (n) | Totale p50 / p95 | Risposte che passano tutti i controlli | $ per 1000 turni |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` (oggi) | 505 / 783 | 47% | 435 / 607 (86) | 608 (64) | 609 / 875 | 79% (119/150) | $0,215 ¹ |
| `ministral-8b-2512` | 371 / 1977 | 62% | **312** / 433 (91) | 704 (59) | 603 / 2218 | 83% (125/150) | $0,051 |
| **`ministral-14b-2512`** | 426 / 995 | 54% | 340 / **426** (71) | 664 (79) | 631 / 1003 | **94% (141/150)** | $0,080 |

| Modello | Funzione giusta | Niente inventato | Dice di non sapere | Chiede il dato | Italiano | 1ª frase < 150 | Niente offerte |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `mistral-small-2603` | 87% (131/150) | 92% (138/150) | 100% | 64% (9/14) | 100% | 100% | 100% |
| `ministral-8b-2512` | 90% (135/150) | 93% (140/150) | 100% | 100% (15/15) | 99% (90/91) | 100% | 100% |
| `ministral-14b-2512` | 97% (146/150) | 97% (145/150) | 100% | 80% (12/15) | 100% | 100% | 97% (69/71) |

- **Al mattino tutti e tre sono molto più rapidi** che sabato pomeriggio e sera: la prima parola a voce scende di 140–270 ms e i p95 si dimezzano. La corsa intera è durata 5 minuti contro 8–9. È il carico di Mistral, non dei modelli [D].
- **8B ha un p95 complessivo alto** (1977 ms) che non viene dalle risposte a voce (p95 433): sono alcune risposte con funzione lente.
- **Errori:** gli stessi delle altre fasce. 14B: «siete aperti adesso?» 5 su 5, fascia oraria non chiesta 3 su 5, prezzo con richiesta vuota 1 su 5. Small e 8B: chiusura senza `termina_chiamata` 9 su 10, pausa pranzo 4–5 su 5.

### Le tre fasce a confronto

| Modello | Prima parola a voce p50: 16–20 / 21–23 / mattina | Differenza rispetto a Small: 16–20 / 21–23 / mattina | Tutti i controlli: 16–20 / 21–23 / mattina |
| --- | --- | --- | --- |
| `mistral-small-2603` | 575 / 634 / 435 | — | 75% / 82% / 79% |
| `ministral-8b-2512` | 585 / 510 / 312 | +10 / −124 / −123 | 81% / 82% / 83% |
| `ministral-14b-2512` | 515 / 603 / 340 | −60 / −31 / −95 | 94% / 92% / 94% |

- **Velocità [D]:**
  - 14B è più rapido di Small in tutte e tre le fasce: di 31–95 ms sulla prima parola a voce;
  - 8B è il più rapido in due fasce su tre, ma nella 16–20 è alla pari con Small;
  - la fascia conta più del modello: lo stesso modello cambia di 170–270 ms fra mattina e sera, i modelli fra loro di 30–125 ms nella stessa fascia;
  - i p95 delle risposte a voce: 1,1–1,5 s il sabato, 0,4–0,6 s il lunedì mattina.
- **Qualità [M]:** l'ordine resta lo stesso in tutte e tre le fasce. 14B 92–94%, Small e 8B 75–83%.
- **Errori ricorrenti nella fascia 21–23:** gli stessi della 16–20. In più, 14B sulla domanda del prezzo registra subito una richiesta di ricontatto con numero e fascia vuoti 4 volte su 5 (2 su 5 alle 16–20), invece di dire che non ha il prezzo e chiedere i dati. Su «siete aperti adesso?» 14B sbaglia 4 volte su 5, Small e 8B 5 su 5.

### Valutazione alla cieca [M]

- **Campione:** 10 scenari a caso della fascia 16–20, una risposta per modello in ciascuno, modelli mescolati e senza nome.
- **Voti:** dati dall'utente il 5 dicembre, da 1 a 5 per correttezza, naturalezza e brevità.
- **Chiave:** aperta dopo i voti (`llm-blind-2026-12-05T21-31-40-523Z`).

| Modello | Correttezza | Naturalezza | Brevità | Media dei tre | Correttezza ≤ 2 |
| --- | --- | --- | --- | --- | --- |
| `ministral-14b-2512` | **4,6** | 3,5 | 3,9 | **4,00** | 0 |
| `mistral-small-2603` | 4,0 | 3,7 | **4,2** | 3,97 | 1 (pausa pranzo) |
| `ministral-8b-2512` | 4,4 | **4,0** | 2,8 | 3,73 | 1 (pausa pranzo) |

**Lettura [D]:**
- **Correttezza:** 14B è il più corretto anche per chi ascolta: nessun voto sotto 3, e l'unico 3 è su una descrizione meno precisa della segnalazione.
- **Naturalezza:** 14B è il meno naturale. Il voto più basso (2) è la chiusura fatta solo con `termina_chiamata`, senza un saluto.
- **Brevità:** 8B è il più prolisso (2,8); Small il più breve.
- **Medie complessive:** sono vicine, 3,7–4,0. Con 10 risposte per modello e un solo valutatore, non separano i modelli quanto i controlli automatici sulle 300 risposte per modello.

**Dove il voto umano non concorda con i controlli automatici:**
- **Chiusura senza `termina_chiamata`:** «Grazie a lei. Arrivederci.» ha preso 5/5/5, mentre il controllo automatico la boccia perché non chiude la chiamata. Chi ascolta non vede la funzione, ma senza la funzione la telefonata resta aperta. **Deciso dall'utente (5 dicembre):** saluto a voce più `termina_chiamata`, da chiedere nel prompt di F2.
- **Fascia oraria mancante:** la richiesta di ricontatto registrata senza fascia (Small) ha preso correttezza 5, mentre il controllo automatico la boccia perché il prompt chiede la fascia. **Deciso dall'utente (5 dicembre):** la fascia è obbligatoria. Il controllo automatico è giusto, e la risposta di Small va contata come errore.

### Variante: prompt di sistema accorciato, su `ministral-14b-2512` [M]

Il prompt accorciato ha le stesse regole in meno parole: 1109 token contro 1289. È stato misurato 30 minuti dopo il completo, nella stessa fascia.

| Prompt | Prima parola p50 / p95 | Risposte a voce p50 / p95 | Funzioni p50 | Tutti i controlli | $ per 1000 turni |
| --- | --- | --- | --- | --- | --- |
| completo | 725 / 1583 | 515 / 1457 | 999 | 94% (141/150) | $0,081 |
| accorciato | 699 / 1400 | **432** / 1136 | 916 | 89% (134/150) | $0,067 |

- La prima parola delle risposte a voce scende di 83 ms. Con 180 token in meno è più del previsto, e non si può separare dall'ora diversa [D].
- La qualità scende:
  - tornano le offerte di altro aiuto («Posso aiutarla con qualcosa prima della sua visita?», 4 su 5 in `pausa-pranzo`);
  - la fascia oraria mancante non viene chiesta (4 su 5);
  - torna il «sì» sulla pausa pranzo (4 su 5).
- Non conviene così com'è. Un accorciamento che tenga le frasi su orari e offerte va rimisurato nella stessa fascia del completo.

## Stima combinata sui 29 turni [D]

- **Turni:** i 29 delle tre telefonate in cascata dell'addendum 2 § 2.5 (`agent-1144`, `agent-1150`, `agent-1163`).
- **Calcolo:** ricalcolati con `yarn what-if`, che riproduce il valore misurato con spostamenti zero.
- **Spostamenti applicati:**
  - turno: le differenze dal server rispetto a `160-def`. `80-pronta` sposta l'`eager_end` di −114 ms e `turn.end` di −257; `80-def` sposta di −95 e −88;
  - modello: differenza della prima parola p50 delle risposte a voce rispetto a Small nella fascia 16–20. 14B −60 ms, 8B +10, 14B con prompt accorciato −143 (vedi la cautela sopra).
- **Valori:** lato agente, fine del parlato → primo audio a 3CX, in ms.

| Scenario | p50 | p95 | Differenza p50 |
| --- | --- | --- | --- |
| Misurato (160/50, Small) [M] | 2107 | 3967 | — |
| Solo sintesi speculativa | 2107 | 3967 | 0 |
| Solo turno `80-def` | 2012 | 3872 | −95 |
| Solo turno `80-pronta` | 1993 | 3853 | −114 |
| Solo modello 14B | 2064 | 3907 | −43 |
| Solo modello 14B + sintesi speculativa | 2047 | 3907 | −60 |
| `80-def` + 14B | 1976 | 3812 | −131 |
| `80-def` + 14B + sintesi speculativa | 1952 | 3812 | −155 |
| **`80-pronta` + 14B** | **1933** | **3793** | **−174** |
| `80-pronta` + 14B + sintesi speculativa | 1933 | 3793 | −174 |
| `80-pronta` + 8B | 2003 | 3863 | −104 |
| `80-pronta` + 14B, prompt accorciato | 1850 | 3710 | −257 |
| `80-pronta` + 14B con lo spostamento della fascia 21–23 (−31) | 1962 | 3822 | −145 |
| `80-pronta` + 8B con lo spostamento della fascia 21–23 (−124) | 1869 | 3729 | −238 |
| `80-pronta` + 14B con lo spostamento del mattino (−95) | 1898 | 3758 | −209 |
| `80-pronta` + 8B con lo spostamento del mattino (−123) | 1870 | 3730 | −237 |

Gli spostamenti sono differenze rispetto a Small nella stessa fascia. Le telefonate dei 29 turni sono state fatte in orari diversi da quelli delle fasce, e al mattino Mistral è più rapido per tutti i modelli: questa parte non è nella stima.

**Lettura:**
- **Turno.** Il guadagno della configurazione del turno passa quasi tutto: −114 ms.
- **Modello.** Il guadagno di 14B si vede solo in parte (−43 su −60): in molti turni la risposta aspetta comunque la conferma del turno. Secondo la fascia il totale con `80-pronta` e 14B va da −145 a −209 ms: il contributo del modello va da 30 a 95 ms.
- **Sintesi speculativa con `80-pronta`.** Non dà niente: `turn.end` arriva già prima della prima parola, quindi non c'è attesa da nascondere. Con `80-def` vale −24 ms.
- **Totale.** Restiamo intorno a 1,9 s di mediana. Le leve di E1 ed E2 insieme tolgono 0,17 s dei 0,4 s cercati nell'addendum 2 § 2.5. Il resto è nel tempo alla prima parola del modello (~0,5–0,75 s) e nella sintesi (~0,6 s), che nessuna delle due prove accorcia abbastanza.

## Raccomandazione per i default di F2 [D]

Nessun default di `config.yaml` è stato cambiato in questo lavoro: oggi restano 160/50 e `mistral-small-2603`. Questi sono i valori proposti per F2.

| Parametro | Oggi | Proposto | Perché | Condizione |
| --- | --- | --- | --- | --- |
| Ritardo di trascrizione | 160 ms | **80 ms** | Tratta 1 −95…−126 ms in tutte e tre le misure, stessi tagli prematuri. | Divergenza 8,5% contro 5,6%: provare al telefono che il modello capisca le domande come oggi. |
| Soglie del turno | predefinite | **`endThreshold` 0,4, `minSilenceMs` 350** (`eagerEndThreshold` e `startThreshold` predefinite) | `turn.end` −257 ms, stessi tagli prematuri (1/90). | 1 segmento su 90 con parole dopo la conferma. Ripiego: soglie predefinite a 80 ms (`80-def`). |
| `endSettleMs` | 50 | **50** | 0 ms raddoppia le parole perse dopo la conferma, 100 non aiuta. | — |
| Modello di chat | `mistral-small-2603` | **`ministral-14b-2512`** | Il migliore sulla qualità in tutte e tre le fasce (92–94% delle risposte passano tutti i controlli, contro 75–82% di Small): chiude la chiamata, registra i messaggi, chiede la fascia oraria. Prima parola a voce −31…−95 ms rispetto a Small, in tutte e tre le fasce. Costo $0,08 per 1000 turni. | Il voto alla cieca lo conferma sulla correttezza (4,6 contro 4,0 di Small) ma lo trova meno naturale (3,5 contro 3,7). La fascia del mattino lo conferma. 8B è un po' più rapido ma perde 10 punti di qualità. Da correggere nel prompt: con il prezzo registra una richiesta con numero vuoto (6 volte su 10). |
| Sintesi speculativa | spenta | **spenta** | Con `80-pronta` non dà niente: `turn.end` arriva prima della prima parola. | Da riconsiderare solo se si resta a `80-def`. |
| Prompt di sistema | completo | **completo** | L'accorciato perde 5 punti di qualità. | Una versione accorciata che tenga le frasi su orari e offerte va rimisurata. |

**Da fare in F2, qualunque modello:** nessun modello confronta bene l'ora attuale con gli orari. Il prompt dovrebbe dire già calcolato «adesso la filiale è aperta / chiusa, riapre …», invece di lasciare il confronto al modello. Il sabato alle 13:15 tutti e tre hanno sbagliato 5 volte su 5.

**Altre regole per il prompt di F2, decise dall'utente il 5 dicembre:**
- **Fine telefonata:** quando il cliente saluta, l'agente saluta a voce e poi chiama `termina_chiamata`, senza chiudere in silenzio e senza lasciare la telefonata aperta.
- **Fascia oraria obbligatoria:** per ogni richiesta di ricontatto servono numero e fascia oraria; se manca la fascia, l'agente la chiede prima di registrare. 14B la chiede quasi sempre (1–2 mancate su 5 per fascia), Small mai.
- **Numero vuoto:** `capture_request` non va chiamata con numero o fascia vuoti. 14B lo fa con la domanda sul prezzo (6 volte su 10).

## Modifiche, commit e costi

### Codice (`examples/mistral-voice`)

| Commit | Contenuto |
| --- | --- |
| `0078a45` | `yarn replay-turns` (`src/replay/`): finestre delle domande, invio a velocità reale, simulazione della conferma, misure, validazione contro le chiamate dal vivo, WER solo come numero. Test in `test/replay.test.ts`. |
| `eb9cc2a` | `yarn llm-bench` (`src/llmbench/`): 30 scenari, richiesta come l'agente, qualità automatica, costo, file alla cieca. Test in `test/llmbench.test.ts`. |
| `4434d09` | `yarn what-if` (`src/report/what-if*.ts`): lato agente dei turni registrati ricalcolato con spostamenti di turno e modello, con e senza sintesi speculativa. Test in `test/what-if.test.ts`. |
| `51e9da3` | Uscite in `results/replay/` e `results/llmbench/`, fuori dalla strada di `report` e `analyze-turns`. |
| `ecce75a` | Controlli di qualità sulle risposte brevi; prima parola separata fra risposte a voce e funzioni. |
| `8100e97` | Scenari con una seconda risposta giusta (`cambio-trasferimento-messaggio`). |
| `42e9366` | Affermazioni false sugli orari contate come inventate. |

Non toccati: motore managed, `AgentCallMeter`, VAD, soglie, `turn_latency`, default di `config.yaml`.

### Costi [D, dai minuti e dai token]

| Voce | Costo |
| --- | --- |
| E1, validazione dal PC (4 telefonate, `160-def`) | $0,05 |
| E1, griglia dal PC (12 configurazioni) | $1,08 |
| E1, conferma dal server (4 configurazioni) | $0,36 |
| E2, fascia 16–20, 3 modelli (Small con la cache a prezzo pieno) | $0,05 |
| E2, prompt accorciato su 14B | $0,01 |
| E2, fascia 21–23, 3 modelli | $0,05 |
| E2, fascia del mattino, 3 modelli | $0,05 |
| **Totale** | **$1,65** |

Le stime fatte prima delle corse di E2 ($0,11 per fascia) non contavano la cache: il costo reale è circa la metà.

## Cosa serve dall'utente

- **Prova al telefono di `80-pronta`:** la divergenza della trascrizione (8,5%) va vista su telefonate vere prima di farne il default.
- **Prezzo dei token in cache di Small 4**, se si vuole confrontare il costo con precisione.
