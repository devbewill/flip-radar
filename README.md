# Flip Radar — Architettura e Funzionamento

Dashboard locale in **tempo reale** per individuare **snipe** e **flip** sulla Casa d'Aste di **World of Warcraft Classic Forever** (`euf/pve-alliance`), costruita riutilizzando le API di **Undermine Exchange** e i metadati **Wowhead Classic**.

Zero dipendenze esterne: **Node.js ≥ 22 nativo** (HTTP + `fetch` + Server-Sent Events) e frontend vanilla ES Modules.

---

## 1. Architettura generale

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Fonti esterne (interrogate SOLO lato server — API key mai esposta)     │
│                                                                         │
│  • Undermine Exchange API (https://api.undermine.exchange)              │
│      1. GET /v1/realm/:region/:realm/items.json   (con ETag 304)        │
│      2. GET /v1/realm/:region/:realm/items/:id/now.json (order book)    │
│  • Wowhead Classic Tooltip API                                          │
│      3. GET /classic/tooltip/item/:id  (nome, icona, qualità, tooltip)  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Backend locale Node.js — http://127.0.0.1:4322                         │
│                                                                         │
│  • server.mjs                                                           │
│      - HTTP server + static files (public/)                             │
│      - Polling automatico ETag ogni 60s                                 │
│      - Coalescing scansioni + diff tra snapshot (NUOVO / RIBASSO)       │
│      - Streaming real-time via Server-Sent Events (/api/stream)         │
│                                                                         │
│  • lib/engine.mjs                                                       │
│      - Pre-selezione a 4 pool (~8.000 item → 50 candidati)              │
│      - Fetch parallelo degli order book (concurrency = 6)               │
│      - Rilevamento scalino/gap, target prudente, score 0-100 e motivi   │
│                                                                         │
│  • lib/meta.mjs                                                         │
│      - Risoluzione metadati Wowhead + classificazione categoria         │
│      - Cache su disco (.cache/item-meta.json, seed da ../blog)          │
│                                                                         │
│  • .cache/                                                              │
│      - last-scan.json (caricamento immediato al riavvio)                │
│      - item-meta.json (cache persistente metadati item)                 │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │  SSE (/api/stream) + REST (/api/*)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Frontend Dashboard (public/index.html · app.js · styles.css)           │
│                                                                         │
│  • Aggiornamento live automatico senza reload (EventSource SSE)         │
│  • Progress bar live durante la scansione + timer età snapshot AH       │
│  • KPI, filtri istantanei (archetipo, budget, profitto, liquidità)      │
│  • Price Ladder visuale dell'order book (COMPRA | GAP | MURO X)         │
│  • Copia nome 1-click, "Segna come preso" (localStorage), alert audio   │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Struttura del progetto

| File | Responsabilità |
|---|---|
| `server.mjs` | Server HTTP, gestione polling `ETag`, SSE `/api/stream`, REST API, diff tra snapshot e persistenza dell'ultima scansione. |
| `lib/engine.mjs` | Cuore analitico: chiamate a Undermine, pre-filtro a 4 pool, analisi order book (`analyzeOrderBook`), scoring 0–100, archetipi, motivazioni e avvisi. |
| `lib/meta.mjs` | Fetch metadati Wowhead Classic, deduzione categoria/liquidità (`Consumabile`, `Materiale`, `Ricetta`, `Equip BoE`, `Altro`) e cache locale. |
| `public/index.html` | Struttura della dashboard (topbar live, KPI, spiegazione algoritmo, barra filtri, feed alert, cards). |
| `public/app.js` | Client SSE, rendering delle opportunity card e del Price Ladder, filtri/ordinamento istantanei, Web Audio ping, stato "presi" in `localStorage`. |
| `public/styles.css` | Stile editorial/terminal ad alto contrasto (dark/light), responsive, colori rarità WoW e badge archetipi. |
| `package.json` | Script `npm start` / `npm run dev` (zero dipendenze esterne). |
| `.gitignore` | Esclude `.undermine-key`, `.cache/` e file locali. |

---

## 3. Come funziona il "tempo reale"

L'Auction House di Blizzard pubblica uno snapshot periodico letto da Undermine Exchange. Per reagire **subito** appena arriva un nuovo snapshot senza sprecare chiamate API:

1. **Check leggero con `ETag` (`If-None-Match`) ogni 60 secondi:**
   - Se lo snapshot non è cambiato, Undermine risponde `304 Not Modified` e il server invia ai browser solo un evento SSE `heartbeat` (aggiornando il countdown).
   - Appena lo snapshot cambia, parte automaticamente la scansione dei 50 order book in parallelo (~5 secondi).
2. **Push live via Server-Sent Events (`/api/stream`):**
   - Durante la scansione, il server invia eventi `progress` (`Analizzati 24/50 order book…`) che muovono la progress bar in tempo reale.
   - Al termine invia `scan_complete` con il nuovo stato completo: tutte le tab aperte si aggiornano istantaneamente.
3. **Rilevamento novità e alert:**
   - Ogni scansione viene confrontata con la precedente per `itemId`:
     - item mai visto prima → badge **`NUOVO`**;
     - stesso item ma `minBuyout` sceso → badge **`RIBASSO −Xg`**.
   - Se un nuovo elemento è classificato **`🎯 Snipe puro`**, compare nella fascia alert in alto e (se `🔔 Suono ON`) scatta un breve segnale acustico via Web Audio API.
4. **Scansione manuale:** il bottone **`↻ Scansiona ora`** chiama `POST /api/scan?force=1` bypassando l'`ETag` (con coalescing lato server se c'è già una scansione in corso).

---

## 4. Logica TSM Sniper (7 cancelli anti-rumore & anti-trappole)

Ispirata alle formule di sniping di **TradeSkillMaster (TSM)** (`min(0.5 * dbmarket, 0.4 * dbregionmarketavg)`, filtri qualità/ilvl, ignore list e gestione rischio anti-crash), adattata agli Order Book reali di Undermine Exchange.

**Principio base:** *meglio 0 risultati che 40 falsi affari*. La vista di default (**🎯 TSM Sniper**) mostra **solo** gli oggetti che superano tutti i cancelli rigidi:

1. **Zero spazzatura & Item Level (TSM Quality + ilvl filter):**
   - Scarta sempre **grigi (`q0`)**, **BoP**, e **bianchi (`q1`) non materiali/consumabili** (in Classic erbe, minerali, pozioni e polveri sono bianchi, quindi i bianchi sono ammessi *solo* se classificati Materiale/Consumabile).
   - Scarta **Equip BoE** con `ilvl < 40` (salvo Rari/Epici) per eliminare le trappole di basso livello invendibili.
2. **Doppia Ancora Conservativa (stile TSM `min(Muro X, Mediana)`):**
   - Il prezzo di acquisto deve stare **contemporaneamente** sotto entrambe le ancore:
     - Materiali / Consumabili: `minBuyout ≤ 72%` di `min(wallPrice, recentMedian)` (**almeno −28%**).
     - Equip BoE / Ricette / Altro: `minBuyout ≤ 62%` di `min(wallPrice, recentMedian)` (**almeno −38%**).
3. **Scalino netto sull'Order Book:** salto netto `≥ 22%` (Materiali/Consumabili) o `≥ 30%` (Equip/Ricette) tra il lotto sottocosto e il muro successivo `X`.
4. **Isolamento (Anti-Crash) + Solidità del Muro:** al massimo **1–2 venditori** sottocosto (`≤ 30%` delle unità del book) e muro reale dietro (`≥ 4` unità per liquidi, `≥ 2` listini per lenti).
5. **Profitto netto minimo + ROI minimo (dopo il 5% AH cut):**
   - Qualsiasi affare con profitto netto del lotto **≥ +1g** (`10.000` rame).
   - ROI minimo: **≥ +28%** su Materiali / Consumabili, **≥ +45%** su Equip / Ricette / Altro.
6. **Target di rivendita prudente:** `safeExit = round(min(wallPrice, recentMedian) × 0.99)`.
7. **Ignore List persistente (stile TSM):** bottone `🚫 Ignora` su ogni card salvato in `.cache/ignore-list.json` (`POST /api/ignore` / `DELETE /api/ignore/:id`).

### Le 3 viste della dashboard
- **🎯 TSM Sniper (default):** solo i veri affari che superano tutti i 7 cancelli (spesso `0–4` per snapshot).
- **⚡ Bilanciato:** soglie leggermente più aperte per piccoli reset di mercato.
- **🔍 Scartati / Audit:** mostra i candidati scartati indicando esattamente **quali cancelli TSM hanno fallito**.

---

## 5. Endpoint HTTP del server locale

| Metodo & Path | Scopo |
|---|---|
| `GET /` | Dashboard web (`public/index.html`) |
| `GET /api/stream` | Stream SSE live (`state`, `progress`, `heartbeat`, `scan_complete`, `scan_error`) |
| `GET /api/state` | Snapshot JSON corrente (stats, opportunities, history, timers) |
| `POST /api/scan?force=1` | Forza una scansione live immediata |
| `GET /api/health` | Stato del server e numero di client SSE connessi |

---

## 6. Funzionalità della Dashboard UI

- **Price Ladder visivo:** mostra in fila i livelli reali del book — in viola (`#bf7dff`) i listini da comprare (`COMPRA`), il divisore **`▲ GAP +XX% ▲`** e poi il **MURO X** con la mediana storica di fianco.
- **Filtri istantanei (client-side):** tab `Tutti` / `🎯 Solo Snipe` / `⚡ Snipe + Reset`, ricerca per nome o ID, `Budget max (g)`, `Profitto min (g)`, ordinamento (`Score`, `Gap %`, `Profitto`, `ROI %`, `Costo`), toggle `Escludi Ricette / Equip BoE`.
- **Workflow rapido in gioco:**
  - `📋 Copia nome per AH`: copia il nome esatto negli appunti per incollarlo subito nella Casa d'Aste.
  - `✓ Segna come preso`: salva `itemId → minBuyout` in `localStorage` e lo nasconde finché il prezzo minimo non cambia in un nuovo snapshot.
  - Link diretti `Wowhead ↗` e `Undermine ↗`.

---

## 7. Avvio locale e Deploy su Cloudflare Workers (Free Plan)

### In locale (Node.js ≥ 22)
```bash
npm start
```
Apri **`http://127.0.0.1:4322`**.

### Deploy su Cloudflare Workers (100% gratuito, Cron 24/7 + KV)
Il progetto include `worker.mjs` + `wrangler.jsonc` per girare direttamente su **Cloudflare Workers Free** (Static Assets + Workers KV + Cron Trigger `*/2 * * * *` con check `ETag` e zero scritture KV su `304`):
```bash
npx wrangler login
npx wrangler secret put UNDERMINE_API_KEY
npm run cf:deploy
```

### Configurazione API Key Undermine (in ordine di priorità)
1. Variabile d'ambiente `UNDERMINE_API_KEY`
2. File `.undermine-key` (gitignorato) nella root del progetto con dentro la chiave API
3. Fallback opzionale su `../blog/.undermine-key`

### Variabili d'ambiente opzionali
| Variabile | Default | Descrizione |
|---|---|---|
| `PORT` | `4322` | Porta HTTP locale |
| `HOST` | `127.0.0.1` | Indirizzo di bind |
| `FLIP_REGION` | `euf` | Regione Undermine (`euf` = Forever EU) |
| `FLIP_REALM` | `pve-alliance` | Ruleset/fazione |
| `FLIP_POLL_MS` | `60000` | Intervallo controllo `ETag` (ms) |
| `FLIP_INSPECT_LIMIT` | `50` | Numero di order book (`now.json`) ispezionati a ogni snapshot |
| `FLIP_MIN_STD` | `5000` | Mediana minima in rame (`5000` = 50s) |
| `FLIP_MIN_MARGIN` | `15` | Sconto % minimo sotto la mediana |
| `FLIP_MIN_PROFIT` | `1000` | Profitto netto minimo per unità (`1000` = 10s) |
| `FLIP_MIN_QTY` | `3` | Quantità minima totale nel book |
