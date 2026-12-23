# Flip Radar — Live TSM Sniper Dashboard (WoW Classic Forever EU)

Real-time Auction House snipe dashboard for **World of Warcraft Classic Forever** (`euf/pve-alliance`), powered by **Undermine Exchange** order books and **Wowhead Forever** item metadata.

Zero external dependencies: **Node.js ≥ 22 native** locally and **Cloudflare Workers + KV + Cron** in production (100% Free Plan friendly).

---

## Live Architecture

- **`lib/core.mjs`** — 100% Web-Standard ESM engine shared between Cloudflare Workers and Node.js.
- **`worker.mjs` + `wrangler.jsonc`** — Cloudflare Worker with Static Assets (`public/`), Workers KV (`FLIP_KV`), and a 2-minute Cron Trigger (`*/2 * * * *`) using `ETag` (`304 Not Modified` = 0 KV writes).
- **`server.mjs`** — Local Node.js HTTP + SSE server (`npm start` → `http://127.0.0.1:4322`).
- **`public/`** — Flat borderless grotesk UI (`#bf7dff` accent), mobile-first, with visual Order-Book Price Ladder, 1-click name copy, persistent Ignore List, and optional Web Audio snipe ping.

## 7 TSM Sniper Gates (Anti-Noise & Anti-Trap)

1. **No Trash & Item Level:** blocks gray (`q0`), BoP, non-material white (`q1`), and low-level BoE gear (`ilvl < 40`, unless Rare/Epic).
2. **Dual Conservative Anchor:** buyout must be `≤ 72%` of `min(Wall X, Recent Median)` for Trade Goods/Consumables and `≤ 62%` for Gear/Recipes.
3. **Sharp Order-Book Gap:** requires `≥ 22%` jump (liquid) or `≥ 30%` jump (slow) to the next market wall `X`.
4. **Isolation & Wall Strength (Anti-Crash):** max 1–2 undercut listings (`≤ 30%` of the book) with a confirmed wall behind (`≥ 4` units liquid, `≥ 2` listings slow).
5. **Net Profit & ROI (after 5% AH cut):** any deal above **`+50s` net profit** with `≥ +28% ROI` (liquid) or `≥ +45% ROI` (slow).
6. **Safe Relist Target:** `min(Wall X, Recent Median) × 0.99`.
7. **Persistent TSM Ignore List:** synced via Cloudflare KV (`POST /api/ignore`, `DELETE /api/ignore/:id`).

## Running Locally & Deploying

```bash
# Local development (uses UNDERMINE_API_KEY env or .undermine-key)
npm start

# Cloudflare Workers deploy
npx wrangler login
npx wrangler secret put UNDERMINE_API_KEY
npm run cf:deploy
```
