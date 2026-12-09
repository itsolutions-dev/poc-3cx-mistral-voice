# F2: configurazione di prova e regole del prompt

Ramo `claude/f2-defaults`, da `claude/phase-0b-cascade`. Segue `docs/poc-0b-experiments.md` (raccomandazione per i default di F2).
Legenda: **[M]** misurato, **[D]** dedotto.

> I default non cambiano: `config.yaml` resta 160/50 e `mistral-small-2603`. Le prove usano `config-f2.yaml`.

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

### Prova al telefono (passo 2, non ancora fatto)

- Stessi copioni delle 8 telefonate di prova, alternando `config.yaml` e `config-f2.yaml` nella stessa fascia oraria, dal server.
- Misure: `yarn report` e `yarn analyze-turns` (lato agente, tratta 1, tagli prematuri, parole dopo la conferma), più l'ascolto: l'agente ha capito le domande come oggi?
- Criteri: lato agente p50 almeno 80 ms meglio di oggi, non più tagli prematuri, nessuna risposta sbagliata per colpa della trascrizione. Ripiego: 80 ms con le soglie predefinite.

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
