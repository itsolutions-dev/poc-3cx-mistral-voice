import type { AvailabilitySummary, CascadeProbeSummary, ConcurrencyRun, Distribution, InterruptionRun, InterruptionSummary, Report } from './aggregate.ts';

const DASH = '—';

function ms(v: number | null): string {
    return v === null ? DASH : `${Math.round(v)} ms`;
}

function num(v: number | null, unit = '', digits = 1): string {
    return v === null ? DASH : `${v.toFixed(digits)}${unit}`;
}

function dist(d: Distribution): string {
    return d.n === 0 ? `n=0` : `n=${d.n}, p50 ${ms(d.p50)}, p95 ${ms(d.p95)}, max ${ms(d.max)}`;
}

function counts(map: Map<string, number>): string {
    if (map.size === 0) return 'nessuno';
    return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join('; ');
}

function iso(ts: number | null): string {
    return ts === null || !Number.isFinite(ts) ? DASH : new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

function concurrencySection(runs: readonly ConcurrencyRun[]): string {
    if (runs.length === 0) return '_Nessuna esecuzione registrata._ Eseguire `yarn loadtest --scenario concurrency --calls 5|10|20`.\n';
    const header = '| Run | Chiamate | Inizio (UTC) | Bot avviate / fallite | CPU agente media / p95 / max (% di un core) | RSS max | Ritardo event loop p99 max | Max buco tra frame in uscita (p95 sulle chiamate) | Overflow buffer |\n|---|---|---|---|---|---|---|---|---|\n';
    const rows = runs.map((r) =>
        `| ${r.run.runId} | ${r.run.calls} | ${iso(r.run.start)} | ${r.botCallsStarted} / ${r.botCallsFailed} | ${num(r.cpuAvg)} / ${num(r.cpuP95)} / ${num(r.cpuMax)} | ${num(r.rssMax, ' MB', 0)} | ${num(r.eldP99Max, ' ms')} | ${num(r.outGapP95, ' ms')} | ${r.outputOverflows} |`,
    ).join('\n');
    const errors = runs.map((r) => `- **${r.run.runId}** (${r.run.calls} chiamate) — errori agente: ${counts(r.agentErrors)}. Errori bot: ${counts(r.botErrors)}. Frame del chiamante scartati prima che Mistral li leggesse: ${r.inputFramesDropped}.`).join('\n');
    return `${header}${rows}\n\nErrori per esecuzione:\n\n${errors}\n`;
}

function latencySection(report: Report): string {
    const perRun = report.concurrency.length === 0
        ? ''
        : `\nPer esecuzione:\n\n| Run | Chiamate | End-to-end (bot) | Ponte + Mistral (agente) |\n|---|---|---|---|\n${report.concurrency.map((r) => `| ${r.run.runId} | ${r.run.calls} | ${dist(r.latencyBot)} | ${dist(r.latencyAgent)} |`).join('\n')}\n`;
    return `| Punto di misura | Risultato |\n|---|---|\n| End-to-end, lato bot (fine prompt consegnato al PBX → primo audio dell'agente ricevuto dal PBX) | ${dist(report.latencyOverall.bot)} |\n| Ponte + Mistral, lato agente (fine parlato del chiamante secondo il VAD → primo frame non silenzioso consegnato a 3CX) | ${dist(report.latencyOverall.agent)} |\n${perRun}`;
}

function interruptionRow(s: InterruptionSummary): string {
    const label = s.side === 'bot' ? 'Lato bot (quello che sente il chiamante)' : 'Lato agente (in uscita dal ponte)';
    const stateDelay = s.side === 'agent' ? dist(s.stateChangeDelay) : DASH;
    return `| ${label} | ${s.trials} | ${s.stopped} | ${dist(s.timeToSilence)} | ${stateDelay} |`;
}

function interruptionSection(items: readonly InterruptionSummary[], runs: readonly InterruptionRun[]): string {
    const total = `| Punto di misura | Prove | Agente zittito entro la finestra | Tempo fino al silenzio dell'agente | Barge-in → cambio di stato Mistral |\n|---|---|---|---|---|\n${items.map(interruptionRow).join('\n')}\n`;
    if (runs.length === 0) return total;
    const rows = runs.map((r) =>
        `| ${r.run.runId} | ${iso(r.run.start)} | ${r.bot.stopped} / ${r.bot.trials} | ${dist(r.bot.timeToSilence)} | ${dist(r.agent.timeToSilence)} | ${dist(r.agent.stateChangeDelay)} | ${r.localBargeIns} |`,
    ).join('\n');
    return `${total}\nPer esecuzione (Barge-in gestiti dal ponte > 0 = mitigazione \`bridge.localBargeInMuteMs\` attiva):\n\n| Run | Inizio (UTC) | Bot: zittito / prove | Bot: tempo fino al silenzio | Agente: tempo fino al silenzio | Agente: barge-in → cambio di stato Mistral | Barge-in gestiti dal ponte |\n|---|---|---|---|---|---|---|\n${rows}\n`;
}

function availabilitySection(a: AvailabilitySummary): string {
    const rate = a.probes === 0 ? DASH : `${((a.ok / a.probes) * 100).toFixed(2)}% (${a.ok}/${a.probes})`;
    const callTotal = a.callSessionsReady + a.callSessionFailures;
    const callRate = callTotal === 0 ? DASH : `${((a.callSessionsReady / callTotal) * 100).toFixed(2)}% (${a.callSessionsReady}/${callTotal})`;
    return `| Voce | Valore |\n|---|---|\n| Periodo delle sonde | ${iso(a.firstAt)} → ${iso(a.lastAt)} |\n| Sonde riuscite | ${rate} |\n| Fallimenti per fase | ${counts(a.failuresByStage)} |\n| Fallimenti per codice | ${counts(a.failuresByCode)} |\n| Creazione sessione (REST) | ${dist(a.initMs)} |\n| Join WebRTC | ${dist(a.connectMs)} |\n| Dal join al primo audio dell'agente | ${dist(a.agentReadyMs)} |\n| Host media assegnati | ${counts(a.serverHosts)} |\n| Sessioni avviate durante i test di carico | ${callRate} |\n| ...creazione sessione | ${dist(a.callInitMs)} |\n| ...join WebRTC | ${dist(a.callConnectMs)} |\n`;
}

const STEP_LABEL: Record<string, string> = { stt: 'Trascrizione realtime (fine parlato → turn.end)', llm: 'Chat in streaming (prima parola)', tts: 'Sintesi realtime (primo audio)' };

function pct(ok: number, n: number): string {
    return n === 0 ? DASH : `${((ok / n) * 100).toFixed(2)}% (${ok}/${n})`;
}

export function cascadeProbeSection(c: CascadeProbeSummary): string {
    if (c.rounds === 0) return '_Nessuna sonda della cascata registrata._ Eseguire `yarn probe --engine cascade --interval 300 --duration 86400`.\n';
    const rows = c.steps.map((s) => `| ${STEP_LABEL[s.step] ?? s.step} | ${pct(s.ok, s.probes)} | ${dist(s.ms)} | ${s.step === 'llm' ? DASH : dist(s.connectMs)} | ${counts(s.errorsByCode)} |`).join('\n');
    const errors = c.errors.length === 0
        ? 'Nessun errore.\n'
        : `| Ora (UTC) | Servizio | Codice | Messaggio |\n|---|---|---|---|\n${c.errors.map((e) => `| ${iso(e.ts)} | ${e.step} | ${e.code} | ${e.message.replace(/\|/g, '/').slice(0, 120)} |`).join('\n')}\n`;
    return `Periodo: ${iso(c.firstAt)} → ${iso(c.lastAt)}. Giri completi riusciti (tutti e tre i servizi): ${pct(c.roundsAllOk, c.rounds)}.\n\n| Servizio | Riuscite | Tempo (solo riuscite) | Apertura WebSocket | Errori per codice |\n|---|---|---|---|---|\n${rows}\n\nErrori:\n\n${errors}`;
}

function hostsSection(report: Report): string {
    if (report.hosts.length === 0) return '_Nessuna informazione sugli host._\n';
    const rows = report.hosts.map((h) => `| ${h.process} | ${h.cpuModel} | ${h.cpus} | ${h.totalMemMb} MB | ${h.platform} | ${h.node} |`).join('\n');
    return `| Processo | CPU | Core logici | RAM | Sistema | Node |\n|---|---|---|---|---|---|\n${rows}\n`;
}

function benchSection(report: Report): string {
    if (report.bench.length === 0) return '_Nessun benchmark registrato._ Eseguire `yarn bench`.\n';
    const rows = report.bench.map(({ result: b, host }) => {
        const hostLabel = host === null ? DASH : `${host.cpuModel} (${host.platform.split(' ')[0]})`;
        return `| ${hostLabel} | ${b.calls} | ${b.durationSec} s | ${b.cpuPctAvg.toFixed(1)} / ${b.cpuPctMax.toFixed(1)} | ${b.rssMbMax.toFixed(0)} MB | ${b.eldP99MsMax.toFixed(1)} ms | ${b.pacingLateP99Ms.toFixed(1)} ms |`;
    }).join('\n');
    return `| Host | Chiamate simulate | Durata | CPU media / max (% di un core) | RSS max | Ritardo event loop p99 max | Ritardo dei cicli a 20 ms (p99) |\n|---|---|---|---|---|---|---|\n${rows}\n`;
}

export function renderMarkdown(report: Report, generatedAt: Date, sourceFiles: readonly string[]): string {
    return `# Risultati del prototipo 3CX ↔ Mistral Voice

> File generato da \`yarn report\` (examples/mistral-voice) il ${generatedAt.toISOString()}.
> Non modificare a mano le tabelle: rigenerarle dai file JSONL. Le conclusioni vanno nella sezione finale.

Fonti: ${sourceFiles.length} file JSONL, ${report.sources.events} eventi (${counts(report.sources.byType)}).

## Host di misura

${hostsSection(report)}
## Metodo

- **Topologia.** Due Programmable Extension sullo stesso PBX: l'agente (\`yarn start\`) e un chiamante sintetico (\`yarn loadtest\`) che chiama l'agente con \`makeCall\`, riproduce prompt WAV registrati e ascolta le risposte. I due processi girano separati, così la CPU del bot non entra nelle misure dell'agente.
- **Ritardo dell'event loop.** Misurato con \`monitorEventLoopDelay\` a risoluzione 10 ms: i valori includono i 10 ms del campionamento, quindi circa 10 ms significa event loop libero.
- **Orologi.** Ogni processo usa \`performance.timeOrigin + performance.now()\` (monotono). Le misure lato bot e lato agente non si confrontano tra loro evento per evento: ognuna è calcolata su un solo orologio.
- **Latenza end-to-end (bot).** T0 = istante in cui l'ultimo frame del prompt è consegnato al PBX (\`onceDrained\` dell'AudioWriter); T1 = inizio del primo segmento vocale dell'agente ricevuto (VAD a energia, retrodatato al primo frame sonoro). Include il percorso media del PBX in entrambe le direzioni; esclude la rete PSTN e il telefono.
- **Latenza ponte + Mistral (agente).** T0 = fine dell'ultimo frame sonoro del chiamante (VAD); T1 = primo frame non silenzioso consegnato all'AudioWriter di 3CX. Include il rilevamento di fine turno di Mistral, LLM, TTS e WebRTC.
- **Interruzioni.** Il bot chiede una risposta lunga, attende un ritardo casuale (1,5–3 s) dopo l'inizio della risposta e, se l'agente sta ancora parlando, riproduce un prompt di interruzione. "Tempo fino al silenzio" = dall'inizio dell'interruzione alla fine dell'ultimo frame sonoro dell'agente prima di una pausa di almeno 400 ms. Lato agente si registra anche l'istante del passaggio \`speaking → listening\` riportato da Mistral, su cui il ponte svuota il buffer d'uscita.
- **Disponibilità.** \`yarn probe\` crea periodicamente una sessione sul server configurato, la apre e attende il primo audio del messaggio di benvenuto, poi la chiude. Si registra anche l'host media assegnato (verifica di residenza dei dati).
- **Benchmark offline.** \`yarn bench\` misura solo il costo del nostro codice audio (ricampionamento, framing, VAD, scarto dei silenzi) con timer reali a 20 ms, senza rete né WebRTC. Non sostituisce la misura 1.

## 1. Chiamate contemporanee (5, 10, 20)

${concurrencySection(report.concurrency)}
## 2. Latenza fine frase del cliente → primo audio dell'agente

${latencySection(report)}
## 3. Interruzioni (obiettivo: 20 prove)

${interruptionSection(report.interruptions, report.interruptionRuns)}
## 4. Disponibilità delle sessioni vocali sul server configurato

${availabilitySection(report.availability)}
### 4b. Disponibilità del motore a cascata (\`yarn probe --engine cascade\`)

${cascadeProbeSection(report.cascadeProbe)}
## Benchmark offline del percorso audio del ponte

${benchSection(report)}
## Conclusioni

_Da compilare dopo l'esecuzione delle misure._
`;
}
