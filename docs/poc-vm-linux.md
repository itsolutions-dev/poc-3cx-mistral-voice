# Misure su una VM Linux

Le prime misure (`docs/poc-results.md`) sono state fatte su un portatile Windows di sviluppo, con agente e bot sulla
stessa macchina. Questa procedura ripete le misure di concorrenza con l'**agente su una VM Linux** e il **bot sul PC**,
per avere il costo per chiamata su un host simile alla produzione.

Comandi Linux per Ubuntu 24.04; comandi Windows per PowerShell sul PC.

## 1. La VM

| Voce | Valore |
|---|---|
| Sistema | Ubuntu Server 24.04 LTS, x64 |
| CPU / RAM | 4 vCPU, 4 GB (dimensione di prova: serve a misurare il costo per chiamata, non è il dimensionamento finale) |
| Disco | 20 GB |
| Posizione | data center UE, il più vicino possibile al PBX `inxpire.my3cx.eu` |
| Rete in uscita | HTTPS e WebSocket verso il PBX (porta web del PBX) e verso `api.mistral.ai`; HTTPS, WebSocket **e UDP** verso `livekit.mistral.ai`. Mistral non documenta le porte UDP: lasciare libero l'UDP in uscita |
| Rete in ingresso | solo SSH dal PC |
| Orologio | NTP attivo (le misure di agente e bot si abbinano per finestra temporale) |

Controllo dell'orologio, sulla VM e sul PC:

```bash
timedatectl            # "System clock synchronized: yes"
```

```powershell
w32tm /query /status   # "Source" diverso da "Local CMOS Clock"
```

## 2. Installazione sulla VM

```bash
sudo apt-get update && sudo apt-get install -y git curl ca-certificates tmux
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version         # v24.x
sudo corepack enable   # Yarn 4 è fissato nel repo (.yarn/releases)
```

## 3. Copia del codice e della configurazione

Il branch `claude/festive-franklin-m4df6i` può non essere aggiornato su GitHub; un bundle copia esattamente quello che c'è sul PC.

Sul PC (dalla radice del repo):

```powershell
git bundle create $env:TEMP\poc.bundle claude/festive-franklin-m4df6i
scp $env:TEMP\poc.bundle utente@VM:~/
scp examples\mistral-voice\config.yaml utente@VM:~/
```

`config.yaml` non contiene segreti. I prompt WAV non servono sulla VM: li usa solo il bot.

Sulla VM:

```bash
git clone -b claude/festive-franklin-m4df6i ~/poc.bundle ~/poc
cd ~/poc
yarn install
cp ~/config.yaml examples/mistral-voice/config.yaml
cd examples/mistral-voice
yarn build && yarn lint && yarn test
```

## 4. Segreti

Solo come variabili d'ambiente della sessione, senza scriverli su file. `read -s` non li mostra a schermo e non finiscono nella history:

```bash
read -rsp 'MISTRAL_API_KEY: ' MISTRAL_API_KEY && export MISTRAL_API_KEY && echo
read -rsp 'TCX_AGENT_APP_SECRET: ' TCX_AGENT_APP_SECRET && export TCX_AGENT_APP_SECRET && echo
```

La chiave Mistral deve essere di proprietà di un utente: le chiavi di service account ricevono 403 sulle sessioni vocali.
`TCX_BOT_APP_SECRET` non serve sulla VM.

## 5. Benchmark offline (gratuito)

Misura il costo del solo codice audio su Linux, da confrontare con Windows (nessuna sessione Mistral, nessuna chiamata):

```bash
yarn bench --calls 5,10,20 --duration 30
```

## 6. Prove di concorrenza (sessioni Mistral fatturate)

**Prima di iniziare, fermare l'agente sul PC**: due processi con lo stesso Client ID `aiagent` si contendono le chiamate.

Sulla VM, in `tmux` (la sessione sopravvive alla chiusura di SSH):

```bash
tmux new -s agent
cd ~/poc/examples/mistral-voice
yarn start 2>&1 | tee agent.log
# attendere la riga "agent ready"; staccare con Ctrl-b d
```

Le variabili d'ambiente vanno impostate dentro la sessione `tmux` (punto 4), oppure prima di crearla.

Sul PC, una prova alla volta:

```powershell
cd examples\mistral-voice
yarn loadtest --scenario concurrency --calls 5 --duration 180
yarn loadtest --scenario concurrency --calls 10 --duration 180
```

Oltre 10 chiamate Mistral oggi risponde 429 (limite di 10 sessioni contemporanee dell'organizzazione).

Facoltativo, per vedere la CPU per thread durante la prova, in un'altra finestra SSH: `htop`, filtro `F4` → `index.ts`, tasto `H` per mostrare i thread.
I valori registrati nel report vengono comunque dal processo stesso (`process_sample` ogni secondo).

Fine prove: `tmux attach -t agent`, poi Ctrl-C.

## 7. Report

Copiare i JSONL della VM nella cartella `results` del PC e rigenerare il report:

```powershell
scp "utente@VM:~/poc/examples/mistral-voice/results/*.jsonl" examples\mistral-voice\results\
cd examples\mistral-voice
yarn report
```

Le righe dei nuovi run compaiono nelle tabelle accanto a quelle del portatile; la tabella "Host di misura" mostra anche la VM.
`yarn report` riscrive tutto `docs/poc-results.md`: la sezione "Conclusioni" va reinserita.

## Cosa guardare

| Misura | Sul portatile Windows | Atteso per dire "adeguato" |
|---|---|---|
| CPU agente per chiamata | ≈ 0,3 core | da misurare: base del dimensionamento |
| Ritardo event loop p99 a 10 chiamate | picchi 300–430 ms | sotto 50 ms a regime |
| Overflow del buffer d'uscita a 10 chiamate | 56–131 | 0 |
| Frame del chiamante scartati a 10 chiamate | 0,5–1% | ≈ 0 |
| Join WebRTC | 9–13 s in 15 sessioni su 27 | se resta uguale, la causa non è il PC né la sua rete |
