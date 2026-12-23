/**
 * lib/core.mjs — Motore TSM Sniper 100% pure Web-Standard ESM
 * (zero dipendenze Node.js: condiviso tra Cloudflare Worker e server locale).
 */

const API = 'https://api.undermine.exchange';
const AH_CUT = 0.95; // 5% Casa d'Aste
const META_URL = 'https://nether.wowhead.com/forever/tooltip/item';
const META_FALLBACK_URL = 'https://nether.wowhead.com/classic/tooltip/item';
const ICON_TEMPLATE = 'https://wow.zamimg.com/images/wow/icons/large/{icon}.jpg';

export const DEFAULT_CONFIG = {
  region: 'euf',
  realm: 'pve-alliance',
  pollIntervalMs: 60_000,
  inspectLimit: 60,
  preMinStandardCopper: 5_000, // ≥ 50s mediana
  preMinDiscountPct: 22, // ≥ 22% sotto mediana
  preMinProfitCopper: 1_000, // ≥ 10s unitario (permette batch ≥ 1g)
  preMinTotalQty: 3,
  concurrency: 6,
};

export const TSM_GATES = {
  minEquipItemLevel: 40,
  minOtherQuality: 2,
  strict: {
    liquidMaxBuyPct: 0.72,
    liquidMinStepPct: 22,
    liquidMinProfitCopper: 10_000, // ≥ 1g netto
    liquidMinRoiPct: 28,
    liquidMaxListings: 2,
    liquidMaxUndercutShare: 0.30,
    liquidMinWallUnits: 4,

    slowMaxBuyPct: 0.62,
    slowMinStepPct: 30,
    slowMinProfitCopper: 10_000, // ≥ 1g netto
    slowMinRoiPct: 45,
    slowMaxListings: 2,
    slowMaxUndercutShare: 0.30,
    slowMinWallUnits: 2,
    slowMinWallListings: 2,
  },
  balanced: {
    liquidMaxBuyPct: 0.80,
    liquidMinStepPct: 14,
    liquidMinProfitCopper: 10_000, // ≥ 1g netto
    liquidMinRoiPct: 18,
    liquidMaxListings: 4,
    liquidMaxUndercutShare: 0.45,
    liquidMinWallUnits: 3,

    slowMaxBuyPct: 0.72,
    slowMinStepPct: 18,
    slowMinProfitCopper: 10_000, // ≥ 1g netto
    slowMinRoiPct: 25,
    slowMaxListings: 4,
    slowMaxUndercutShare: 0.45,
    slowMinWallUnits: 2,
    slowMinWallListings: 2,
  },
};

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

  if (
    /^(recipe|pattern|plans|formula|schematic|manual|design|technique):/i.test(name) ||
    tl.includes('teaches you how to')
  ) {
    return {
      category: 'recipe',
      categoryLabel: 'Ricetta',
      liquidityTier: 'low',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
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
      categoryLabel: quality >= 3 ? 'Equip Raro/Epico' : 'Equip BoE',
      liquidityTier: 'low',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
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
      categoryLabel: 'Consumabile',
      liquidityTier: 'high',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
    };
  }

  if (
    /\b(lotus|bloom|moss|leaf|weed|thorn|kelp|root|sage|gromsblood|plaguebloom|dreamfoil|silversage|mountain silversage|ore|bar|stone|crystal|shard|dust|essence|leather|hide|scale|cloth|silk|wool|linen|runecloth|mooncloth|felcloth|arcanite|thorium|mithril|truesilver|pearl|diamond|sapphire|ruby|emerald|opal|elemental|globe|heart|orb|venom|sac|eye|ichor|meat|fish|clam|thread|dye|vial|core|blood|sinew|bone|feather|wax)\b/i.test(
      n
    )
  ) {
    return {
      category: 'trade',
      categoryLabel: 'Materiale',
      liquidityTier: 'high',
      itemLevel,
      reqLevel,
      isBoP,
      isBoE,
    };
  }

  return {
    category: 'other',
    categoryLabel: 'Altro',
    liquidityTier: 'medium',
    itemLevel,
    reqLevel,
    isBoP,
    isBoE,
  };
}

export async function resolveItemMeta(itemId, cache, budget = { remaining: Infinity }) {
  const key = String(itemId);
  const existing = cache[key];
  if (existing && !existing.seeded && existing.metaVersion === 2) {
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
          'User-Agent': 'Mozilla/5.0 (flip-radar/2.0)',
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
        metaVersion: 2,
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
  cache[key] = { missing: true, metaVersion: 2, checkedAt: Date.now() };
  return null;
}

export async function undermineFetch(path, apiKey, etag = null) {
  const headers = {
    Authorization: `ApiKey ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'flip-radar/2.0 (Classic Forever EU)',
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
  if (!json || json.result == null) throw new Error(`Undermine ${path}: risposta inattesa`);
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

export function preselectCandidates(realmItems, cfg, ignoredSet = new Set()) {
  const raw = Object.values(realmItems.items || {});
  const eligible = [];

  for (const v of raw) {
    const itemId = Number(v.item);
    if (ignoredSet.has(itemId)) continue;

    const price = v.price;
    const qty = v.quantity ?? 0;
    const med = v.recentMedian;
    if (!price || price <= 0) continue;
    if (qty < cfg.preMinTotalQty) continue;
    if (!med || med < cfg.preMinStandardCopper) continue;
    if (price < 0.03 * med) continue;

    const discountPct = ((med - price) / med) * 100;
    if (discountPct < cfg.preMinDiscountPct) continue;

    const estUnitProfit = Math.round(med * AH_CUT - price);
    if (estUnitProfit < cfg.preMinProfitCopper) continue;

    eligible.push({
      itemId,
      price,
      qty,
      recentMedian: med,
      discountPct,
      estUnitProfit,
    });
  }

  const picked = new Map();
  const addTop = (arr, limit) => {
    for (const c of arr.slice(0, limit)) {
      if (!picked.has(c.itemId)) picked.set(c.itemId, c);
    }
  };

  const byProfitLiq = [...eligible].sort(
    (a, b) =>
      b.estUnitProfit * Math.log10(b.qty + 2) - a.estUnitProfit * Math.log10(a.qty + 2)
  );
  addTop(byProfitLiq, Math.ceil(cfg.inspectLimit * 0.35));

  const byHighVolume = eligible
    .filter((c) => c.qty >= 25)
    .sort((a, b) => b.discountPct * Math.log10(b.qty) - a.discountPct * Math.log10(a.qty));
  addTop(byHighVolume, Math.ceil(cfg.inspectLimit * 0.30));

  const byBigMistake = eligible
    .filter((c) => c.estUnitProfit >= 100_000)
    .sort((a, b) => b.discountPct - a.discountPct);
  addTop(byBigMistake, Math.ceil(cfg.inspectLimit * 0.20));

  const byExtremeDiscount = [...eligible].sort((a, b) => b.discountPct - a.discountPct);
  addTop(byExtremeDiscount, cfg.inspectLimit);

  return {
    totalInRealm: raw.length,
    eligibleCount: eligible.length,
    candidates: Array.from(picked.values()).slice(0, cfg.inspectLimit),
  };
}

function evaluateTsmGates(item, tierName) {
  const g = TSM_GATES[tierName];
  const failures = [];
  const isLiquid = item.liquidityTier === 'high';

  if (item.isBoP) failures.push('Oggetto BoP (non commerciabile).');
  if (item.quality === 0) {
    failures.push('Qualità grigia (spazzatura da vendor).');
  } else if (item.quality === 1 && !isLiquid) {
    failures.push(
      `Qualità bianca su categoria "${item.categoryLabel}" (ammessa solo su Materiali/Consumabili).`
    );
  }
  if (item.category === 'equipment') {
    const ilvl = item.itemLevel ?? 0;
    if (ilvl > 0 && ilvl < TSM_GATES.minEquipItemLevel && item.quality < 3) {
      failures.push(
        `Equip BoE di livello troppo basso (ilvl ${ilvl}, req. lv ${item.reqLevel ?? '?'} < ${TSM_GATES.minEquipItemLevel}): alta probabilità di trappola invendibile.`
      );
    }
  }

  const maxBuyPct = isLiquid ? g.liquidMaxBuyPct : g.slowMaxBuyPct;
  const minAnchor = Math.min(item.wallPrice, item.recentMedian);
  const tsmThreshold = Math.round(minAnchor * maxBuyPct);
  if (item.minBuyout > tsmThreshold) {
    const actualPct = Math.round((item.minBuyout / minAnchor) * 100);
    failures.push(
      `Prezzo al ${actualPct}% della doppia ancora (soglia TSM ≤ ${Math.round(maxBuyPct * 100)}% di ${formatCopper(minAnchor)} = ${formatCopper(tsmThreshold)}).`
    );
  }

  const minStep = isLiquid ? g.liquidMinStepPct : g.slowMinStepPct;
  if (item.isFallback || item.stepJumpPct < minStep) {
    failures.push(
      `Scalino sull'Order Book insufficiente (${item.stepJumpPct.toFixed(0)}% < ${minStep}%): nessuna anomalia isolata netta.`
    );
  }

  const maxListings = isLiquid ? g.liquidMaxListings : g.slowMaxListings;
  const maxShare = isLiquid ? g.liquidMaxUndercutShare : g.slowMaxUndercutShare;
  const minWallUnits = isLiquid ? g.liquidMinWallUnits : g.slowMinWallUnits;

  if (item.buyListings > maxListings) {
    failures.push(
      `Troppi listini sottocosto (${item.buyListings} > max ${maxListings}): sembra un ribasso di mercato, non un errore singolo.`
    );
  }
  if (item.undercutSharePct / 100 > maxShare) {
    failures.push(
      `Quota sottocosto troppo alta (${item.undercutSharePct}% > max ${Math.round(maxShare * 100)}% del book): rischio crollo mercato.`
    );
  }
  if (item.wallUnits < minWallUnits) {
    failures.push(`Muro X troppo debole (${item.wallUnits} unità < min ${minWallUnits}).`);
  }
  if (!isLiquid && g.slowMinWallListings && item.wallListings < g.slowMinWallListings) {
    failures.push(
      `Solo ${item.wallListings} altro listino sul muro (serve ≥ ${g.slowMinWallListings} venditori a conferma del prezzo X).`
    );
  }

  const minProfit = isLiquid ? g.liquidMinProfitCopper : g.slowMinProfitCopper;
  const minRoi = isLiquid ? g.liquidMinRoiPct : g.slowMinRoiPct;

  if (item.netProfitBatch < minProfit) {
    failures.push(
      `Profitto netto lotto troppo basso (${formatCopper(item.netProfitBatch)} < min ${formatCopper(minProfit)}).`
    );
  }
  if (item.roiPct < minRoi) {
    failures.push(`ROI netto troppo basso (+${item.roiPct}% < min +${minRoi}%).`);
  }

  return {
    passed: failures.length === 0,
    tsmMaxBuyPrice: tsmThreshold,
    tsmBuyPctOfAnchor: Math.round((item.minBuyout / minAnchor) * 1000) / 10,
    failures,
  };
}

export function analyzeOrderBook(candidate, nowData, meta, cfg) {
  const auctions = (nowData.auctions || [])
    .map((a) => ({ price: Number(a.price), quantity: Number(a.quantity || 0) }))
    .filter((a) => a.price > 0 && a.quantity > 0)
    .sort((a, b) => a.price - b.price);

  if (auctions.length === 0) return null;

  const totalQty = auctions.reduce((s, a) => s + a.quantity, 0);
  const totalListings = auctions.length;
  const minBuyout = auctions[0].price;
  const recentMedian = candidate.recentMedian;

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

    const wallUnits = auctions.slice(k).reduce((s, a) => s + a.quantity, 0);
    const wallListings = auctions.length - k;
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
      Math.min(wallUnits, 20) * 1.2 +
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
    const safeExit = Math.round(recentMedian * 0.98);
    const netProfitUnit = Math.round(safeExit * AH_CUT - minBuyout);
    if (netProfitUnit <= 0) return null;

    const breakEven = safeExit * AH_CUT;
    const below = auctions.filter((a) => a.price < breakEven);
    const buyUnits = below.reduce((s, a) => s + a.quantity, 0);
    const buyCost = below.reduce((s, a) => s + a.price * a.quantity, 0);
    const k = below.length;
    const wallPrice = auctions[k]?.price ?? recentMedian;
    const wallUnits = auctions.slice(k).reduce((s, a) => s + a.quantity, 0);
    const netProfitBatch = Math.round(buyUnits * safeExit * AH_CUT) - buyCost;
    if (netProfitBatch <= 0) return null;

    isFallback = true;
    bestCut = {
      k,
      buyListings: k,
      buyUnits,
      buyCost,
      wallPrice,
      wallUnits,
      wallListings: Math.max(0, auctions.length - k),
      safeExit,
      netProfitBatch,
      netProfitUnit,
      bookGapPct: ((wallPrice - minBuyout) / wallPrice) * 100,
      stepJumpPct:
        k < auctions.length
          ? ((wallPrice - auctions[Math.max(0, k - 1)].price) / wallPrice) * 100
          : 0,
      medianDiscountPct: ((recentMedian - minBuyout) / recentMedian) * 100,
      roiPct: buyCost > 0 ? (netProfitBatch / buyCost) * 100 : 0,
      undercutShare: buyUnits / totalQty,
      cutQuality: 0,
    };
  }

  const category = meta?.category || 'other';
  const categoryLabel = meta?.categoryLabel || 'Altro';
  const liquidityTier = meta?.liquidityTier || 'medium';

  const gapPts = Math.min(18, Math.max(0, bestCut.stepJumpPct * 0.42));
  const isolationPts = Math.min(12, Math.max(0, (1 - bestCut.undercutShare) * 14));
  const wallSolidPts = bestCut.wallUnits >= 5 ? 5 : bestCut.wallUnits >= 2 ? 3 : 1;
  const scoreAnomaly = Math.round(Math.min(35, gapPts + isolationPts + wallSolidPts));

  const wallVsMed = bestCut.wallPrice / recentMedian;
  const scoreConfirmation =
    wallVsMed >= 0.9 && wallVsMed <= 1.6
      ? 20
      : wallVsMed > 1.6
        ? 16
        : wallVsMed >= 0.75
          ? 13
          : 6;

  const roiPts = Math.min(13, Math.max(0, (bestCut.roiPct / 65) * 13));
  const profitGold = bestCut.netProfitBatch / 10000;
  const profitPts = Math.min(12, Math.max(0, Math.log10(profitGold + 1) * 7));
  const scoreProfit = Math.round(Math.min(25, roiPts + profitPts));

  const qtyPts = Math.min(8, Math.log10(totalQty + 1) * 5);
  const listingPts = Math.min(4, Math.log10(totalListings + 1) * 4);
  const tierPts = liquidityTier === 'high' ? 8 : liquidityTier === 'medium' ? 4 : 1;
  const scoreLiquidity = Math.round(Math.min(20, qtyPts + listingPts + tierPts));

  let totalScore = scoreAnomaly + scoreConfirmation + scoreProfit + scoreLiquidity;
  if (isFallback) totalScore = Math.min(totalScore, 55);

  const baseRecord = {
    itemId: candidate.itemId,
    name: meta?.name || `Item #${candidate.itemId}`,
    unknownMeta: !meta?.name,
    quality: meta?.quality ?? 0,
    itemLevel: meta?.itemLevel ?? null,
    reqLevel: meta?.reqLevel ?? null,
    isBoP: Boolean(meta?.isBoP),
    isBoE: Boolean(meta?.isBoE),
    icon: iconUrl(meta?.icon),
    category,
    categoryLabel,
    liquidityTier,
    isFallback,
    score: totalScore,
    scoreBreakdown: {
      anomaly: scoreAnomaly,
      confirmation: scoreConfirmation,
      profit: scoreProfit,
      liquidity: scoreLiquidity,
    },
    minBuyout,
    recentMedian,
    wallPrice: bestCut.wallPrice,
    wallUnits: bestCut.wallUnits,
    wallListings: bestCut.wallListings,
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

  const strictEval = evaluateTsmGates(baseRecord, 'strict');
  const balancedEval = evaluateTsmGates(baseRecord, 'balanced');

  let tier = 'REJECTED';
  let archetype = 'REJECTED';
  let archetypeLabel = 'Scartato (non snipe)';
  if (strictEval.passed) {
    tier = 'STRICT';
    archetype = 'SNIPE';
    archetypeLabel = 'TSM Snipe';
  } else if (balancedEval.passed) {
    tier = 'BALANCED';
    archetype = 'RESET';
    archetypeLabel = 'Reset / Quasi-Snipe';
  }

  const reasons = [];
  const warnings = [];
  const qtyText = bestCut.buyUnits === 1 ? '1 sola unità' : `solo ${bestCut.buyUnits} unità`;

  if (tier === 'STRICT') {
    reasons.push(
      `Passa tutti i 7 cancelli TSM Sniper: ${qtyText} (${bestCut.buyListings} ${bestCut.buyListings === 1 ? 'listino' : 'listini'}) al ${strictEval.tsmBuyPctOfAnchor}% della doppia ancora (${formatCopper(minBuyout)} vs muro ${formatCopper(bestCut.wallPrice)} e mediana ${formatCopper(recentMedian)}, scalino −${bestCut.stepJumpPct.toFixed(0)}%).`
    );
    reasons.push(
      `Azione consigliata: compra ${bestCut.buyUnits}× per ${formatCopper(bestCut.buyCost)} e rivendi a ${formatCopper(bestCut.safeExit)} → +${formatCopper(bestCut.netProfitBatch)} netti (+${bestCut.roiPct.toFixed(0)}% ROI dopo 5% AH).`
    );
  } else if (tier === 'BALANCED') {
    reasons.push(
      `Opportunità di livello intermedio: ${bestCut.buyUnits} unità (${bestCut.buyListings} listini) sotto il muro di ${formatCopper(bestCut.wallPrice)} (salto +${bestCut.stepJumpPct.toFixed(0)}%), guadagno netto stimato +${formatCopper(bestCut.netProfitBatch)} (+${bestCut.roiPct.toFixed(0)}% ROI).`
    );
  } else {
    reasons.push(
      `Non supera i filtri TSM Sniper (${strictEval.failures.length} ${strictEval.failures.length === 1 ? 'motivo' : 'motivi'}): visibile solo in modalità Audit.`
    );
  }

  if (wallVsMed > 1.4) {
    warnings.push(
      `Muro del book (${formatCopper(bestCut.wallPrice)}) molto sopra la mediana storica (${formatCopper(recentMedian)}): target già ancorato prudentemente alla mediana.`
    );
  }
  if (liquidityTier === 'low') {
    warnings.push(
      `Categoria "${categoryLabel}"${baseRecord.itemLevel ? ` (ilvl ${baseRecord.itemLevel})` : ''}: rotazione più lenta rispetto a materiali/consumabili, tieni conto dei tempi di rivendita.`
    );
  }
  if (bestCut.buyUnits > 25) {
    warnings.push(
      `Lotto grande (${bestCut.buyUnits} unità = ${formatCopper(bestCut.buyCost)}): valuta di prendere solo il primo listino (${auctions[0].quantity}× a ${formatCopper(minBuyout)}).`
    );
  }

  return {
    ...baseRecord,
    tier,
    archetype,
    archetypeLabel,
    tsmMaxBuyPrice: strictEval.tsmMaxBuyPrice,
    tsmBuyPctOfAnchor: strictEval.tsmBuyPctOfAnchor,
    strictFailures: strictEval.failures,
    balancedFailures: balancedEval.failures,
    reasons,
    warnings,
  };
}

export async function runScanCore({
  apiKey,
  config = {},
  etag = null,
  force = false,
  ignoredSet = new Set(),
  metaCache = {},
  maxMetaFetches = Infinity,
  onProgress = () => {},
}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const prevEtag = force ? null : etag;
  const startedAt = Date.now();

  onProgress({ phase: 'discovery', message: `Controllo snapshot ${cfg.region}/${cfg.realm}…` });

  const discovery = await undermineFetch(
    `/v1/realm/${cfg.region}/${cfg.realm}/items.json`,
    apiKey,
    prevEtag
  );

  if (discovery.notModified) {
    return { notModified: true, etag: discovery.etag, checkedAt: new Date().toISOString() };
  }

  const realmItems = discovery.result;
  const { totalInRealm, eligibleCount, candidates } = preselectCandidates(
    realmItems,
    cfg,
    ignoredSet
  );

  onProgress({
    phase: 'books',
    total: candidates.length,
    done: 0,
    message: `${eligibleCount} candidati su ${totalInRealm} item → verifica TSM su ${candidates.length} order book…`,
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
      const result = analyzeOrderBook(cand, nowRes.result, meta, cfg);
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `Verifica TSM: ${completed}/${candidates.length} order book…`,
      });
      return result;
    } catch {
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `Verifica TSM: ${completed}/${candidates.length} order book…`,
      });
      return null;
    }
  });

  const tierRank = { STRICT: 3, BALANCED: 2, REJECTED: 1 };
  const opportunities = analyzed
    .filter(Boolean)
    .sort((a, b) => {
      if (tierRank[b.tier] !== tierRank[a.tier]) return tierRank[b.tier] - tierRank[a.tier];
      if (b.score !== a.score) return b.score - a.score;
      return b.netProfitBatch - a.netProfitBatch;
    });

  const strictCount = opportunities.filter((o) => o.tier === 'STRICT').length;
  const balancedCount = opportunities.filter((o) => o.tier === 'BALANCED').length;
  const rejectedCount = opportunities.filter((o) => o.tier === 'REJECTED').length;

  return {
    notModified: false,
    metaDirty: Object.keys(metaCache).length !== initialMetaCount || metaBudget.remaining < maxMetaFetches,
    etag: discovery.etag,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    snapshotAt: realmItems.lastUpdated || null,
    region: cfg.region,
    realm: cfg.realm,
    stats: {
      totalInRealm,
      eligibleCount,
      inspectedBooks: candidates.length,
      foundCount: strictCount + balancedCount,
      snipeCount: strictCount,
      resetCount: balancedCount,
      rejectedCount,
    },
    opportunities,
  };
}
