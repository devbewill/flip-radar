/**
 * lib/core.mjs — 100% pure Web-Standard ESM Snipe Engine (v3.0)
 * (zero Node.js built-ins: shared by Cloudflare Worker and local server).
 *
 * v3.0 (2026-12-26): hybrid TSM + PaxtionHouse + AHSniper + Order-Book engine.
 *  - Lane 0 (VENDOR): risk-free below-vendor snipes parsed from Wowhead tooltips
 *    (multi-tier sum like AHSniper BVCompute; 0% AH cut, 0 deposit, P(sell)=1.0).
 *  - Triple Conservative Anchor: min(wallPrice, recentMedian, weightedDailyMedian)
 *    with 7-day half-life exponential decay (PaxtionHouse PH.Value).
 *  - TSM Price-Tiered Curve: max buyout %, min ROI %, and min gap scale smoothly
 *    by anchor price & liquidity tier (stricter on cheap items, forgiving on
 *    expensive liquid flips like 200g consumables).
 *  - Wall Coherence (anti-troll): requires >= 2 listings clustered within +30%
 *    of wallPrice so a single distant outlier cannot fake a wall.
 *  - Deposit-Risk Gate: parses NPC vendorSell from Wowhead tooltips and checks
 *    netProfit >= 24h deposit and deposit-adjusted profit >= minProfit.
 *  - Price-Bounce Liquidity (`ups`): tracks floor-price rises (>= +2%) across
 *    scans alongside quantity absorption, dead-stock & falling-knife blocks.
 *  - Fat-finger recovery: removes the `< 3% of median` preselection cap so
 *    genuine 100g -> 1g misprints are caught.
 *  - Expected Value ranking: sorts deals by EV = adjNetProfit * P(sell).
 */

export const ENGINE_VERSION = '3.2.0';

const API = 'https://api.undermine.exchange';
const AH_CUT = 0.95; // 5% Auction House cut
const META_URL = 'https://nether.wowhead.com/forever/tooltip/item';
const META_FALLBACK_URL = 'https://nether.wowhead.com/classic/tooltip/item';
const ICON_TEMPLATE = 'https://wow.zamimg.com/images/wow/icons/large/{icon}.jpg';
const DAY_MS = 86_400_000;

export const DEFAULT_CONFIG = {
  region: 'euf',
  realm: 'pve-alliance',
  pollIntervalMs: 60_000,
  inspectLimit: 60,
  preMinStandardCopper: 2_500, // >= 25s recent median
  preMinDiscountPct: 22, // >= 22% below median
  preMinProfitCopper: 500, // >= 5s per unit (allows multi-unit batches >= 50s)
  preMinTotalQty: 3,
  concurrency: 6,
};

export const LIQUIDITY = {
  windowDays: 14,
  dailyCacheTtlMs: 24 * 3600 * 1000,
  highScore: 60,
  mediumScore: 35,
  minScore: 20, // below this: no evidence the item sells
  deadStockMinDays: 10,
  deadStockMinAvgQty: 3,
  fallingKnifePct: -25,
  maxObsItems: 120,
  maxDailyCacheItems: 160,
};

export const VENDOR_SNIPE = {
  minProfitCopper: 2_500, // >= 25s guaranteed risk-free vendor profit
  depositRate24h: 0.30, // Classic 24h AH deposit = 30% of NPC vendor sell price
  wallClusterMaxRatio: 1.30, // 2nd+ wall sellers must sit within +30% of wallPrice
};

export const TSM_GATES = {
  minEquipItemLevel: 40,
  minOtherQuality: 2,
  strict: {
    liquidMaxBuyPct: 0.77, // reference midpoint; actual cap comes from tsmMaxBuyPct()
    liquidMinStepPct: 18,
    liquidMinProfitCopper: 5_000, // >= 50s deposit-adjusted net profit
    liquidMinRoiPct: 22,
    liquidMaxListings: 2,
    liquidMaxUndercutShare: 0.30,
    liquidMinWallUnits: 3,
    liquidMinWallListings: 2,

    mediumMaxBuyPct: 0.70,
    mediumMinStepPct: 24,
    mediumMinProfitCopper: 5_000,
    mediumMinRoiPct: 30,
    mediumMaxListings: 2,
    mediumMaxUndercutShare: 0.30,
    mediumMinWallUnits: 2,
    mediumMinWallListings: 2,

    slowMaxBuyPct: 0.62,
    slowMinStepPct: 28,
    slowMinProfitCopper: 5_000, // >= 50s deposit-adjusted net profit
    slowMinRoiPct: 40,
    slowMaxListings: 2,
    slowMaxUndercutShare: 0.30,
    slowMinWallUnits: 2,
    slowMinWallListings: 2,
  },
  balanced: {
    liquidMaxBuyPct: 0.84,
    liquidMinStepPct: 12,
    liquidMinProfitCopper: 5_000, // >= 50s deposit-adjusted net profit
    liquidMinRoiPct: 14,
    liquidMaxListings: 4,
    liquidMaxUndercutShare: 0.45,
    liquidMinWallUnits: 3,
    liquidMinWallListings: 2,

    mediumMaxBuyPct: 0.77,
    mediumMinStepPct: 16,
    mediumMinProfitCopper: 5_000,
    mediumMinRoiPct: 20,
    mediumMaxListings: 4,
    mediumMaxUndercutShare: 0.45,
    mediumMinWallUnits: 2,
    mediumMinWallListings: 2,

    slowMaxBuyPct: 0.70,
    slowMinStepPct: 18,
    slowMinProfitCopper: 5_000, // >= 50s deposit-adjusted net profit
    slowMinRoiPct: 25,
    slowMaxListings: 4,
    slowMaxUndercutShare: 0.45,
    slowMinWallUnits: 2,
    slowMinWallListings: 2,
  },
};

function lerpCurve(value, points) {
  if (!Number.isFinite(value) || value <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (value <= x1) {
      const t = (value - x0) / Math.max(1, x1 - x0);
      return y0 + (y1 - y0) * t;
    }
  }
  return points[points.length - 1][1];
}

/**
 * TSM-style price-tiered max buyout ratio (of the conservative anchor).
 * Cheaper items require steeper discounts; high-value liquid items allow
 * tighter % margins because absolute gold profit is large.
 */
export function tsmMaxBuyPct(anchorCopper, liquidityTier = 'medium', tierName = 'strict') {
  const lane = liquidityTier === 'high' ? 'high' : liquidityTier === 'low' ? 'low' : 'medium';
  const curves = {
    high: [
      [20_000, 0.60], // <= 2g
      [100_000, 0.70], // 10g
      [500_000, 0.77], // 50g
      [2_000_000, 0.82], // 200g
      [4_000_000, 0.84], // >= 400g
    ],
    medium: [
      [20_000, 0.52],
      [100_000, 0.62],
      [500_000, 0.70],
      [2_000_000, 0.75],
      [4_000_000, 0.78],
    ],
    low: [
      [20_000, 0.45],
      [100_000, 0.55],
      [500_000, 0.62],
      [2_000_000, 0.68],
      [4_000_000, 0.70],
    ],
  };
  const strictVal = lerpCurve(anchorCopper, curves[lane]);
  if (tierName === 'balanced') {
    const cap = lane === 'high' ? 0.88 : lane === 'medium' ? 0.83 : 0.77;
    return Math.min(cap, Math.round((strictVal + 0.07) * 1000) / 1000);
  }
  return Math.round(strictVal * 1000) / 1000;
}

/**
 * Dynamic minimum net ROI % by anchor price & liquidity lane.
 * Prevents rejecting high-value liquid flips (+30g net at +18% ROI) while
 * keeping cheap flips strictly filtered.
 */
export function tsmMinRoiPct(anchorCopper, liquidityTier = 'medium', tierName = 'strict') {
  const lane = liquidityTier === 'high' ? 'high' : liquidityTier === 'low' ? 'low' : 'medium';
  const curves = {
    high: [
      [50_000, 35], // <= 5g
      [500_000, 22], // 50g
      [2_000_000, 15], // 200g
      [4_000_000, 14], // >= 400g
    ],
    medium: [
      [50_000, 45],
      [500_000, 30],
      [2_000_000, 22],
      [4_000_000, 20],
    ],
    low: [
      [50_000, 55],
      [500_000, 40],
      [2_000_000, 30],
      [4_000_000, 28],
    ],
  };
  const strictVal = lerpCurve(anchorCopper, curves[lane]);
  if (tierName === 'balanced') {
    return Math.max(12, Math.round(strictVal * 0.65));
  }
  return Math.round(strictVal);
}

/**
 * Dynamic minimum order-book jump % by anchor price & liquidity lane.
 */
export function tsmMinStepPct(anchorCopper, liquidityTier = 'medium', tierName = 'strict') {
  const lane = liquidityTier === 'high' ? 'high' : liquidityTier === 'low' ? 'low' : 'medium';
  const curves = {
    high: [
      [100_000, 22], // <= 10g
      [1_000_000, 16], // 100g
      [2_000_000, 14], // >= 200g
    ],
    medium: [
      [100_000, 26],
      [1_000_000, 20],
      [2_000_000, 18],
    ],
    low: [
      [100_000, 30],
      [1_000_000, 24],
      [2_000_000, 22],
    ],
  };
  const strictVal = lerpCurve(anchorCopper, curves[lane]);
  if (tierName === 'balanced') {
    return Math.max(10, Math.round(strictVal * 0.65));
  }
  return Math.round(strictVal);
}

export function formatCopper(copper) {
  const neg = copper < 0;
  const abs = Math.abs(Math.round(copper || 0));
  const g = Math.floor(abs / 10000);
  const s = Math.floor((abs % 10000) / 100);
  const c = abs % 100;
  const parts = [];
  if (g) parts.push(`${g}g`);
  if (s || g) parts.push(`${s}s`);
  parts.push(`${c}c`);
  return (neg ? '−' : '') + parts.join(' ');
}

export function iconUrl(iconName) {
  if (!iconName) return null;
  if (iconName.startsWith('http://') || iconName.startsWith('https://')) return iconName;
  return ICON_TEMPLATE.replace('{icon}', iconName);
}

/**
 * Parses NPC vendor sell price (in copper) from Wowhead tooltip HTML.
 * Supports both Wowhead spans (`moneygold`/`moneysilver`/`moneycopper`) and
 * plain text (`Sell Price: 1g 25s 50c`). Returns positive integer copper or null.
 */
export function parseVendorSell(tooltipHtml = '') {
  const t = String(tooltipHtml || '');
  const idx = t.search(/Sell\s+Price\s*:/i);
  if (idx < 0) return null;
  const slice = t.slice(idx, idx + 320);
  const seg = slice.split(/<\/div>|<\/td>|<br\s*\/?>/i)[0] || slice;

  const gSpan = seg.match(/class=["'][^"']*moneygold[^"']*["'][^>]*>\s*([\d,]+)/i);
  const sSpan = seg.match(/class=["'][^"']*moneysilver[^"']*["'][^>]*>\s*([\d,]+)/i);
  const cSpan = seg.match(/class=["'][^"']*moneycopper[^"']*["'][^>]*>\s*([\d,]+)/i);
  if (gSpan || sSpan || cSpan) {
    const g = gSpan ? Number(gSpan[1].replaceAll(',', '')) : 0;
    const s = sSpan ? Number(sSpan[1].replaceAll(',', '')) : 0;
    const c = cSpan ? Number(cSpan[1].replaceAll(',', '')) : 0;
    const total = g * 10000 + s * 100 + c;
    return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
  }

  const plain = seg.replace(/<[^>]+>/g, ' ');
  const gTxt = plain.match(/(\d+)\s*g\b/i);
  const sTxt = plain.match(/(\d+)\s*s\b/i);
  const cTxt = plain.match(/(\d+)\s*c\b/i);
  if (gTxt || sTxt || cTxt) {
    const total =
      (gTxt ? Number(gTxt[1]) * 10000 : 0) +
      (sTxt ? Number(sTxt[1]) * 100 : 0) +
      (cTxt ? Number(cTxt[1]) : 0);
    return Number.isFinite(total) && total > 0 ? Math.round(total) : null;
  }
  return null;
}

export function parseTooltipDetails(name = '', tooltipHtml = '', quality = 0) {
  const n = String(name).toLowerCase();
  const t = String(tooltipHtml || '');
  const tl = t.toLowerCase();

  const ilvlMatch =
    t.match(/Item Level\s*<!--ilvl-->(\d+)/i) || t.match(/Item Level\s*(\d+)/i);
  const reqLvlMatch =
    t.match(/Requires Level\s*<!--rlvl-->(\d+)/i) || t.match(/Requires Level\s*(\d+)/i);

  const itemLevel = ilvlMatch ? Number(ilvlMatch[1]) : null;
  const reqLevel = reqLvlMatch ? Number(reqLvlMatch[1]) : null;
  const isBoP = /Binds when picked up/i.test(t);
  const isBoE = /Binds when equipped/i.test(t);
  const vendorSell = parseVendorSell(t);

  if (
    /^(recipe|pattern|plans|formula|schematic|manual|design|technique):/i.test(name) ||
    tl.includes('teaches you how to')
  ) {
    return {
      category: 'recipe',
      categoryLabel: 'Recipe',
      liquidityTier: 'low', // category hint only; real liquidity is measured
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
      vendorSell,
    };
  }

  const equipSlots = [
    '<td>head</td>',
    '<td>neck</td>',
    '<td>shoulder</td>',
    '<td>back</td>',
    '<td>chest</td>',
    '<td>wrist</td>',
    '<td>hands</td>',
    '<td>waist</td>',
    '<td>legs</td>',
    '<td>feet</td>',
    '<td>finger</td>',
    '<td>trinket</td>',
    '<td>main hand</td>',
    '<td>one-hand</td>',
    '<td>two-hand</td>',
    '<td>ranged</td>',
    '<td>off hand</td>',
    '<td>shield</td>',
    '<td>held in off-hand</td>',
    '<td>wand</td>',
    '<td>bow</td>',
    '<td>gun</td>',
    '<td>crossbow</td>',
    '<td>relic</td>',
    '<td>idol</td>',
    '<td>libram</td>',
    '<td>totem</td>',
  ];
  if (isBoE || equipSlots.some((s) => tl.includes(s))) {
    return {
      category: 'equipment',
      categoryLabel: quality >= 3 ? 'Rare/Epic BoE' : 'BoE Gear',
      liquidityTier: 'low',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
      vendorSell,
    };
  }

  if (
    /\b(flask|elixir|potion|oil|scroll|food|juju|rumsey|sapper|dynamite|bomb|sharpening|weightstone|mana|healing|protection|mongoose|titans|supreme power|distilled wisdom)\b/i.test(
      n
    ) ||
    (tl.includes('use:') && !tl.includes('teaches you') && !isBoE && !isBoP)
  ) {
    return {
      category: 'consumable',
      categoryLabel: 'Consumable',
      liquidityTier: 'high',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
      vendorSell,
    };
  }

  if (
    /\b(lotus|bloom|moss|leaf|weed|thorn|kelp|root|sage|gromsblood|plaguebloom|dreamfoil|silversage|mountain silversage|ore|bar|stone|crystal|shard|dust|essence|leather|hide|scale|cloth|silk|wool|linen|runecloth|mooncloth|felcloth|arcanite|thorium|mithril|truesilver|pearl|diamond|sapphire|ruby|emerald|opal|elemental|globe|heart|orb|venom|sac|eye|ichor|meat|fish|clam|thread|dye|vial|core|blood|sinew|bone|feather|wax)\b/i.test(
      n
    )
  ) {
    return {
      category: 'trade',
      categoryLabel: 'Trade Goods',
      liquidityTier: 'high',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
      vendorSell,
    };
  }

  return {
    category: 'other',
    categoryLabel: 'Other',
    liquidityTier: 'medium',
    itemLevel,
    reqLevel,
    isBoP,
    isBoE,
    vendorSell,
  };
}

// ——— Liquidity: real turnover data, not name keywords ———

/**
 * Normalizes an Undermine `daily.json` payload into [{ day, price, quantity }].
 * Accepts the full response, its `result` object, or a raw array.
 */
export function normalizeDailyRows(input) {
  const raw = Array.isArray(input)
    ? input
    : input?.daily ?? input?.result?.daily ?? (Array.isArray(input?.result) ? input.result : []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw) {
    const day = typeof r?.day === 'string' ? r.day.slice(0, 10) : null;
    const price = Number(r?.price);
    const quantity = Number(r?.quantity);
    if (!day || !Number.isFinite(price) || !Number.isFinite(quantity)) continue;
    out.push({ day, price, quantity });
  }
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/**
 * Exponentially-weighted median (7-day half-life, inspired by PaxtionHouse PH.Value).
 * Recent days carry higher weight while single-day outlier spikes cannot skew it.
 */
function weightedMedian(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const sorted = [...points].sort((a, b) => a.price - b.price);
  const totalWeight = sorted.reduce((s, p) => s + p.weight, 0);
  if (totalWeight <= 0) return null;
  let acc = 0;
  for (const p of sorted) {
    acc += p.weight;
    if (acc >= totalWeight / 2) return Math.round(p.price);
  }
  return Math.round(sorted[sorted.length - 1].price);
}

/**
 * Summarizes 14-day price/quantity history (one row per day, max quantity of
 * the day). Absorption is a proxy for sales: quantity dropped while the price
 * did not crash (listings bought or left, not repriced down).
 * Also computes a 7-day half-life exponentially-weighted median price.
 */
export function summarizeDailyHistory(rows, nowMs = Date.now()) {
  const summary = {
    daysSeen: 0,
    spanDays: 0,
    avgQty: 0,
    absorbedUnits: 0,
    absorbedPerDay: 0,
    priceTrendPct: 0,
    freshnessDays: 99,
    lastPrice: null,
    lastQuantity: 0,
    weightedDailyMedian: null,
  };
  if (!Array.isArray(rows) || rows.length === 0) return summary;

  const cutoff = nowMs - LIQUIDITY.windowDays * DAY_MS;
  const parsed = [];
  const seenDays = new Set();
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  for (const r of sorted) {
    const t = Date.parse(`${r.day}T00:00:00Z`);
    if (!Number.isFinite(t)) continue;
    if (t < cutoff - DAY_MS) continue; // keep today + full window
    if (seenDays.has(r.day)) continue; // keep first occurrence of the day
    seenDays.add(r.day);
    parsed.push({ t, day: r.day, price: Number(r.price), quantity: Number(r.quantity) });
  }
  if (parsed.length === 0) return summary;

  const seenRows = parsed.filter((r) => r.quantity > 0);
  summary.daysSeen = seenRows.length;
  summary.spanDays = Math.max(1, Math.round((parsed[parsed.length - 1].t - parsed[0].t) / DAY_MS) + 1);
  summary.avgQty = seenRows.length
    ? seenRows.reduce((s, r) => s + r.quantity, 0) / seenRows.length
    : 0;

  if (seenRows.length >= 3) {
    const priced = seenRows
      .filter((r) => r.price > 0)
      .map((r) => {
        const ageDays = Math.max(0, (nowMs - r.t) / DAY_MS);
        return { price: r.price, weight: Math.pow(0.5, ageDays / 7) };
      });
    if (priced.length >= 3) {
      summary.weightedDailyMedian = weightedMedian(priced);
    }
  }

  let absorbed = 0;
  for (let i = 1; i < parsed.length; i++) {
    const prev = parsed[i - 1];
    const cur = parsed[i];
    if (prev.quantity > cur.quantity && cur.price >= prev.price * 0.95) {
      absorbed += prev.quantity - cur.quantity;
    }
  }
  summary.absorbedUnits = absorbed;
  summary.absorbedPerDay = absorbed / Math.max(1, Math.min(LIQUIDITY.windowDays, summary.spanDays));

  if (parsed.length >= 4) {
    const recentCount = Math.min(3, Math.floor(parsed.length / 2));
    const recent = parsed.slice(-recentCount);
    const older = parsed.slice(0, -recentCount);
    const avg = (arr) => arr.reduce((s, r) => s + r.price, 0) / arr.length;
    const recentAvg = avg(recent);
    const olderAvg = avg(older);
    if (olderAvg > 0) summary.priceTrendPct = ((recentAvg - olderAvg) / olderAvg) * 100;
  }

  const last = parsed[parsed.length - 1];
  summary.lastPrice = last.price;
  summary.lastQuantity = last.quantity;
  summary.freshnessDays = Math.max(0, (nowMs - last.t) / DAY_MS);
  return summary;
}

/**
 * Computes liquidity from, in order: 14-day daily history, live observations
 * collected across scans, or the old category hint (never 'high' unverified).
 */
export function computeLiquidity({
  category = 'other',
  hintTier = null,
  daily = null,
  obs = null,
  nowMs = Date.now(),
} = {}) {
  const priceUps = obs && Number(obs.u) > 0 ? Number(obs.u) : 0;
  const base = {
    source: 'category',
    score: 0,
    tier: 'medium',
    daysSeen: 0,
    windowDays: LIQUIDITY.windowDays,
    absorbedUnits: 0,
    absorbedPerDay: 0,
    priceUps,
    avgQty: 0,
    priceTrendPct: 0,
    freshnessDays: null,
    weightedDailyMedian: null,
    deadStock: false,
    fallingKnife: false,
  };

  // 1) Measured: Undermine 14-day daily history
  if (Array.isArray(daily) && daily.length > 0) {
    const s = summarizeDailyHistory(daily, nowMs);
    if (s.daysSeen > 0) {
      const presencePts = Math.min(30, (s.daysSeen / LIQUIDITY.windowDays) * 30);
      const ratio = s.avgQty > 0 ? s.absorbedPerDay / s.avgQty : 0;
      const turnoverPts = Math.min(30, (ratio / 0.15) * 30);
      const trendPts =
        s.priceTrendPct >= -5 ? 20 : s.priceTrendPct >= -15 ? 12 : s.priceTrendPct >= -25 ? 5 : 0;
      const freshPts =
        s.freshnessDays <= 1 ? 20 : s.freshnessDays <= 3 ? 14 : s.freshnessDays <= 7 ? 6 : 0;
      const obsSignal = (obs ? Number(obs.a) || 0 : 0) + priceUps * 2;
      const obsBonus = obsSignal > 0 ? Math.min(8, Math.log10(obsSignal + 1) * 7) : 0;
      let score = Math.round(
        Math.min(100, presencePts + turnoverPts + trendPts + freshPts + obsBonus)
      );
      const deadStock =
        s.daysSeen >= LIQUIDITY.deadStockMinDays &&
        s.absorbedUnits === 0 &&
        priceUps < 2 &&
        s.avgQty >= LIQUIDITY.deadStockMinAvgQty;
      const fallingKnife = s.spanDays >= 4 && s.priceTrendPct <= LIQUIDITY.fallingKnifePct;
      if (deadStock) score = Math.min(score, 15);
      if (fallingKnife) score = Math.min(score, 25);
      const tier =
        score >= LIQUIDITY.highScore ? 'high' : score >= LIQUIDITY.mediumScore ? 'medium' : 'low';
      return {
        ...base,
        source: 'history',
        score,
        tier,
        daysSeen: s.daysSeen,
        absorbedUnits: s.absorbedUnits,
        absorbedPerDay: Math.round(s.absorbedPerDay * 100) / 100,
        priceUps,
        avgQty: Math.round(s.avgQty * 10) / 10,
        priceTrendPct: Math.round(s.priceTrendPct * 10) / 10,
        freshnessDays: Math.round(s.freshnessDays * 10) / 10,
        weightedDailyMedian: s.weightedDailyMedian,
        deadStock,
        fallingKnife,
      };
    }
  }

  // 2) Observed: quantity drops + price-bounce `ups` tracked across our own scans
  if (obs && typeof obs === 'object' && ((obs.days || 0) >= 2 || priceUps >= 2) && (obs.q || 0) > 0) {
    const ageDays = Math.max(0.5, (nowMs - (obs.first || obs.t || nowMs)) / DAY_MS);
    const observedDays = Math.min(LIQUIDITY.windowDays, Math.max(1, obs.days || 1));
    const absorbed = Number(obs.a) || 0;
    const absorbedPerDay = absorbed / Math.max(1, ageDays);
    const presencePts = (observedDays / LIQUIDITY.windowDays) * 30;
    const ratio = absorbedPerDay / Math.max(1, obs.q);
    const turnoverPts = Math.min(30, (ratio / 0.15) * 30 + Math.min(18, priceUps * 6));
    const trendPts = 10; // no multi-day price trend yet
    const freshPts = nowMs - (obs.t || 0) <= DAY_MS ? 20 : 8;
    let score = Math.round(Math.min(100, presencePts + turnoverPts + trendPts + freshPts));
    if (observedDays < 4 && priceUps < 3) score = Math.min(score, 55);
    const hasTurnover = absorbed > 0 || priceUps >= 2;
    const tier =
      score >= LIQUIDITY.highScore && (observedDays >= 3 || priceUps >= 3) && hasTurnover
        ? 'high'
        : score >= LIQUIDITY.mediumScore
          ? 'medium'
          : 'low';
    return {
      ...base,
      source: 'observed',
      score,
      tier,
      daysSeen: observedDays,
      absorbedUnits: absorbed,
      absorbedPerDay: Math.round(absorbedPerDay * 100) / 100,
      priceUps,
      avgQty: obs.q || 0,
      freshnessDays: Math.round(((nowMs - (obs.t || nowMs)) / DAY_MS) * 10) / 10,
    };
  }

  // 3) Fallback: category hint — conservative, never treated as 'high' until measured
  const cat = category || 'other';
  const score = cat === 'consumable' || cat === 'trade' ? 48 : cat === 'other' ? 36 : 26;
  const rawTier =
    hintTier || (cat === 'consumable' || cat === 'trade' ? 'high' : cat === 'other' ? 'medium' : 'low');
  const tier = rawTier === 'low' ? 'low' : 'medium';
  return { ...base, source: 'category', score, tier };
}

/**
 * Updates the per-item observation store with the current book totals.
 * - Quantity drop while the minimum price holds (>= 97% of previous) counts as absorption.
 * - Floor price rise (> +2% vs previous scan) counts as a price-bounce `up`
 *   (PaxtionHouse PH.Sample signal: cheapest listing was bought out).
 */
export function updateObsStore(obsStore, snap, nowMs = Date.now()) {
  if (!obsStore || typeof obsStore !== 'object' || !snap?.itemId) return false;
  const id = String(snap.itemId);
  const prev = obsStore[id];
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const minBuyout = Number(snap.minBuyout) || null;
  const totalQty = Number(snap.totalQty) || 0;
  if (!prev) {
    obsStore[id] = {
      p: minBuyout,
      q: totalQty,
      t: nowMs,
      a: 0,
      u: 0,
      n: 1,
      first: nowMs,
      day,
      days: 1,
      m: Number(snap.recentMedian) || null,
    };
    return true;
  }
  let absorbed = Number(prev.a) || 0;
  let ups = Number(prev.u) || 0;
  const prevQ = Number(prev.q) || 0;
  if (prevQ > totalQty && minBuyout && prev.p && minBuyout >= prev.p * 0.97) {
    absorbed += prevQ - totalQty;
  }
  if (minBuyout && prev.p && minBuyout > prev.p * 1.02) {
    ups += 1;
  }
  const sameDay = prev.day === day;
  obsStore[id] = {
    p: minBuyout,
    q: totalQty,
    t: nowMs,
    a: absorbed,
    u: ups,
    n: (Number(prev.n) || 1) + 1,
    first: prev.first || nowMs,
    day,
    days: sameDay ? Number(prev.days) || 1 : (Number(prev.days) || 1) + 1,
    m: Number(snap.recentMedian) || prev.m || null,
  };
  return true;
}

export function pruneObsStore(obsStore, maxItems = LIQUIDITY.maxObsItems, nowMs = Date.now()) {
  if (!obsStore || typeof obsStore !== 'object') return;
  const cutoff = nowMs - LIQUIDITY.windowDays * DAY_MS;
  for (const [id, v] of Object.entries(obsStore)) {
    if (!v || !(Number(v.t) >= cutoff)) delete obsStore[id];
  }
  const entries = Object.entries(obsStore).sort((a, b) => (b[1]?.t || 0) - (a[1]?.t || 0));
  for (const [id] of entries.slice(maxItems)) delete obsStore[id];
}

export function pruneDailyCache(dailyCache, maxItems = LIQUIDITY.maxDailyCacheItems, nowMs = Date.now()) {
  if (!dailyCache || typeof dailyCache !== 'object') return;
  const maxAge = LIQUIDITY.dailyCacheTtlMs * 3;
  for (const [id, v] of Object.entries(dailyCache)) {
    if (!v || !(Number(v.at) > nowMs - maxAge)) delete dailyCache[id];
  }
  const entries = Object.entries(dailyCache).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0));
  for (const [id] of entries.slice(maxItems)) delete dailyCache[id];
}

export async function resolveItemMeta(itemId, cache, budget = { remaining: Infinity }) {
  const key = String(itemId);
  const existing = cache[key];
  if (existing && !existing.seeded && existing.metaVersion === 4) {
    if (existing.missing && Date.now() - (existing.checkedAt || 0) < 24 * 3600 * 1000) {
      return null;
    }
    if (!existing.missing) return existing;
  }

  if (budget.remaining <= 0) {
    return existing?.name ? existing : null;
  }

  for (const baseUrl of [META_URL, META_FALLBACK_URL]) {
    if (budget.remaining <= 0) break;
    budget.remaining--;
    try {
      const res = await fetch(`${baseUrl}/${itemId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (flip-radar/3.0)',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const j = await res.json();
      if (!j?.name) continue;
      const details = parseTooltipDetails(j.name, j.tooltip || '', j.quality ?? 0);
      const meta = {
        name: j.name,
        icon: j.icon || null,
        quality: j.quality ?? 0,
        ...details,
        metaVersion: 4,
        checkedAt: Date.now(),
      };
      cache[key] = meta;
      return meta;
    } catch {
      continue;
    }
  }

  if (existing && existing.name) {
    existing.seeded = false;
    return existing;
  }
  cache[key] = { missing: true, metaVersion: 4, checkedAt: Date.now() };
  return null;
}

export async function undermineFetch(path, apiKey, etag = null) {
  const headers = {
    Authorization: `ApiKey ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'flip-radar/3.0 (Classic Forever EU)',
  };
  if (etag) headers['If-None-Match'] = etag;

  let res;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(`${API}${path}`, {
        headers,
        signal: AbortSignal.timeout(45_000),
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
    }
  }
  if (lastErr) {
    const code = lastErr.cause?.code ? ` (${lastErr.cause.code})` : '';
    throw new Error(`${lastErr.message}${code}`);
  }
  if (res.status === 304) {
    return { notModified: true, etag: res.headers.get('etag') || etag };
  }
  if (!res.ok) {
    throw new Error(`Undermine ${path}: HTTP ${res.status} ${res.statusText}`);
  }
  const json = await res.json();
  if (json?.error) throw new Error(`Undermine ${path}: ${json.error}`);
  if (!json || json.result == null) throw new Error(`Undermine ${path}: unexpected response`);
  return {
    notModified: false,
    etag: res.headers.get('etag'),
    result: json.result,
  };
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return out;
}

export function preselectCandidates(
  realmItems,
  cfg,
  ignoredSet = new Set(),
  metaCache = {},
  dailyCache = {},
  nowMs = Date.now()
) {
  const raw = Object.values(realmItems.items || {});
  const eligible = [];
  const vendorDeals = [];
  let skippedKnownTrash = 0;

  for (const v of raw) {
    const itemId = Number(v.item);
    if (ignoredSet.has(itemId)) continue;

    const price = v.price;
    const qty = v.quantity ?? 0;
    const med = v.recentMedian;
    if (!price || price <= 0) continue;

    // Lane 0 fast-path: known cached vendorSell > minBuyout (risk-free vendor snipe)
    const cachedMeta = metaCache?.[String(itemId)];
    const vendorSell = Number(cachedMeta?.vendorSell) || 0;
    if (vendorSell > price && !cachedMeta?.isBoP && qty >= 1) {
      const estVendorProfit = (vendorSell - price) * Math.min(qty, 50);
      if (estVendorProfit >= VENDOR_SNIPE.minProfitCopper) {
        vendorDeals.push({
          itemId,
          price,
          qty,
          recentMedian: med && med > 0 ? med : vendorSell,
          discountPct: ((vendorSell - price) / vendorSell) * 100,
          estUnitProfit: vendorSell - price,
          vendorHintProfit: estVendorProfit,
        });
        continue;
      }
    }

    // Don't burn scarce order-book inspection slots on items already proven to be
    // untradable, vendor trash, white non-materials, or low-ilvl BoE traps.
    if (cachedMeta && !cachedMeta.missing && !cachedMeta.seeded) {
      const cat = cachedMeta.category || 'other';
      const isTradeOrConsumable = cat === 'trade' || cat === 'consumable';
      const ilvl = cachedMeta.itemLevel ?? 0;
      const isTrash =
        Boolean(cachedMeta.isBoP) ||
        cachedMeta.quality === 0 ||
        (cachedMeta.quality === 1 && !isTradeOrConsumable) ||
        (cat === 'equipment' &&
          ilvl > 0 &&
          ilvl < TSM_GATES.minEquipItemLevel &&
          (cachedMeta.quality ?? 0) < 3);
      if (isTrash) {
        skippedKnownTrash++;
        continue;
      }
    }

    if (qty < cfg.preMinTotalQty) continue;
    if (!med || med < cfg.preMinStandardCopper) continue;

    // Skip items whose fresh 14-day daily history already proves dead stock,
    // falling knife, or that the current median is a fake temporary spike.
    const cachedDaily = dailyCache?.[String(itemId)];
    if (
      cachedDaily &&
      Array.isArray(cachedDaily.rows) &&
      cachedDaily.rows.length > 0 &&
      nowMs - (cachedDaily.at || 0) < LIQUIDITY.dailyCacheTtlMs
    ) {
      const liq = computeLiquidity({
        category: cachedMeta?.category || 'other',
        daily: cachedDaily.rows,
        nowMs,
      });
      if (liq.deadStock || liq.fallingKnife || liq.score < LIQUIDITY.minScore) {
        skippedKnownTrash++;
        continue;
      }
      if (liq.weightedDailyMedian && price >= liq.weightedDailyMedian * 0.88) {
        skippedKnownTrash++;
        continue;
      }
    }

    // NOTE (v3.0): no lower `< 3% * med` cap — genuine fat-finger mistakes (e.g. 100g -> 1g)
    // must reach order-book inspection; corrupt medians are caught by triple anchor & wall cluster.

    const discountPct = ((med - price) / med) * 100;
    if (discountPct < cfg.preMinDiscountPct) continue;

    const estUnitProfit = Math.round(med * AH_CUT - price);
    if (estUnitProfit < cfg.preMinProfitCopper) continue;

    const isKnownLiquidCat =
      cachedMeta?.category === 'trade' || cachedMeta?.category === 'consumable';

    eligible.push({
      itemId,
      price,
      qty,
      recentMedian: med,
      discountPct,
      estUnitProfit,
      isKnownLiquidCat,
    });
  }

  const picked = new Map();
  const addTop = (arr, limit) => {
    for (const c of arr.slice(0, limit)) {
      if (!picked.has(c.itemId)) picked.set(c.itemId, c);
    }
  };

  // Always reserve top slots for guaranteed below-vendor hits
  const byVendor = [...vendorDeals].sort((a, b) => b.vendorHintProfit - a.vendorHintProfit);
  addTop(byVendor, Math.min(8, Math.ceil(cfg.inspectLimit * 0.15)));

  // Prioritize known consumables & trade goods with strong volume/profit
  const byLiquidGoods = eligible
    .filter((c) => c.isKnownLiquidCat)
    .sort(
      (a, b) =>
        b.estUnitProfit * Math.log10(b.qty + 2) - a.estUnitProfit * Math.log10(a.qty + 2)
    );
  addTop(byLiquidGoods, Math.ceil(cfg.inspectLimit * 0.30));

  const byProfitLiq = [...eligible].sort(
    (a, b) =>
      b.estUnitProfit * Math.log10(b.qty + 2) - a.estUnitProfit * Math.log10(a.qty + 2)
  );
  addTop(byProfitLiq, Math.ceil(cfg.inspectLimit * 0.30));

  const byHighVolume = eligible
    .filter((c) => c.qty >= 25)
    .sort((a, b) => b.discountPct * Math.log10(b.qty) - a.discountPct * Math.log10(a.qty));
  addTop(byHighVolume, Math.ceil(cfg.inspectLimit * 0.25));

  const byBigMistake = eligible
    .filter((c) => c.estUnitProfit >= 50_000)
    .sort((a, b) => b.discountPct - a.discountPct);
  addTop(byBigMistake, Math.ceil(cfg.inspectLimit * 0.20));

  const byExtremeDiscount = [...eligible].sort((a, b) => b.discountPct - a.discountPct);
  addTop(byExtremeDiscount, cfg.inspectLimit);

  return {
    totalInRealm: raw.length,
    eligibleCount: eligible.length + vendorDeals.length,
    skippedKnownTrash,
    candidates: Array.from(picked.values()).slice(0, cfg.inspectLimit),
  };
}

function evaluateTsmGates(item, tierName) {
  const g = TSM_GATES[tierName];
  const failures = [];
  const lane = item.liquidityTier === 'high' ? 'high' : item.liquidityTier === 'low' ? 'low' : 'medium';
  const isLiquid = lane === 'high';
  const isConsumableOrTrade = item.category === 'trade' || item.category === 'consumable';

  if (item.isBoP) failures.push('Bind on Pickup (not tradable).');
  if (item.quality === 0) {
    failures.push('Poor/gray quality (vendor trash).');
  } else if (item.quality === 1 && !isConsumableOrTrade) {
    failures.push(
      `Common/white quality in "${item.categoryLabel}" (only allowed for Trade Goods & Consumables).`
    );
  }
  if (item.category === 'equipment') {
    const ilvl = item.itemLevel ?? 0;
    if (ilvl > 0 && ilvl < TSM_GATES.minEquipItemLevel && item.quality < 3) {
      failures.push(
        `Low-level BoE gear (ilvl ${ilvl}, req. lv ${item.reqLevel ?? '?'} < ${TSM_GATES.minEquipItemLevel}): likely an unsellable trap.`
      );
    }
  }

  // Data-backed anti-trap gates: nobody wants it / falling knife
  if (item.liquidityDeadStock) {
    failures.push(
      `Dead stock: listed for ${item.liquidityDaysSeen}/${item.liquidityWindowDays} days with 0 units absorbed — nobody wants it.`
    );
  }
  if (item.liquidityFallingKnife) {
    failures.push(
      `Falling knife: daily price trend ${item.priceTrendPct}% (≤ ${LIQUIDITY.fallingKnifePct}%) — not a misprice, a collapsing market.`
    );
  }
  if (typeof item.liquidityScore === 'number' && item.liquidityScore < LIQUIDITY.minScore) {
    failures.push(
      `Liquidity score too low (${item.liquidityScore}/100 < ${LIQUIDITY.minScore}): no evidence it sells.`
    );
  }

  const anchor = item.anchorPrice || Math.min(item.wallPrice, item.recentMedian);
  const maxBuyPct = tsmMaxBuyPct(anchor, lane, tierName);
  const tsmThreshold = Math.round(anchor * maxBuyPct);
  if (item.minBuyout > tsmThreshold) {
    const actualPct = Math.round((item.minBuyout / anchor) * 100);
    failures.push(
      `Buyout at ${actualPct}% of anchor (TSM curve requires ≤ ${Math.round(maxBuyPct * 100)}% of ${formatCopper(anchor)} = ${formatCopper(tsmThreshold)}).`
    );
  }

  const minStep = tsmMinStepPct(anchor, lane, tierName);
  if (item.isFallback || item.stepJumpPct < minStep) {
    failures.push(
      `Order-book gap too small (${item.stepJumpPct.toFixed(0)}% < ${minStep}%): not a clean isolated misprice.`
    );
  }

  const maxListings = isLiquid ? g.liquidMaxListings : g.slowMaxListings;
  const maxShare = isLiquid ? g.liquidMaxUndercutShare : g.slowMaxUndercutShare;
  const minWallUnits = isLiquid ? g.liquidMinWallUnits : g.slowMinWallUnits;
  const minWallListings = isLiquid
    ? g.liquidMinWallListings ?? 2
    : g.slowMinWallListings ?? 2;

  if (item.buyListings > maxListings) {
    failures.push(
      `Too many undercut listings (${item.buyListings} > max ${maxListings}): looks like a market drop, not a single mistake.`
    );
  }
  if (item.undercutSharePct / 100 > maxShare) {
    failures.push(
      `Undercut share too high (${item.undercutSharePct}% > max ${Math.round(maxShare * 100)}% of book): crash risk.`
    );
  }
  const clusterUnits = item.wallClusterUnits ?? item.wallUnits;
  const clusterListings = item.wallClusterListings ?? item.wallListings;
  if (clusterUnits < minWallUnits) {
    failures.push(
      `Market wall cluster too thin (${clusterUnits} units within +30% of wall X < min ${minWallUnits}).`
    );
  }
  if (clusterListings < minWallListings) {
    failures.push(
      `Only ${clusterListings} coherent wall listing${clusterListings === 1 ? '' : 's'} within +30% of wall X (need ≥ ${minWallListings} sellers confirming wall price).`
    );
  }

  const minProfit = isLiquid ? g.liquidMinProfitCopper : g.slowMinProfitCopper;
  const minRoi = tsmMinRoiPct(anchor, lane, tierName);
  const effProfit = item.adjNetProfitBatch ?? item.netProfitBatch;

  if (effProfit < minProfit) {
    const depNote =
      (item.expectedDepositCost || 0) > 0
        ? ` after ${formatCopper(item.expectedDepositCost)} est. relist deposit`
        : '';
    failures.push(
      `Expected net profit too low (${formatCopper(effProfit)}${depNote} < min ${formatCopper(minProfit)}).`
    );
  }
  if ((item.deposit24h || 0) > 0 && item.netProfitBatch < item.deposit24h) {
    failures.push(
      `Deposit risk too high: 24h AH deposit (${formatCopper(item.deposit24h)}) exceeds net profit (${formatCopper(item.netProfitBatch)}).`
    );
  }
  if (item.roiPct < minRoi) {
    failures.push(`Net ROI too low (+${item.roiPct}% < min +${minRoi}% for ${formatCopper(anchor)} ${lane} item).`);
  }

  return {
    passed: failures.length === 0,
    tsmMaxBuyPrice: tsmThreshold,
    tsmMaxBuyPct: Math.round(maxBuyPct * 1000) / 10,
    tsmBuyPctOfAnchor: Math.round((item.minBuyout / Math.max(1, anchor)) * 1000) / 10,
    failures,
  };
}

/**
 * Estimates P(sell) in [0.20, 0.95] from measured liquidity, price-bounce ups,
 * and wall cluster confirmation. Guaranteed Vendor Snipes always have P(sell)=1.0.
 */
function estimateSellProbability(record, liquidity) {
  const base = 0.25 + (Math.min(100, Math.max(0, liquidity.score || 0)) / 100) * 0.55;
  const upsBonus = Math.min(0.08, (liquidity.priceUps || 0) * 0.03);
  const wallBonus = (record.wallClusterListings || 0) >= 3 ? 0.05 : 0;
  const srcAdj =
    liquidity.source === 'history' ? 0.04 : liquidity.source === 'category' ? -0.08 : 0;
  const p = base + upsBonus + wallBonus + srcAdj;
  return Math.round(Math.min(0.95, Math.max(0.20, p)) * 100) / 100;
}

/**
 * Finalizes an analyzed order book into a scored + gated opportunity using
 * the given liquidity metrics (recomputes triple anchor, deposit-adjusted profit,
 * gates, EV, score, tier, reasons).
 * Safe to call again on an already finalized record (e.g. after daily history).
 */
export function finalizeOpportunity(baseInput, liquidityInput, cfg = DEFAULT_CONFIG) {
  const liquidity =
    liquidityInput ||
    computeLiquidity({
      category: baseInput?.category,
      hintTier: baseInput?.liquidityHintTier || baseInput?.liquidityTier,
    });

  const base = { ...baseInput };
  const isFallbackRecord = Boolean(baseInput?.isFallback);
  for (const k of [
    'tier',
    'archetype',
    'archetypeLabel',
    'tsmMaxBuyPrice',
    'tsmMaxBuyPct',
    'tsmBuyPctOfAnchor',
    'strictFailures',
    'balancedFailures',
    'reasons',
    'warnings',
  ]) {
    delete base[k];
  }

  // Triple Conservative Anchor: min(wallPrice, recentMedian, weightedDailyMedian)
  const weightedDailyMedian = liquidity.weightedDailyMedian || null;
  const anchorCandidates = [base.wallPrice, base.recentMedian, weightedDailyMedian].filter(
    (v) => Number.isFinite(v) && v > 0
  );
  const anchorPrice = anchorCandidates.length > 0 ? Math.min(...anchorCandidates) : base.recentMedian || base.wallPrice;
  const safeExit = Math.round(anchorPrice * (isFallbackRecord ? 0.98 : 0.99));
  const netProfitUnit = Math.round(safeExit * AH_CUT - base.minBuyout);
  const netProfitBatch = Math.round(base.buyUnits * safeExit * AH_CUT) - base.buyCost;
  const roiPct = base.buyCost > 0 ? Math.round((netProfitBatch / base.buyCost) * 1000) / 10 : 0;

  // Classic 24h AH deposit risk (PaxtionHouse deposit gate)
  const vendorSell = Number(base.vendorSell) || 0;
  const deposit24h =
    vendorSell > 0 ? Math.floor(vendorSell * VENDOR_SNIPE.depositRate24h) * base.buyUnits : 0;
  const expectedRelists =
    liquidity.tier === 'high' ? 1 : liquidity.tier === 'medium' ? 2 : 3;
  const expectedDepositCost = Math.max(0, expectedRelists - 1) * deposit24h;
  const adjNetProfitBatch = netProfitBatch - expectedDepositCost;

  const gapPts = Math.min(18, Math.max(0, base.stepJumpPct * 0.42));
  const isolationPts = Math.min(12, Math.max(0, (1 - base.undercutSharePct / 100) * 14));
  const clusterUnits = base.wallClusterUnits ?? base.wallUnits;
  const wallSolidPts = clusterUnits >= 5 ? 5 : clusterUnits >= 2 ? 3 : 1;
  const scoreAnomaly = Math.round(Math.min(35, gapPts + isolationPts + wallSolidPts));

  const wallVsMed = base.recentMedian > 0 ? base.wallPrice / base.recentMedian : 0;
  const scoreConfirmation =
    wallVsMed >= 0.9 && wallVsMed <= 1.6
      ? 20
      : wallVsMed > 1.6
        ? 16
        : wallVsMed >= 0.75
          ? 13
          : 6;

  const roiPts = Math.min(13, Math.max(0, (roiPct / 65) * 13));
  const profitGold = Math.max(0, adjNetProfitBatch) / 10000;
  const profitPts = Math.min(12, Math.max(0, Math.log10(profitGold + 1) * 7));
  const scoreProfit = Math.round(Math.min(25, roiPts + profitPts));

  const qtyPts = Math.min(6, Math.log10((base.totalQty || 0) + 1) * 4);
  const listingPts = Math.min(3, Math.log10((base.totalListings || 0) + 1) * 3);
  const tierPts = liquidity.tier === 'high' ? 7 : liquidity.tier === 'medium' ? 4 : 1;
  const dataPts = liquidity.source === 'history' ? 4 : liquidity.source === 'observed' ? 2 : 0;
  const scoreLiquidity = Math.round(Math.min(20, qtyPts + listingPts + tierPts + dataPts));

  let totalScore = scoreAnomaly + scoreConfirmation + scoreProfit + scoreLiquidity;
  if (isFallbackRecord) totalScore = Math.min(totalScore, 55);

  const liqFields = {
    liquiditySource: liquidity.source,
    liquidityScore: liquidity.score,
    liquidityTier: liquidity.tier,
    liquidityDaysSeen: liquidity.daysSeen ?? 0,
    liquidityWindowDays: liquidity.windowDays ?? LIQUIDITY.windowDays,
    absorbedUnits: liquidity.absorbedUnits ?? 0,
    absorbedPerDay: Math.round((liquidity.absorbedPerDay || 0) * 100) / 100,
    priceUps: liquidity.priceUps ?? 0,
    priceTrendPct: Math.round((liquidity.priceTrendPct || 0) * 10) / 10,
    liquidityAvgQty: liquidity.avgQty || 0,
    liquidityDeadStock: Boolean(liquidity.deadStock),
    liquidityFallingKnife: Boolean(liquidity.fallingKnife),
    weightedDailyMedian,
  };

  const record = {
    ...base,
    ...liqFields,
    anchorPrice,
    safeExit,
    netProfitUnit,
    netProfitBatch,
    roiPct,
    deposit24h,
    expectedRelists,
    expectedDepositCost,
    adjNetProfitBatch,
    score: totalScore,
    scoreBreakdown: {
      anomaly: scoreAnomaly,
      confirmation: scoreConfirmation,
      profit: scoreProfit,
      liquidity: scoreLiquidity,
    },
  };

  const strictEval = evaluateTsmGates(record, 'strict');
  const balancedEval = evaluateTsmGates(record, 'balanced');

  // Lane 0: Guaranteed Below-Vendor Snipe (risk-free gold; bypasses AH gates)
  const vs = base.vendorSnipe;
  const isQualifyingVendor =
    Boolean(vs && vs.netProfit >= VENDOR_SNIPE.minProfitCopper) && !base.isBoP;
  const preferVendorLane =
    isQualifyingVendor && (!strictEval.passed || vs.netProfit >= adjNetProfitBatch);

  if (preferVendorLane) {
    const vRoi =
      vs.buyCost > 0 ? Math.round((vs.netProfit / vs.buyCost) * 1000) / 10 : 0;
    const vScore = Math.min(100, Math.round(92 + Math.min(8, Math.log10(vs.netProfit / 10000 + 1) * 5)));
    return {
      ...record,
      isVendorSnipe: true,
      tier: 'STRICT',
      archetype: 'VENDOR',
      archetypeLabel: 'Vendor Free Gold',
      safeExit: vendorSell,
      buyUnits: vs.buyUnits,
      buyListings: vs.buyListings,
      buyCost: vs.buyCost,
      buyCutoffIndex: vs.cutoffIndex,
      netProfitUnit: vendorSell - record.minBuyout,
      netProfitBatch: vs.netProfit,
      adjNetProfitBatch: vs.netProfit,
      deposit24h: 0,
      expectedRelists: 0,
      expectedDepositCost: 0,
      roiPct: vRoi,
      sellProbability: 1,
      expectedValue: vs.netProfit,
      score: vScore,
      tsmMaxBuyPrice: vendorSell - 1,
      tsmMaxBuyPct: 100,
      tsmBuyPctOfAnchor: Math.round((record.minBuyout / vendorSell) * 1000) / 10,
      strictFailures: [],
      balancedFailures: [],
      reasons: [
        `Risk-free NPC vendor snipe: ${vs.buyUnits}× listed below NPC sell price (${formatCopper(vendorSell)}). Buy ${vs.buyUnits}× for ${formatCopper(vs.buyCost)} and vendor immediately → +${formatCopper(vs.netProfit)} guaranteed (+${vRoi}% ROI, 0% AH cut, 0 deposit).`,
      ],
      warnings: [],
    };
  }

  const sellProbability = estimateSellProbability(record, liquidity);
  const expectedValue = Math.round(Math.max(0, adjNetProfitBatch) * sellProbability);

  let tier = 'REJECTED';
  let archetype = 'REJECTED';
  let archetypeLabel = 'Rejected';
  if (strictEval.passed) {
    tier = 'STRICT';
    archetype = 'SNIPE';
    archetypeLabel = 'TSM Snipe';
  } else if (balancedEval.passed) {
    tier = 'BALANCED';
    archetype = 'RESET';
    archetypeLabel = 'Reset / Near-Snipe';
  }

  const reasons = [];
  const warnings = [];
  const qtyText = record.buyUnits === 1 ? 'only 1 unit' : `only ${record.buyUnits} units`;
  const listText = record.buyListings === 1 ? '1 listing' : `${record.buyListings} listings`;
  const anchorLabel = weightedDailyMedian
    ? `triple anchor (${formatCopper(record.wallPrice)} wall, ${formatCopper(record.recentMedian)} median, ${formatCopper(weightedDailyMedian)} 14d w-med)`
    : `dual anchor (${formatCopper(record.wallPrice)} wall, ${formatCopper(record.recentMedian)} median)`;
  const upsText = liqFields.priceUps > 0 ? `, ${liqFields.priceUps} floor ups` : '';
  const liqLabel =
    liquidity.source === 'history'
      ? `${liquidity.score}/100 (14d: seen ${liquidity.daysSeen}/14, ${liqFields.absorbedPerDay}/day absorbed${upsText}, trend ${liqFields.priceTrendPct}%)`
      : liquidity.source === 'observed'
        ? `${liquidity.score}/100 (live obs: ${liquidity.daysSeen}d, ${liqFields.absorbedPerDay}/day absorbed${upsText})`
        : `${liquidity.score}/100 (category hint, unverified)`;

  if (tier === 'STRICT') {
    reasons.push(
      `Passed v3 Sniper gates: ${qtyText} (${listText}) at ${strictEval.tsmBuyPctOfAnchor}% of ${anchorLabel} (cap ≤ ${strictEval.tsmMaxBuyPct}%, −${record.stepJumpPct.toFixed(0)}% gap). Liquidity ${liqLabel}.`
    );
    const depSuffix =
      expectedDepositCost > 0
        ? ` (${formatCopper(adjNetProfitBatch)} adj. after ${formatCopper(expectedDepositCost)} est. deposit)`
        : '';
    reasons.push(
      `Action: buy ${record.buyUnits}× for ${formatCopper(record.buyCost)} and relist at ${formatCopper(record.safeExit)} → +${formatCopper(record.netProfitBatch)} net${depSuffix} (+${record.roiPct.toFixed(0)}% ROI · EV +${formatCopper(expectedValue)}).`
    );
    if (isQualifyingVendor) {
      reasons.push(
        `Safety floor: even instant NPC vendoring yields +${formatCopper(vs.netProfit)} guaranteed.`
      );
    }
  } else if (tier === 'BALANCED') {
    reasons.push(
      `Mid-tier opportunity: ${record.buyUnits} units (${listText}) below the ${formatCopper(record.wallPrice)} wall (+${record.stepJumpPct.toFixed(0)}% jump), est. net +${formatCopper(record.netProfitBatch)} (+${record.roiPct.toFixed(0)}% ROI · EV +${formatCopper(expectedValue)}). Liquidity ${liqLabel}.`
    );
  } else {
    reasons.push(
      `Blocked by v3 Sniper filters (${strictEval.failures.length} ${strictEval.failures.length === 1 ? 'reason' : 'reasons'}): shown in Audit view only.`
    );
  }

  if (wallVsMed > 1.4) {
    warnings.push(
      `Order-book wall (${formatCopper(record.wallPrice)}) sits far above recent median (${formatCopper(record.recentMedian)}): exit target is safely capped to the conservative anchor.`
    );
  }
  if (weightedDailyMedian && weightedDailyMedian < Math.min(record.wallPrice, record.recentMedian)) {
    warnings.push(
      `14-day weighted median (${formatCopper(weightedDailyMedian)}) is below current median/wall: exit target tightened to avoid buying a temporary spike.`
    );
  }
  if (deposit24h > 0 && expectedDepositCost > 0) {
    warnings.push(
      `24h AH deposit is ${formatCopper(deposit24h)}/relist (${expectedRelists}× relists est. = −${formatCopper(expectedDepositCost)} expected deposit burn).`
    );
  }
  if (liquidity.source === 'category') {
    warnings.push(
      `Liquidity not measured yet (category hint only, ${liquidity.score}/100): evaluated with medium-lane thresholds until 14-day turnover history is fetched.`
    );
  } else if (liquidity.tier === 'low') {
    warnings.push(
      `Measured liquidity is low (${liquidity.score}/100 · ${liquidity.daysSeen}/${LIQUIDITY.windowDays} days seen · ${liqFields.absorbedPerDay} units/day absorbed): expect slow relists.`
    );
  }
  if (liquidity.source === 'history' && liquidity.absorbedUnits === 0 && liqFields.priceUps === 0 && !liquidity.deadStock) {
    warnings.push(
      `No absorption or price bounce detected in the 14-day history (${liquidity.daysSeen} days listed, 0 units turned over): demand is unproven.`
    );
  }
  if (record.buyUnits > 25) {
    warnings.push(
      `Large batch (${record.buyUnits} units = ${formatCopper(record.buyCost)}): consider buying only the lowest listing (${record.auctions?.[0]?.quantity}× at ${formatCopper(record.minBuyout)}).`
    );
  }

  return {
    ...record,
    isVendorSnipe: false,
    sellProbability,
    expectedValue,
    tier,
    archetype,
    archetypeLabel,
    tsmMaxBuyPrice: strictEval.tsmMaxBuyPrice,
    tsmMaxBuyPct: strictEval.tsmMaxBuyPct,
    tsmBuyPctOfAnchor: strictEval.tsmBuyPctOfAnchor,
    strictFailures: strictEval.failures,
    balancedFailures: balancedEval.failures,
    reasons,
    warnings,
  };
}

export function applyLiquidity(opp, liquidity, cfg = DEFAULT_CONFIG) {
  return finalizeOpportunity(opp, liquidity, cfg);
}

/**
 * Multi-tier Below-Vendor summary (like AHSniper BVCompute):
 * sums every order-book listing priced strictly below NPC vendorSell.
 */
function computeVendorSnipe(auctions, vendorSell) {
  if (!vendorSell || vendorSell <= 0) return null;
  let buyUnits = 0;
  let buyCost = 0;
  let buyListings = 0;
  for (const a of auctions) {
    if (a.price >= vendorSell) break;
    buyUnits += a.quantity;
    buyCost += a.price * a.quantity;
    buyListings += 1;
  }
  if (buyUnits === 0) return null;
  const netProfit = vendorSell * buyUnits - buyCost;
  if (netProfit <= 0) return null;
  return {
    vendorSell,
    buyUnits,
    buyCost,
    buyListings,
    cutoffIndex: buyListings,
    netProfit,
  };
}

export function analyzeOrderBook(candidate, nowData, meta, cfg, liquidityInput = null) {
  const auctions = (nowData.auctions || [])
    .map((a) => ({ price: Number(a.price), quantity: Number(a.quantity || 0) }))
    .filter((a) => a.price > 0 && a.quantity > 0)
    .sort((a, b) => a.price - b.price);

  if (auctions.length === 0) return null;

  const totalQty = auctions.reduce((s, a) => s + a.quantity, 0);
  const totalListings = auctions.length;
  const minBuyout = auctions[0].price;
  const recentMedian = candidate.recentMedian;
  const vendorSell = Number(meta?.vendorSell) || null;
  const vendorSnipe = computeVendorSnipe(auctions, vendorSell);

  let bestCut = null;
  const maxK = Math.min(5, auctions.length - 1);

  for (let k = 1; k <= maxK; k++) {
    const wallPrice = auctions[k].price;
    const safeExit = Math.round(Math.min(wallPrice, recentMedian) * 0.99);
    const maxProfitableBuy = safeExit * AH_CUT;

    let allProfitable = true;
    let buyUnits = 0;
    let buyCost = 0;
    for (let i = 0; i < k; i++) {
      if (auctions[i].price >= maxProfitableBuy) {
        allProfitable = false;
        break;
      }
      buyUnits += auctions[i].quantity;
      buyCost += auctions[i].price * auctions[i].quantity;
    }
    if (!allProfitable || buyUnits === 0) continue;

    const wallSlice = auctions.slice(k);
    const wallUnits = wallSlice.reduce((s, a) => s + a.quantity, 0);
    const wallListings = wallSlice.length;
    // Wall cluster coherence (PaxtionHouse anti-troll): listings within +30% of wallPrice
    const clusterCap = wallPrice * VENDOR_SNIPE.wallClusterMaxRatio;
    let wallClusterUnits = 0;
    let wallClusterListings = 0;
    for (const a of wallSlice) {
      if (a.price <= clusterCap) {
        wallClusterUnits += a.quantity;
        wallClusterListings += 1;
      } else {
        break;
      }
    }

    const netRevenue = Math.round(buyUnits * safeExit * AH_CUT);
    const netProfitBatch = netRevenue - buyCost;
    const netProfitUnit = Math.round(safeExit * AH_CUT - minBuyout);

    if (netProfitUnit <= 0 || netProfitBatch <= 0) continue;

    const bookGapPct = ((wallPrice - minBuyout) / wallPrice) * 100;
    const stepJumpPct = ((wallPrice - auctions[k - 1].price) / wallPrice) * 100;
    const medianDiscountPct = ((recentMedian - minBuyout) / recentMedian) * 100;
    const roiPct = (netProfitBatch / buyCost) * 100;
    const undercutShare = buyUnits / totalQty;

    const cutQuality =
      stepJumpPct * 1.6 +
      bookGapPct * 0.5 +
      (1 - undercutShare) * 40 +
      Math.min(wallClusterUnits, 20) * 1.3 +
      (wallClusterListings >= 2 ? 8 : -10) +
      Math.min(roiPct, 120) * 0.25 -
      (k - 1) * 9;

    if (!bestCut || cutQuality > bestCut.cutQuality) {
      bestCut = {
        k,
        buyListings: k,
        buyUnits,
        buyCost,
        wallPrice,
        wallUnits,
        wallListings,
        wallClusterUnits,
        wallClusterListings,
        safeExit,
        netProfitBatch,
        netProfitUnit,
        bookGapPct,
        stepJumpPct,
        medianDiscountPct,
        roiPct,
        undercutShare,
        cutQuality,
      };
    }
  }

  let isFallback = false;
  if (!bestCut) {
    const safeExit = Math.round((recentMedian || vendorSell || minBuyout) * 0.98);
    const netProfitUnit = Math.round(safeExit * AH_CUT - minBuyout);
    const hasQualifyingVendor =
      Boolean(vendorSnipe && vendorSnipe.netProfit >= VENDOR_SNIPE.minProfitCopper) && !meta?.isBoP;
    if (netProfitUnit <= 0 && !hasQualifyingVendor) return null;

    const breakEven = safeExit * AH_CUT;
    const below = auctions.filter((a) => a.price < breakEven);
    const buyUnits = below.length ? below.reduce((s, a) => s + a.quantity, 0) : vendorSnipe.buyUnits;
    const buyCost = below.length
      ? below.reduce((s, a) => s + a.price * a.quantity, 0)
      : vendorSnipe.buyCost;
    const k = below.length || vendorSnipe.cutoffIndex;
    const wallPrice = auctions[k]?.price ?? recentMedian ?? vendorSell ?? minBuyout;
    const wallSlice = auctions.slice(k);
    const wallUnits = wallSlice.reduce((s, a) => s + a.quantity, 0);
    const clusterCap = wallPrice * VENDOR_SNIPE.wallClusterMaxRatio;
    const wallCluster = wallSlice.filter((a) => a.price <= clusterCap);
    const netProfitBatch = Math.round(buyUnits * safeExit * AH_CUT) - buyCost;
    if (netProfitBatch <= 0 && !hasQualifyingVendor) return null;

    isFallback = true;
    bestCut = {
      k,
      buyListings: k,
      buyUnits,
      buyCost,
      wallPrice,
      wallUnits,
      wallListings: wallSlice.length,
      wallClusterUnits: wallCluster.reduce((s, a) => s + a.quantity, 0),
      wallClusterListings: wallCluster.length,
      safeExit,
      netProfitBatch,
      netProfitUnit,
      bookGapPct: wallPrice > 0 ? ((wallPrice - minBuyout) / wallPrice) * 100 : 0,
      stepJumpPct:
        k < auctions.length && wallPrice > 0
          ? ((wallPrice - auctions[Math.max(0, k - 1)].price) / wallPrice) * 100
          : 0,
      medianDiscountPct: recentMedian > 0 ? ((recentMedian - minBuyout) / recentMedian) * 100 : 0,
      roiPct: buyCost > 0 ? (netProfitBatch / buyCost) * 100 : 0,
      undercutShare: buyUnits / totalQty,
      cutQuality: 0,
    };
  }

  const category = meta?.category || 'other';
  const categoryLabel = meta?.categoryLabel || 'Other';

  const baseRecord = {
    itemId: candidate.itemId,
    name: meta?.name || `Item #${candidate.itemId}`,
    unknownMeta: !meta?.name,
    quality: meta?.quality ?? 0,
    itemLevel: meta?.itemLevel ?? null,
    reqLevel: meta?.reqLevel ?? null,
    isBoP: Boolean(meta?.isBoP),
    isBoE: Boolean(meta?.isBoE),
    vendorSell,
    vendorSnipe,
    icon: iconUrl(meta?.icon),
    category,
    categoryLabel,
    liquidityHintTier: meta?.liquidityTier || null,
    isFallback,
    minBuyout,
    recentMedian,
    wallPrice: bestCut.wallPrice,
    wallUnits: bestCut.wallUnits,
    wallListings: bestCut.wallListings,
    wallClusterUnits: bestCut.wallClusterUnits,
    wallClusterListings: bestCut.wallClusterListings,
    safeExit: bestCut.safeExit,
    buyListings: bestCut.buyListings,
    buyUnits: bestCut.buyUnits,
    buyCost: bestCut.buyCost,
    netProfitUnit: bestCut.netProfitUnit,
    netProfitBatch: bestCut.netProfitBatch,
    roiPct: Math.round(bestCut.roiPct * 10) / 10,
    bookGapPct: Math.round(bestCut.bookGapPct * 10) / 10,
    stepJumpPct: Math.round(bestCut.stepJumpPct * 10) / 10,
    medianDiscountPct: Math.round(bestCut.medianDiscountPct * 10) / 10,
    undercutSharePct: Math.round(bestCut.undercutShare * 1000) / 10,
    totalQty,
    totalListings,
    buyCutoffIndex: bestCut.k,
    auctions: auctions.slice(0, 18),
    lastSeen: nowData.lastSeen || null,
    wowheadUrl: `https://www.wowhead.com/forever/item=${candidate.itemId}`,
    undermineUrl: `https://undermine.exchange/#${cfg.region}-${cfg.realm}/${candidate.itemId}`,
  };

  const liquidity = computeLiquidity({
    category,
    hintTier: meta?.liquidityTier || null,
    daily: liquidityInput?.daily || null,
    obs: liquidityInput?.obs || null,
    nowMs: liquidityInput?.nowMs ?? Date.now(),
  });

  return finalizeOpportunity(baseRecord, liquidity, cfg);
}

/**
 * Builds the top-N real-time in-game sniper target list from the full realm
 * snapshot + caches, using the v3 TSM price-tiered curve, triple anchor,
 * deposit risk check, and vendor sell floor.
 * Designed for 50-item batch queries (`C_AuctionHouse.SearchForItemKeys`).
 */
export function buildAddonTargets(
  realmItems,
  {
    metaCache = {},
    dailyCache = {},
    obsStore = {},
    ignoredSet = new Set(),
    opportunities = [],
    maxTargets = 150,
    nowMs = Date.now(),
  } = {}
) {
  const raw = Object.values(realmItems?.items || {});
  const oppById = new Map((opportunities || []).map((o) => [o.itemId, o]));
  const rows = [];

  for (const v of raw) {
    const id = Number(v.item);
    if (!id || ignoredSet.has(id)) continue;

    const qty = Number(v.quantity) || 0;
    const med = Number(v.recentMedian) || 0;
    const meta = metaCache?.[String(id)];
    const vendorSell = Number(meta?.vendorSell) || 0;

    if (meta && !meta.missing && !meta.seeded) {
      const cat = meta.category || 'other';
      const isTradeOrConsumable = cat === 'trade' || cat === 'consumable';
      const ilvl = meta.itemLevel ?? 0;
      const isTrash =
        Boolean(meta.isBoP) ||
        meta.quality === 0 ||
        (meta.quality === 1 && !isTradeOrConsumable) ||
        (cat === 'equipment' &&
          ilvl > 0 &&
          ilvl < TSM_GATES.minEquipItemLevel &&
          (meta.quality ?? 0) < 3);
      if (isTrash) continue;
    }

    if (qty < 3 || med < 5_000) continue; // focus real-time scanner on >= 50s active items

    const cachedDaily = dailyCache?.[String(id)];
    const freshDaily =
      cachedDaily &&
      Array.isArray(cachedDaily.rows) &&
      cachedDaily.rows.length > 0 &&
      nowMs - (cachedDaily.at || 0) < LIQUIDITY.dailyCacheTtlMs
        ? cachedDaily.rows
        : null;
    const liq = computeLiquidity({
      category: meta?.category || 'other',
      hintTier: meta?.liquidityTier || null,
      daily: freshDaily,
      obs: obsStore?.[String(id)] || null,
      nowMs,
    });
    if (liq.deadStock || liq.fallingKnife || liq.score < LIQUIDITY.minScore) continue;

    const opp = oppById.get(id);
    const anchorCandidates = [med, liq.weightedDailyMedian, opp?.wallPrice].filter(
      (x) => Number.isFinite(x) && x > 0
    );
    const anchor = anchorCandidates.length > 0 ? Math.min(...anchorCandidates) : med;
    if (anchor < 5_000) continue;

    const lane = liq.tier === 'high' ? 'high' : liq.tier === 'low' ? 'low' : 'medium';
    const pct = tsmMaxBuyPct(anchor, lane, 'strict');
    let maxBuy = Math.floor(anchor * pct);

    // Ensure deposit & min profit margin for single-unit items
    const safeExit = Math.round(anchor * 0.99);
    const deposit24h =
      vendorSell > 0 ? Math.floor(vendorSell * VENDOR_SNIPE.depositRate24h) : 0;
    const minUnitNet =
      meta?.category === 'trade' || meta?.category === 'consumable'
        ? Math.max(1_000, deposit24h)
        : Math.max(5_000, deposit24h * 2);
    const maxByProfit = Math.floor(safeExit * AH_CUT) - minUnitNet;
    maxBuy = Math.min(maxBuy, maxByProfit);

    // Never undercut the guaranteed vendor floor (TSM VendorSell - 1c)
    if (vendorSell > 1) {
      maxBuy = Math.max(maxBuy, vendorSell - 1);
    }
    if (maxBuy <= 0) continue;

    const isConsumableOrTrade =
      meta?.category === 'trade' || meta?.category === 'consumable';
    const oppBoost =
      opp?.tier === 'STRICT' ? 10 : opp?.tier === 'BALANCED' ? 4 : 1;
    const catWeight = isConsumableOrTrade ? 2.4 : meta?.category === 'equipment' ? 1.1 : 0.85;
    const liqWeight = 0.5 + liq.score / 100;
    const priority =
      oppBoost *
      catWeight *
      liqWeight *
      Math.log10(qty + 2) *
      Math.log10(anchor / 1000 + 2);

    rows.push({
      id,
      name: meta?.name || null,
      maxBuy,
      anchor,
      vendorSell,
      liqScore: liq.score,
      qty,
      priority,
    });
  }

  rows.sort((a, b) => b.priority - a.priority);
  return rows.slice(0, maxTargets).map(({ priority: _p, ...r }) => r);
}

/**
 * Encodes target list into compact copy-paste format for FlipRadarSniper in-game import:
 *   FR1:<unixSec>:<region>/<realm>|<id>:<maxBuy>:<anchor>:<vendor>:<liq>,...
 */
export function encodeAddonString({ targets = [], region = 'euf', realm = 'pve-alliance', generatedAt = Date.now() }) {
  const ts = Math.floor(
    (typeof generatedAt === 'number' ? generatedAt : Date.parse(generatedAt) || Date.now()) / 1000
  );
  const body = targets
    .map((t) => `${t.id}:${t.maxBuy}:${t.anchor}:${t.vendorSell || 0}:${t.liqScore || 0}`)
    .join(',');
  return `FR1:${ts}:${region}/${realm}|${body}`;
}

/**
 * Formats target list as a self-contained Lua file (`FlipRadarSniper/Data.lua`)
 * synced automatically to the local WoW AddOns directory.
 */
export function formatAddonLua({ targets = [], region = 'euf', realm = 'pve-alliance', generatedAt = Date.now() }) {
  const ts = Math.floor(
    (typeof generatedAt === 'number' ? generatedAt : Date.parse(generatedAt) || Date.now()) / 1000
  );
  const lines = [
    '-- Auto-generated by Flip Radar (' + ENGINE_VERSION + ') — do not edit manually.',
    'FlipRadarSniperData = {',
    `  version = "${ENGINE_VERSION}",`,
    `  region = "${region}",`,
    `  realm = "${realm}",`,
    `  updated = ${ts},`,
    '  targets = {',
  ];
  for (const t of targets) {
    const safeName = t.name ? String(t.name).replace(/\\/g, '\\\\').replace(/"/g, '\\"') : '';
    lines.push(
      `    [${t.id}] = { max = ${t.maxBuy}, anc = ${t.anchor}, v = ${t.vendorSell || 0}, liq = ${t.liqScore || 0}, n = "${safeName}" },`
    );
  }
  lines.push('  },');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

export async function runScanCore({
  apiKey,
  config = {},
  etag = null,
  force = false,
  ignoredSet = new Set(),
  metaCache = {},
  dailyCache = {},
  obsStore = {},
  maxMetaFetches = Infinity,
  maxHistoryFetches = Infinity,
  nowMs = null,
  onProgress = () => {},
}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const now = nowMs ?? Date.now();
  const prevEtag = force ? null : etag;
  const startedAt = now;

  onProgress({ phase: 'discovery', message: `Checking ${cfg.region}/${cfg.realm} snapshot…` });

  const discovery = await undermineFetch(
    `/v1/realm/${cfg.region}/${cfg.realm}/items.json`,
    apiKey,
    prevEtag
  );

  if (discovery.notModified) {
    return { notModified: true, etag: discovery.etag, checkedAt: new Date(now).toISOString() };
  }

  const realmItems = discovery.result;
  const { totalInRealm, eligibleCount, skippedKnownTrash, candidates } = preselectCandidates(
    realmItems,
    cfg,
    ignoredSet,
    metaCache,
    dailyCache,
    now
  );

  onProgress({
    phase: 'books',
    total: candidates.length,
    done: 0,
    message: `${eligibleCount} candidates out of ${totalInRealm} items → running v3 Sniper checks on ${candidates.length} order books…`,
  });

  const metaBudget = { remaining: maxMetaFetches };
  const initialMetaCount = Object.keys(metaCache).length;
  let completed = 0;

  const analyzed = await mapPool(candidates, cfg.concurrency, async (cand) => {
    try {
      const [nowRes, meta] = await Promise.all([
        undermineFetch(`/v1/realm/${cfg.region}/${cfg.realm}/items/${cand.itemId}/now.json`, apiKey),
        resolveItemMeta(cand.itemId, metaCache, metaBudget),
      ]);
      const idKey = String(cand.itemId);
      const cachedDaily = dailyCache[idKey];
      const freshDaily =
        cachedDaily && now - (cachedDaily.at || 0) < LIQUIDITY.dailyCacheTtlMs
          ? cachedDaily.rows || null
          : null;
      const result = analyzeOrderBook(cand, nowRes.result, meta, cfg, {
        daily: freshDaily,
        obs: obsStore[idKey] || null,
        nowMs: now,
      });
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `v3 Sniper check: ${completed}/${candidates.length} order books…`,
      });
      return result;
    } catch {
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `v3 Sniper check: ${completed}/${candidates.length} order books…`,
      });
      return null;
    }
  });

  // ——— Liquidity verification: prioritize books closest to STRICT (fixes cold-start) ———
  let dailyCacheDirty = false;
  let historyFetched = 0;
  const historyAllowed = !Number.isFinite(maxHistoryFetches) || maxHistoryFetches > 0;
  if (historyAllowed) {
    const needHistory = analyzed
      .filter(Boolean)
      .filter((o) => {
        if (o.archetype === 'VENDOR') return false; // guaranteed vendor gold doesn't need daily.json
        const cached = dailyCache[String(o.itemId)];
        if (cached && now - (cached.at || 0) < LIQUIDITY.dailyCacheTtlMs) return false;
        if (o.isBoP || o.quality === 0) return false;
        if (o.netProfitBatch < TSM_GATES.balanced.slowMinProfitCopper) return false;
        return o.stepJumpPct >= 10 && o.roiPct >= 12;
      })
      .sort((a, b) => {
        // Prioritize BALANCED/STRICT candidates first (1 gate away from verified STRICT)
        const aNear = a.tier === 'STRICT' ? 2 : a.tier === 'BALANCED' ? 1 : 0;
        const bNear = b.tier === 'STRICT' ? 2 : b.tier === 'BALANCED' ? 1 : 0;
        if (bNear !== aNear) return bNear - aNear;
        return b.netProfitBatch * Math.max(1, b.roiPct) - a.netProfitBatch * Math.max(1, a.roiPct);
      });
    const toFetch = Number.isFinite(maxHistoryFetches)
      ? needHistory.slice(0, maxHistoryFetches)
      : needHistory;
    historyFetched = toFetch.length;

    if (toFetch.length > 0) {
      onProgress({
        phase: 'liquidity',
        total: toFetch.length,
        done: 0,
        message: `Verifying 14-day turnover history for ${toFetch.length} candidate(s)…`,
      });
      let hDone = 0;
      await mapPool(toFetch, 2, async (opp) => {
        try {
          const res = await undermineFetch(
            `/v1/realm/${cfg.region}/${cfg.realm}/items/${opp.itemId}/daily.json`,
            apiKey
          );
          const rows = normalizeDailyRows(res.result);
          dailyCache[String(opp.itemId)] = { at: now, rows: rows.length ? rows : null };
          dailyCacheDirty = true;
          const liq = computeLiquidity({
            category: opp.category,
            hintTier: opp.liquidityHintTier,
            daily: rows.length ? rows : null,
            obs: obsStore[String(opp.itemId)] || null,
            nowMs: now,
          });
          const idx = analyzed.findIndex((x) => x && x.itemId === opp.itemId);
          if (idx >= 0) analyzed[idx] = applyLiquidity(opp, liq, cfg);
        } catch {
          // Cache the miss briefly so the subrequest budget is not burned retrying.
          dailyCache[String(opp.itemId)] = { at: now, rows: null, failed: true };
          dailyCacheDirty = true;
        }
        hDone++;
        onProgress({
          phase: 'liquidity',
          total: toFetch.length,
          done: hDone,
          message: `Liquidity check: ${hDone}/${toFetch.length} history files…`,
        });
      });
    }
    pruneDailyCache(dailyCache, LIQUIDITY.maxDailyCacheItems, now);
  }

  // ——— Live observations: accumulate quantity drops + price-bounce `ups` across scans ———
  let obsDirty = false;
  for (const opp of analyzed) {
    if (!opp) continue;
    updateObsStore(
      obsStore,
      {
        itemId: opp.itemId,
        minBuyout: opp.minBuyout,
        totalQty: opp.totalQty,
        recentMedian: opp.recentMedian,
      },
      now
    );
    obsDirty = true;
  }
  pruneObsStore(obsStore, LIQUIDITY.maxObsItems, now);

  const tierRank = { STRICT: 3, BALANCED: 2, REJECTED: 1 };
  const opportunities = analyzed
    .filter(Boolean)
    .sort((a, b) => {
      if (tierRank[b.tier] !== tierRank[a.tier]) return tierRank[b.tier] - tierRank[a.tier];
      if ((b.expectedValue || 0) !== (a.expectedValue || 0)) {
        return (b.expectedValue || 0) - (a.expectedValue || 0);
      }
      if (b.score !== a.score) return b.score - a.score;
      return b.netProfitBatch - a.netProfitBatch;
    });

  const strictCount = opportunities.filter((o) => o.tier === 'STRICT').length;
  const vendorCount = opportunities.filter((o) => o.archetype === 'VENDOR').length;
  const balancedCount = opportunities.filter((o) => o.tier === 'BALANCED').length;
  const rejectedCount = opportunities.filter((o) => o.tier === 'REJECTED').length;
  const liquidityVerifiedCount = opportunities.filter((o) => o.liquiditySource !== 'category').length;

  const addonTargets = buildAddonTargets(realmItems, {
    metaCache,
    dailyCache,
    obsStore,
    ignoredSet,
    opportunities,
    maxTargets: 150,
    nowMs: now,
  });

  return {
    notModified: false,
    engineVersion: ENGINE_VERSION,
    metaDirty:
      Object.keys(metaCache).length !== initialMetaCount || metaBudget.remaining < maxMetaFetches,
    dailyCacheDirty,
    obsDirty,
    etag: discovery.etag,
    scannedAt: new Date(now).toISOString(),
    durationMs: Date.now() - startedAt,
    snapshotAt: realmItems.lastUpdated || null,
    region: cfg.region,
    realm: cfg.realm,
    stats: {
      totalInRealm,
      eligibleCount,
      skippedKnownTrash,
      inspectedBooks: candidates.length,
      foundCount: strictCount + balancedCount,
      snipeCount: strictCount,
      vendorCount,
      resetCount: balancedCount,
      rejectedCount,
      historyFetched,
      liquidityVerifiedCount,
      addonTargetCount: addonTargets.length,
    },
    addonTargets,
    opportunities,
  };
}
