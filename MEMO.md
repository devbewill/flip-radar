# Flip Radar + FlipRadarSniper — Memo di Architettura e Uso

> Guida rapida per ricordare com'è costruito il sistema, come funziona la formula di sniping v3.2 e come si usa / mantiene senza sforzo.

---

## 1. Architettura complessiva (2 pezzi + sync automatico)

```text
[Undermine Exchange + Wowhead Forever]
        │  Cron ogni 2 min (ETag 304 = 0 scritture KV)
        ▼
[Cloudflare Worker: flip-radar (v3.2.0)]
  https://flip-radar.sedprc.workers.dev
  ├─ Dashboard Web (public/)         → snipe/flip/reset orari + bottone "In-Game List"
  ├─ GET /api/state                  → stato live + stats + opportunities
  ├─ GET /api/addon-targets          → stringa compatta FR1:... (copia-incolla manuale)
  └─ GET /api/addon-data.lua         → file Lua pronto con i 150 target + soglie v3
        │
        │  Timer systemd ogni 15 min (flip-radar-addon.timer)
        │  scripts/sync-addon.sh --pull (git pull + download Data.lua)
        ▼
[/home/ste/Projects/flip-radar/FlipRadarSniper/]  ◄── symlinkato in:
  ├─ ~/code/wow-addons/FlipRadarSniper
  └─ ~/Games/battlenet/.../World of Warcraft/_forever_/Interface/AddOns/FlipRadarSniper
        │
        ▼
[WoW Forever in-game: FlipRadarSniper v1.0.0]
  Scansiona i 150 target in 3 batch da 50 (~2-3s/giro in VERO REALTIME)
  Verifica order book live → Beep → Compra manuale con [Spazio]
```

**Perché due pezzi?**
- L'API pubblica Blizzard/Undermine si aggiorna solo **~1 volta all'ora**: perfetta per calcolare storico 14gg, liquidità reale e soglie giuste 24/7 su Cloudflare, ma troppo lenta per i veri fat-finger da 5 secondi.
- L'addon Lua in-game usa `C_AuctionHouse.SearchForItemKeys` a **blocchi di 50 item per query**: controlla i **150 item più liquidi ogni 2–3 secondi** in vero realtime usando le soglie già calcolate da `flip-radar`.

---

## 2. Come funziona la Formula Sniper v3.2 (`lib/core.mjs`)

Combina il meglio di **TSM Classic**, **PaxtionHouse Forever**, **AHSniper** e l'analisi dell'order book di **Flip Radar**:

### Lane 0 — `VENDOR` (Rischio Zero)
- Parsa `Sell Price` direttamente dal tooltip HTML di Wowhead (`parseVendorSell`, `metaVersion: 4`, 0 fetch extra).
- Somma tutti gli scalini del book sotto `vendorSell` (stile `BVCompute` di AHSniper).
- Se il profitto garantito è **`≥ 25s`** (`VENDOR_SNIPE.minProfitCopper`) e l'item non è BoP → passa subito in **`STRICT`** (`archetype: 'VENDOR'`, `P(sell) = 1.0`, 0% AH cut, 0 deposit).

### Lane 1 — `FLIP SNIPE` (Order-Book + Anti-Trap)
1. **Triple Conservative Anchor (`A`):**
   - Calcola la **mediana 14 giorni pesata esponenzialmente** con half-life 7 giorni (`w = 0.5^(age/7)`, stile PaxtionHouse) da `daily.json`.
   - `A = min(wallPrice, recentMedian, weightedDailyMedian)`
   - Prezzo di uscita sicuro: `safeExit = floor(A × 0.99)`.
2. **Curva progressiva TSM (`tsmMaxBuyPct`, `tsmMinRoiPct`, `tsmMinStepPct`):**
   - Item economici (`≤ 2g`): soglia severa (`≤ 60%` fast / `≤ 52%` medium / `≤ 45%` slow), ROI min `35%–55%`.
   - Item costosi liquidi (`50g–200g+`): soglia più permissiva (`77%–84%`), ROI min `14%–22%`, gap min `14%–16%`, per non perdere flip liquidi da `+30g`.
   - Nessun taglio inferiore sul prezzo (`< 3%` rimosso) così i veri fat-finger (`100g → 1g`) passano sempre.
3. **Coerenza del Muro (Anti-Troll):**
   - Richiede **≥ 2 listing** (e ≥ 3 unità fast / ≥ 2 slow) raggruppati entro **`+30%` da `wallPrice`** (`wallClusterListings`, `wallClusterUnits`). Un singolo troll lontanissimo non conferma il muro.
4. **Deposit-Risk Gate (Classic 24h = 30% di `vendorSell`):**
   - `deposit24h = floor(vendorSell × 0.30) × buyUnits`
   - Relist stimati: `1×` (fast), `2×` (medium), `3×` (slow).
   - Richiede `netProfitBatch >= deposit24h` **e** profitto aggiustato `adjNetProfitBatch >= 50s`.
5. **Liquidità misurata + Price-Bounce `ups` + Anti-Trap:**
   - Da `daily.json` (14gg) + `obsStore` (osservazioni live tra scan).
   - Traccia sia il calo quantità a prezzo stabile (`absorbed`) sia i **rimbalzi del floor > +2%** (`priceUps` = l'asta più bassa è stata comprata).
   - Scarta **Dead Stock** (≥10gg listato, 0 assorbito, <2 ups) e **Falling Knife** (trend ≤ −25%).
6. **Pre-filtro cache (`preselectCandidates`):**
   - Salta a monte gli item già noti in `metaCache`/`dailyCache` come BoP, grigi, bianchi non-materiali, BoE `ilvl < 40`, dead stock, falling knife o spike finti — liberando i **32 slot** di Cloudflare per item reali.
7. **Ordinamento per Expected Value (`EV`):**
   - `EV = adjNetProfitBatch × P(sell)` (con `P(sell) ∈ [0.20, 0.95]`, oppure `1.0` per `VENDOR`).

---

## 3. Cosa sono i 150 Target (`FlipRadarSniper/Data.lua`)

Ogni scan del Worker seleziona automaticamente i **150 oggetti più liquidi, scambiati e redditizi** del reame (consumabili, erbe, materiali crafting, BoE endgame, item in `STRICT`/`BALANCED`) e calcola per ciascuno:
- `max`: prezzo massimo d'acquisto v3 (con floor `vendorSell - 1c`);
- `anc`: ancora conservativa;
- `v`: prezzo di vendita NPC (`vendorSell`);
- `liq`: score liquidità 0–100.

**Perché 150?** `C_AuctionHouse.SearchForItemKeys` accetta **50 item per chiamata** → 150 item = **3 richieste** = giro completo ogni **~2–3 secondi** in tempo reale.

Quando un item dei 150 scende sotto `max` (o sotto `v`), l'addon in-game esegue subito una `SendSearchQuery` per verificare **dal vivo in quel secondo** che il muro dietro esista davvero (e che il deposit sia coperto) prima di suonare il beep.

---

## 4. Come si usa ogni giorno

### Dashboard Web (fuori gioco / mobile)
- Apri https://flip-radar.sedprc.workers.dev
- Nel footer controlli subito la versione attiva: **`Flip Radar UI v3.2.0 · Engine v3.2.0`**.
- Tab **🎯 TSM Sniper** = solo snipe puliti (`STRICT` + `VENDOR`).
- Tab **⚡ Balanced** = quasi-snipe / reset (es. undercut share 30–45%).
- Tab **🔍 Rejected / Audit** = tutti i book scartati con i motivi esatti.
- Bottone **📋 In-Game List** = copia la stringa `FR1:...` per eventuale import manuale in WoW.

### Addon In-Game (`FlipRadarSniper`)
1. Parcheggia il pg all'Auction House e aprila: la finestra si apre da sola di fianco (altrimenti `/frs` o `/flipradar`).
2. Premi **`START SCAN`**: scansiona i 150 target in loop continuo.
3. Al beep, premi **`Spazio`** (o clicca **`BUY [SPACE]`**):
   - Item singolo: **1 pressione** → comprato.
   - Commodity: **1ª pressione** chiede quota al server (annulla in automatico se il prezzo è salito > +2% o oltre `max`) → **2ª pressione** (`CONFIRM [SPACE]`) compra.
   - Acquisto **100% manuale** (conforme alle regole Blizzard).
4. Se tieni WoW aperto molte ore, fai un **`/reload`** ogni tanto per caricare il `Data.lua` appena sincronizzato in background (oppure usa **`IMPORT`** con copia-incolla dal sito).

Comandi slash in gioco: `/frs`, `/flipradar`, `/frs start`, `/frs stop`, `/frs status`.

---

## 5. Percorsi, Symlink e Automazione su questa macchina

| Risorsa | Percorso |
| --- | --- |
| Repo principale | `/home/ste/Projects/flip-radar` (`git@github.com:devbewill/flip-radar.git`) |
| Sorgenti addon | `/home/ste/Projects/flip-radar/FlipRadarSniper/` |
| Dati target auto-sincronizzati (gitignored) | `/home/ste/Projects/flip-radar/FlipRadarSniper/Data.lua` |
| Symlink WoW AddOns | `/home/ste/Games/battlenet/drive_c/Program Files (x86)/World of Warcraft/_forever_/Interface/AddOns/FlipRadarSniper` |
| Symlink accanto a `fst` | `/home/ste/code/wow-addons/FlipRadarSniper` *(escluso in `.git/info/exclude` di `fst`)* |
| Timer systemd (ogni 15 min) | `~/.config/systemd/user/flip-radar-addon.timer` + `.service` |
| Log sync automatico | `~/.local/state/flip-radar-sniper/sync.log` |
| Credenziali Wrangler (Cloudflare) | `~/.config/.wrangler/config/default.toml` |

---

## 6. Comandi rapidi di manutenzione

```bash
cd /home/ste/Projects/flip-radar

# Test unitari JS + controllo sintassi Lua 5.1
npm test
luac5.1 -p FlipRadarSniper/*.lua

# Deploy su Cloudflare Workers
npm run cf:deploy

# Sync manuale immediato di Data.lua
npm run sync:addon

# Reinstalla symlink + timer systemd (es. dopo cambio cartella WoW)
npm run install:addon

# Verifica timer systemd e log
systemctl --user status flip-radar-addon.timer
tail -f ~/.local/state/flip-radar-sniper/sync.log

# Avvio dashboard in locale (porta 4322)
npm start
```
