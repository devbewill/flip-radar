# Flip Radar — Live TSM Sniper Dashboard (WoW Classic Forever EU)

Real-time Auction House snipe dashboard for **World of Warcraft Classic Forever** (`euf/pve-alliance`), powered by **Undermine Exchange** order books + 14-day daily turnover history and **Wowhead Forever** item metadata.

Zero external dependencies: **Node.js ≥ 22 native** locally and **Cloudflare Workers + KV + Cron** in production (100% Free Plan friendly).

---

## Live Architecture

- **`lib/core.mjs`** — 100% Web-Standard ESM engine shared between Cloudflare Workers and Node.js.
- **`worker.mjs` + `wrangler.jsonc`** — Cloudflare Worker with Static Assets (`public/`), Workers KV (`FLIP_KV`), and a 2-minute Cron Trigger (`*/2 * * * *`) using `ETag` (`304 Not Modified` = 0 KV writes). Subrequest budget: `1 items.json + ≤32 now.json + ≤10 Wowhead + ≤4 daily.json = ≤47` (< 50 Free cap).
- **`server.mjs`** — Local Node.js HTTP + SSE server (`npm start` → `http://127.0.0.1:4322`).
- **`public/`** — Flat borderless grotesk UI (`#bf7dff` accent), mobile-first, Order-Book Price Ladder, 1-click name copy, persistent Ignore List, optional Web Audio snipe ping, measured-liquidity metric on each card.

## Sniper Engine v3.0 (Hybrid TSM + PaxtionHouse + AHSniper + Order-Book)

0. **Lane 0 — Risk-Free Vendor Snipe (`VENDOR`):** parses NPC `Sell Price` directly from Wowhead tooltips and sums every book tier below `vendorSell` (multi-tier `BVCompute` style). Any batch with **`≥ +25s` guaranteed vendor profit** passes `STRICT` immediately (0% AH cut, 0 deposit, `P(sell) = 1.0`).
1. **No Trash & Item Level:** blocks gray (`q0`), BoP, non-material white (`q1`), and low-level BoE gear (`ilvl < 40`, unless Rare/Epic) on AH flips. Fat-finger misprints (`< 3%` of median, e.g. `100g → 1g`) are never dropped in preselection.
2. **Measured Liquidity + Price-Bounce `ups`:** from Undermine `daily.json` 14-day history (days listed, absorption, 14-day price trend, freshness) + cross-scan live observations (`item_tracking` in KV / `.cache/item-tracking.json`), including **floor-price bounces (`ups`)** when `minBuyout` rises `> +2%` between scans. **Dead stock** and **falling knife** (`≤ −25%` trend) are rejected.
3. **Triple Conservative Anchor:** `min(Wall X, Recent Median, 14d Weighted Median)` using a **7-day half-life exponential decay** (`w = 0.5^(age/7)`), with safe relist target at `Anchor × 0.99`.
4. **TSM Price-Tiered Curve:** max buyout %, min ROI %, and min book gap scale continuously with anchor price and liquidity lane (`≤ 60%` fast / `≤ 45%` slow below 2g up to `≤ 82–84%` fast at 200g+, so big-ticket liquid flips like 200g consumables are never missed).
5. **Wall Cluster Coherence & Isolation:** max 1–2 undercut listings (`≤ 30%` of the book), and the wall behind must have **≥ 2 listings clustered within `+30%` of wall X** (≥ 3 units fast / ≥ 2 units slow) so distant troll listings cannot fake a wall.
6. **Deposit-Adjusted Profit Gate:** computes Classic 24h AH deposit (`30% × vendorSell × qty`), requires `netProfitBatch ≥ deposit24h` and `adjNetProfitBatch ≥ +50s` after expected relists (`1×` fast, `2×` medium, `3×` slow).
7. **Expected Value Ranking (`EV`):** ranks opportunities by `EV = adjNetProfitBatch × P(sell)` so the highest-certainty, fastest gold always appears first.
8. **Persistent TSM Ignore List:** synced via Cloudflare KV (`POST /api/ignore`, `DELETE /api/ignore/:id`).

## Running Locally & Deploying

```bash
# Local development (uses UNDERMINE_API_KEY env or .undermine-key)
npm start

# Engine tests (no network: mocked fetch)
npm test

# Cloudflare Workers deploy
npx wrangler login
npx wrangler secret put UNDERMINE_API_KEY
npm run cf:deploy
```
