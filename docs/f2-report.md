# F2: report per l'orchestratore (9 dicembre 2026)

Report di sintesi del lavoro F2 sull'esempio `examples/mistral-voice` (motore cascade: trascrizione realtime Mistral → chat in streaming con funzioni → sintesi Voxtral, collegato a 3CX). I dettagli, le tabelle complete e il ragionamento passo per passo sono in `docs/f2-prova.md`; il contesto precedente in `docs/poc-0b-experiments.md`.
Legenda: **[M]** misurato, **[D]** dedotto.

## In breve

- **Ramo:** `claude/f2-defaults`, unito il 9 dicembre (avanzamento rapido, nessun conflitto) in `claude/phase-0b-cascade`, il ramo di lavoro dell'esempio; ultimo commit di codice `a12c4b5`. Il server di prova è aggiornato a quel ramo. Non è unito a `master` (che non ha ancora neppure la fase 0b).
- **Passo 4 deciso (opzione 2):** la configurazione A diventa il default del codice e di `config.yaml.example`: turno a 160 ms con soglie predefinite, `endSettleMs` 50, modello `mistral-small-2603` (prima 240 ms, 150 ms e `mistral-small-latest`). La proposta di F2 (B: 80 ms, soglie «pronte», `ministral-14b-2512`) è stata provata al telefono e **non è stata adottata** (sezione 1). I `config.yaml` di prova non cambiano.
- **Corretti e verificati al telefono:** chiusura della chiamata, numeri letti in parole, risposte più corte, voce a blocchi. **Corretti e verificati con il modello, non al telefono:** orari con festività e chiusure aziendali, marchi per categoria, prima persona plurale. **Aggiunti, verificati solo con un'apertura di sessione:** riconnessione della trascrizione (con test), parole del settore per la trascrizione.
- **Costo della giornata:** circa $1,1 (13 telefonate ≈ $0,96; verifiche con le API e `llm-bench` ≈ $0,10–0,13) [D, a $0,017 al minuto di telefonata].

## 1. Prova A/B al telefono (mattina)

Una persona, 8 telefonate alla cieca A B B A A B B A con la stessa scaletta di 15 domande (`docs/f2-prova.md`, Appendice A), più una ripetuta per un guasto di Mistral.

| | A (`config.yaml`) | B (`config-f2.yaml`) |
| --- | --- | --- |
| Lato agente p50 / p95 [M] | 1608 / 2493 ms | 1675 / 2638 ms |
| Fine parlato → fine turno [M] | 1066 ms | 830 ms |
| Sintesi: primo testo → primo audio [M] | 447 ms | 650 ms |
| Chiamata chiusa su un semplice «grazie» | 1 su 4 | 4 su 4 |
| Tagli mentre il cliente parla | nessuno | 1 (numero di telefono dettato) |

- B accorcia il turno ma 14B fa partire la sintesi più tardi: alla fine è 67 ms **più lento** [M]. Criterio di adozione (almeno 80 ms meglio) non raggiunto.
- 14B a volte scrive la funzione di chiusura come testo («Arrivederci!termina_chiamata(){}```json…»): 4 risposte di congedo su 30 nel banco di prova [M]. Al telefono verrebbe letta. Non corretto: è un motivo in più per non adottare 14B.

## 2. Correzioni nel motore (tutte configurabili in `config.yaml`, documentate in `config.yaml.example`)

| Opzione | Cosa fa | Perché |
| --- | --- | --- |
| `cascade.sttRecovery` | Se la trascrizione cade, riapre la connessione (0; 0,5; 1; 2 s…), dopo 1,5 s dice «Mi scusi, ho un piccolo problema tecnico…», alla ripresa chiede di ripetere; dopo 15 s saluta e chiude. Evento `stt_recovery`. | Telefonata 7: un guasto di Mistral («streaming transcription engine is unavailable») ha fatto cadere la chiamata. |
| `cascade.endCall` (prompt, `farewells`, `unconfirmedWaitMs`, `farewellSilenceMs`) | La funzione di chiusura si chiama solo sul congedo; a un «grazie» semplice l'agente dice «Prego. Posso esserle utile in altro?». Rete di sicurezza: senza congedo l'agente aspetta 2,5 s prima di chiudere e resta in linea se il cliente parla; se il cliente si è congedato e il modello non chiude, chiude dopo 4 s di silenzio. Evento `cascade_end_call`. | Chiamate chiuse sul «grazie». |
| `cascade.tts.spokenNumbers` | Numeri in parole prima della sintesi («86» → «ottantasei», «14:30» → «quattordici e trenta»); telefoni, CAP e codici cifra per cifra. | «365» e il civico letti male. |
| `cascade.llm.phoneStyle` | Una o due frasi, al massimo tre; per un elenco lungo una sintesi e una domanda. Azienda in prima persona plurale («facciamo», «siamo»). | Risposte fino a 85 s; «Fate orario continuato». |
| `cascade.tts.chunkChars` (220) | Una risposta lunga è sintetizzata in più generazioni, tagliate a fine frase. | Calo di volume nelle risposte lunghe [M, registrazioni]. |
| `cascade.stt.contextBias` | Parole che la trascrizione deve preferire, inviate prima del primo audio. Vuoto per default; nel `config.yaml` di prova 20 parole del settore. | «medico» trascritto al posto di «tecnico» (una volta). |
| `cascade.llm.openingHours` (`weekly`, `holidays: it`, `closures`, `subject`) | Nel prompt: orario della settimana, stato di adesso, calendario dei prossimi 21 giorni una riga per giorno («APERTA dalle…» / «CHIUSA tutto il giorno (motivo), riapre…»). Feste nazionali italiane calcolate (Pasqua e Pasquetta comprese); chiusure aziendali ogni anno («12-24») o una volta («2027-08-16»), anche a periodi, con il motivo detto al cliente. | Orari inventati («dalle 9 alle 12»). |
| `cascade.llm.catalog` | Marchi per categoria; il modello nomina solo quelli, ognuno solo nella sua categoria, e propone l'alternativa della stessa categoria. | Palo Alto nominato a chi chiedeva di Fortinet. |

Build, lint e 225 test superati sull'ultimo commit [M].

## 3. Prova al telefono delle correzioni (pomeriggio, configurazione A)

4 telefonate, stessa scaletta [M]:

| | Mattino, A | Dopo le correzioni |
| --- | --- | --- |
| Durata della telefonata | 270–343 s | 225–245 s |
| Caratteri detti dall'agente | 2660–4567 | 1783–2274 |
| Risposta più lunga | circa 85 s | 16 s |
| Chiusa su un «grazie» | 1 su 4 | 0 su 4 |
| Chiusura al saluto finale | 3 su 3 | 4 su 4 |
| Lato agente p50 | 1608 ms | 1721 ms (telefonate 1–3) |
| Pausa sentita p50 (registrazioni 3CX) | 2220 ms | 2360 ms (telefonate 1–3) |

- Voti di chi ha chiamato: attese 5, 5, 4, 3; naturalezza 4, 4, 4, 3. Numeri detti bene; «365» detto «trecentosessantacinque», accettato.
- Telefonata 4: primi tre turni lenti (2,5 s) per un rallentamento di Mistral, poi normali [M].
- I +110 ms lato agente non hanno una causa unica (+42 turno, +17 modello, +11 sintesi, circa +18 numeri in parole): il resto è variazione di Mistral fra mattino e pomeriggio [D].
- La voce a blocchi non aggiunge silenzi: pause dentro una risposta p95 1,1 s contro 1,6 s del mattino [M].

## 4. Dati dell'azienda di prova (IT Solutions), confermati dall'utente

Sono in `examples/mistral-voice/config.yaml` (ignorato da git; copia identica sul server, in `config.yaml` e `config-f2.yaml`) e si cambiano modificando il file e **riavviando l'agente**:

```yaml
cascade:
  llm:
    openingHours:
      subject: la sede
      weekly:                       # lunedì-venerdì; sabato e domenica chiusi
        mon: ["09:00-13:00", "14:00-18:00"]
        # tue ... fri uguali
      holidays: it                  # feste nazionali italiane
      closures:                     # "MM-DD" ogni anno, "YYYY-MM-DD" una volta, to: per un periodo
        - { from: "12-23", reason: "per l'antivigilia di Natale" }
        - { from: "12-24", reason: "per la vigilia di Natale" }
        - { from: "12-25", reason: "per Natale" }
        - { from: "12-31", reason: "per l'ultimo dell'anno" }
        - { from: "01-01", reason: "per Capodanno" }
        - { from: "01-06", reason: "per l'Epifania" }
    catalog:
      - { category: "Firewall e sicurezza di rete", brands: [Fortinet] }
      - { category: "Antivirus e protezione dei computer", brands: [ESET, Bitdefender] }
      - { category: "Centralini telefonici e VoIP", brands: [3CX] }
      - { category: "Telefoni VoIP", brands: [Yealink, Snom] }
      - { category: "Posta e software per l'ufficio", brands: [Microsoft 365] }
      - { category: "Sistemi operativi", brands: [Windows, Windows Server] }
      - { category: "Computer e server", brands: [Dell, HP] }
      - { category: "Reti e Wi-Fi", brands: [Ubiquiti] }
      - { category: "Backup", brands: [Veeam, Synology] }
      - { category: "Stampanti e multifunzione", brands: [Kyocera, Brother] }
  stt:
    contextBias: [tecnico, tecnici, assistenza tecnica, IT Solutions, centralino, ...]   # 20 voci
```

## 5. Verifiche con il modello su orari e marchi

Prompt IT Solutions costruito come nell'agente, `mistral-small-2603`, 5 ripetizioni per domanda, risposte lette una per una [M]:

| Domanda | Solo orario settimanale (757e43f) | Calendario in una frase (4b32ca3) | Una riga per giorno (2155765) |
| --- | --- | --- | --- |
| Siete aperti adesso? | 5 | 5 | 5 |
| Domani siete aperti? (vigilia di una festa) | 3 | 5 | 5 |
| Il 24 e il 28 dicembre siete aperti? (24 chiuso, 28 aperto) | 0 | 0 | **5** |
| Il 23 dicembre? · Il 6 gennaio? | — | 5 · 5 (giorno di riapertura sbagliato) | — · 5 (giorno giusto) |
| Il 31 dicembre? | — | 5 chiuso, riapertura sbagliata | 5 chiuso, «riapriamo venerdì 1 gennaio» 3 volte su 5 |
| Tra Natale e Capodanno quando siete aperti? (aperti 28–30) | — | circa 1 | **0** |
| Palo Alto? · Fortinet? · Antivirus? | 5 · 5 · 5 | — | — |
| Vendete stampanti HP? (HP solo per i computer) | 4 | 5 | — |

Con la regola della prima persona plurale, «Fate orario continuato o chiudete a pranzo?» ha avuto risposta con «facciamo/siamo» 10 volte su 10 (prima: «fate» in due telefonate).

L'ultima correzione (`9ef8659`) aggiunge a ogni giorno chiuso quando si riapre («CHIUSA tutto il giorno (per Natale), riapre lunedì 28 dicembre alle 9:00»). Verifica (Small, 5 ripetizioni, circa $0,003) [M]:
- «Il 31 dicembre siete aperti?»: **5 su 5** giuste («chiusi per l'ultimo dell'anno, riapriamo lunedì 4 gennaio alle 9:00»; prima 0 su 5 sulla riapertura).
- «Tra Natale e Capodanno quando siete aperti?»: **ancora 0 su 5**: «chiusi dal 23 dicembre al 1 gennaio» (o al 3 gennaio), mentre il 28, 29 e 30 sono aperti. Small unisce i due periodi di chiusura in uno.

Correzione `7591372`: in fondo al calendario i periodi già raggruppati («Chiusure oltre al fine settimana: da mercoledì 23 a domenica 27 dicembre; da giovedì 31 dicembre a domenica 3 gennaio; mercoledì 6 gennaio. Giorni di apertura: lunedì 21 e martedì 22 dicembre; da lunedì 28 a mercoledì 30 dicembre; …»). Verifica (5 ripetizioni, circa $0,002) [M]: «il 24 e il 28?» ancora 5 su 5; «tra Natale e Capodanno?» **2 su 5** (prima 0): 3 risposte dicono ancora «chiusi da mercoledì 23 dicembre a domenica 3 gennaio». È il limite di Small su una domanda che chiede di combinare più periodi [D]; le domande su una data restano giuste.

## 6. Aperto

**Decisioni dell'utente:**
- Se e quando unire `claude/phase-0b-cascade` (fase 0b e F2) in `master`.

**Da verificare:**
- Domande su un periodo («tra Natale e Capodanno»): giuste 2 su 5 anche con i periodi raggruppati. Altre leve possibili, non provate: un modello più forte per la chat, o una funzione che risponda sulle date.
- San Francesco (4 ottobre) è nell'elenco delle feste nazionali dal 2026: da confermare.
- Il santo patrono locale non è compreso: va aggiunto fra le `closures`.
- Riconnessione della trascrizione: provata solo nei test; un guasto vero non si può provocare.

**Limiti noti:**
- 14B scrive a volte la funzione come testo (sezione 1).
- Le domande su periodi di date sono il punto debole di Small anche con il calendario.
- I dati dell'azienda si leggono all'avvio: dopo una modifica va riavviato l'agente.
- Il calendario copre 21 giorni: per date più lontane il modello ha solo l'orario settimanale e «chiusa nelle festività nazionali».

## 7. Dove sono le cose

- **Codice:** `examples/mistral-voice/src/engine/cascade/` (`cascade-engine.ts`, `opening-hours.ts`, `spoken-numbers.ts`, `mistral-adapters.ts`), opzioni in `src/config.ts`.
- **Documenti:** `docs/f2-prova.md` (diario completo di F2), questo report.
- **Server di prova:** `root@172.22.10.205`, container `poc-mistral`, repository in `/root/poc`. È sul ramo `claude/phase-0b-cascade`, che contiene F2. L'agente è fermo.
- **Dati riservati:** le trascrizioni delle telefonate non sono mai salvate. Le registrazioni 3CX sono in `examples/mistral-voice/recordings`, ignorata da git, e sono state analizzate solo numericamente. Le risposte sintetiche del banco di prova sono in `results/`, ignorata da git.
