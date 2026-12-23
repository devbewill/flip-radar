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

## 4. Logica di rilevamento ("Order-Book Gap & Snipe")

L'obiettivo è riconoscere il **flip reale** (*tutti vendono al prezzo `X`, qualcuno ha postato pochi pezzi molto più in basso*) ed evitare i falsi positivi di un semplice confronto con la mediana (es. decine di venditori che stanno già ribassando tutti insieme).

### Fase 1 — Pre-selezione a 4 pool (`preselectCandidates`)
Su tutti i ~8.000 item di `items.json` vengono filtrati solo gli oggetti con:
- `price > 0`, `quantity ≥ 3` (evita item con un solo venditore),
- `recentMedian ≥ 50s` (`FLIP_MIN_STD`), sconto `≥ 15%` (`FLIP_MIN_MARGIN`),
- `price ≥ 3%` della mediana (scarta rumore/errori estremi),
- profitto unitario stimato `≥ 10s` (`FLIP_MIN_PROFIT`).

I migliori **50 candidati** (`FLIP_INSPECT_LIMIT`) da ispezionare su `now.json` vengono selezionati combinando **4 pool**:
1. **Pool A (36%):** profitto assoluto × `log10(quantità)` → cattura i grossi guadagni in oro.
2. **Pool B (28%):** mercato ad alto volume (`qty ≥ 30`) per sconto × `log10(qty)` → cattura consumabili, erbe e materiali liquidi.
3. **Pool C (22%):** buona liquidità (`qty ≥ 10`) per sconto %.
4. **Pool D (residuo):** anomalie pure per sconto % massimo su qualunque item con `qty ≥ 3`.

### Fase 2 — Analisi dell'Order Book reale (`analyzeOrderBook`)
Per ogni candidato viene scaricato `now.json` (tutti i listini `prezzo × quantità` ordinati dal più basso al più alto).

Il motore testa tutti i possibili punti di taglio `k = 1..6` (cioè comprare i primi `k` livelli di prezzo del book):
- **`wallPrice` (Muro `X`):** prezzo del livello `auctions[k]`, subito dopo il lotto sottocosto.
- **`safeExit` (Target di rivendita conservativo):**
  ```text
  safeExit = round(min(wallPrice, recentMedian) × 0.99)
  ```
  Non supera **mai** né il muro reale del book né la mediana storica (undercut dell'1% per vendere rapidamente).
- **Verifica di profittabilità di ogni singolo livello:** tutti i livelli `0..k-1` devono avere `price < safeExit × 0.95` (non include mai unità in perdita nel lotto).
- **Calcolo netto reale (dopo il 5% di cutoff Casa d'Aste):**
  ```text
  buyCost        = Σ (price_i × qty_i)   per i = 0..k-1
  netProfitBatch = round(buyUnits × safeExit × 0.95) − buyCost
  roiPct         = (netProfitBatch / buyCost) × 100
  stepJumpPct    = (wallPrice − auctions[k-1].price) / wallPrice × 100
  undercutShare  = buyUnits / totalQty
  ```
Tra i tagli validi sceglie quello che massimizza la nettezza dello scalino (`stepJumpPct`), l'isolamento (`1 − undercutShare`) e la solidità del muro (`wallUnits`). Se nessun taglio presenta uno scalino netto, valuta comunque il fallback rispetto a `recentMedian` (penalizzato nello score).

### Fase 3 — Scoring trasparente (0–100 punti)
Ogni card mostra il punteggio complessivo e il breakdown sui **4 pilastri**:

| Pilastro | Max | Cosa premia |
|---|---:|---|
| **Anomalia Book (`Gap`)** | `35` | Ampiezza dello scalino (`stepJumpPct`), bassa frazione sottocosto (`undercutShare`), muro solido dietro (`wallUnits`). |
| **Conferma Storica (`Med`)** | `20` | Il muro del book `wallPrice` è confermato dalla mediana storica `recentMedian` (evita muri artificialmente gonfiati). |
| **Profitto & ROI (`€`)** | `25` | ROI netto del lotto (fino a 60%+) e guadagno assoluto in oro (scala logaritmica). |
| **Liquidità (`Liq`)** | `20` | Quantità totale in asta, numero di listini e categoria (`Consumabile`/`Materiale` > `Altro` > `Ricetta`/`Equip BoE`). |

### Fase 4 — Archetipi e motivazioni esplicite
- **`🎯 Snipe puro`:** scalino `≥ 18%`, gap dal minimo `≥ 20%`, `≤ 35%` del book sottocosto, `1–3` listini da comprare, muro con `≥ 2` unità. *(Il caso "flip perfetto".)*
- **`⚡ Reset leggero`:** scalino `≥ 10%`, `≤ 50%` del book sottocosto, `≤ 5` listini da comprare, muro con `≥ 2` unità.
- **`📉 Sotto mediana`:** prezzo sotto mediana ma con book graduale/affollato (nessuno scalino netto; score cappato a 58 in fallback).

Per ogni item il motore genera:
- **Motivazioni (`reasons`):** numeri esatti del lotto da comprare, del muro `X`, del target conservativo e del guadagno netto.
- **Avvisi (`warnings`):** segnala esplicitamente categorie a rotazione lenta (`Ricetta`, `Equip BoE`), muri più alti della mediana, quote sottocosto alte (`> 45%`), lotti grandi (`> 25` unità) o item recenti di WoW Forever non ancora su Wowhead Classic.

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

- **Price Ladder visivo:** mostra in fila i livelli reali del book — in rosa i listini da comprare (`COMPRA`), il divisore **`▲ GAP +XX% ▲`** e poi il **MURO X** con la mediana storica di fianco.
- **Filtri istantanei (client-side):** tab `Tutti` / `🎯 Solo Snipe` / `⚡ Snipe + Reset`, ricerca per nome o ID, `Budget max (g)`, `Profitto min (g)`, ordinamento (`Score`, `Gap %`, `Profitto`, `ROI %`, `Costo`), toggle `Escludi Ricette / Equip BoE`.
- **Workflow rapido in gioco:**
  - `📋 Copia nome per AH`: copia il nome esatto negli appunti per incollarlo subito nella Casa d'Aste.
  - `✓ Segna come preso`: salva `itemId → minBuyout` in `localStorage` e lo nasconde finché il prezzo minimo non cambia in un nuovo snapshot.
  - Link diretti `Wowhead ↗` e `Undermine ↗`.

---

## 7. Avvio e configurazione

```bash
npm start
```
Apri **`http://127.0.0.1:4322`**.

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
