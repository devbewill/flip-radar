# Flip Radar — Live TSM Sniper Dashboard (WoW Classic Forever EU)

Real-time Auction House snipe dashboard for **World of Warcraft Classic Forever** (`euf/pve-alliance`), powered by **Undermine Exchange** order books + 14-day daily turnover history and **Wowhead Forever** item metadata.

Zero external dependencies: **Node.js ≥ 22 native** locally and **Cloudflare Workers + KV + Cron** in production (100% Free Plan friendly).

---

## Live Architecture

- **`lib/core.mjs`** — 100% Web-Standard ESM engine shared between Cloudflare Workers and Node.js.
- **`worker.mjs` + `wrangler.jsonc`** — Cloudflare Worker with Static Assets (`public/`), Workers KV (`FLIP_KV`), and a 2-minute Cron Trigger (`*/2 * * * *`) using `ETag` (`304 Not Modified` = 0 KV writes). Subrequest budget: `1 items.json + ≤32 now.json + ≤10 Wowhead + ≤4 daily.json = ≤47` (< 50 Free cap).
- **`server.mjs`** — Local Node.js HTTP + SSE server (`npm start` → `http://127.0.0.1:4322`).
- **`public/`** — Flat borderless grotesk UI (`#bf7dff` accent), mobile-first, Order-Book Price Ladder, 1-click name copy, persistent Ignore List, optional Web Audio snipe ping, measured-liquidity metric on each card.

## TSM Sniper Gates (Measured Liquidity + Anti-Trap)

1. **No Trash & Item Level:** blocks gray (`q0`), BoP, non-material white (`q1`), and low-level BoE gear (`ilvl < 40`, unless Rare/Epic).
2. **Measured Liquidity (does it sell?):** from Undermine `daily.json` 14-day history — days listed (`daysSeen/14`), units absorbed per day (quantity drops without a price crash), 14-day price trend, freshness — plus live observations accumulated across scans (`item_tracking` in KV / `.cache/item-tracking.json` locally). Score 0–100 and source (`history` / `observed` / `category` hint) are exposed per opportunity. **Dead stock** (≥10 days listed, 0 absorbed, avg qty ≥3) and **falling knife** (trend ≤ −25%) are rejected; a liquidity score below 20 is rejected. Until history is fetched, the category keyword is only a hint and is never treated as `high` (slow-lane thresholds apply).
3. **Dual Conservative Anchor:** buyout must be `≤ 72%` of `min(Wall X, Recent Median)` for fast-liquidity items and `≤ 62%` for slow/unverified ones.
4. **Sharp Order-Book Gap:** requires `≥ 22%` jump (fast) or `≥ 30%` jump (slow) to the next market wall `X`.
5. **Isolation & Solid Wall (Anti-Crash):** max 1–2 undercut listings (`≤ 30%` of the book); wall behind needs `≥ 4` units (fast) / `≥ 2` units (slow) **and ≥ 2 listings in every lane**.
6. **Net Profit & ROI (after 5% AH cut):** any deal above **`+50s` net profit** with `≥ +28% ROI` (fast) or `≥ +45% ROI` (slow).
7. **Safe Relist Target:** `min(Wall X, Recent Median) × 0.99`.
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
