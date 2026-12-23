import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMetaCache, saveMetaCache, resolveItemMeta, iconUrl } from './meta.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.undermine.exchange';
const AH_CUT = 0.95; // 5% Casa d'Aste

export const DEFAULT_CONFIG = {
  region: process.env.FLIP_REGION || 'euf',
  realm: process.env.FLIP_REALM || 'pve-alliance',
  pollIntervalMs: Number(process.env.FLIP_POLL_MS || 60_000), // check ETag ogni 60s
  inspectLimit: Number(process.env.FLIP_INSPECT_LIMIT || 50), // quanti order book reali ispezionare
  minStandardCopper: Number(process.env.FLIP_MIN_STD || 5_000), // ≥ 50s mediana
  minDiscountPct: Number(process.env.FLIP_MIN_MARGIN || 15), // ≥ 15% sotto mediana
  minProfitCopper: Number(process.env.FLIP_MIN_PROFIT || 1_000), // ≥ 10s profitto netto per unità
  minTotalQty: Number(process.env.FLIP_MIN_QTY || 3), // ≥ 3 unità nel book (evita item con 1 solo venditore)
  concurrency: 6,
};

export function getApiKey() {
  if (process.env.UNDERMINE_API_KEY) return process.env.UNDERMINE_API_KEY.trim();
  const localKey = resolve(ROOT, '.undermine-key');
  if (existsSync(localKey)) return readFileSync(localKey, 'utf8').trim();
  const siblingKey = resolve(ROOT, '../blog/.undermine-key');
  if (existsSync(siblingKey)) return readFileSync(siblingKey, 'utf8').trim();
  return null;
}

export function formatCopper(copper) {
  const neg = copper < 0;
  const abs = Math.abs(Math.round(copper));
  const g = Math.floor(abs / 10000);
  const s = Math.floor((abs % 10000) / 100);
  const c = abs % 100;
  const parts = [];
  if (g) parts.push(`${g}g`);
  if (s || g) parts.push(`${s}s`);
  parts.push(`${c}c`);
  return (neg ? '−' : '') + parts.join(' ');
}

async function undermineFetch(path, apiKey, etag = null) {
  const headers = {
    Authorization: `ApiKey ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'flip-dashboard/1.0 (Classic Forever EU)',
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
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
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

/**
 * Concurrency-limited async map
 */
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

/**
 * Fase 1: Pre-selezione intelligente da items.json (7.900+ item → ~40 candidati da ispezionare).
 * Combina 3 pool per non perdere né gli snipe su consumabili rapidi né i grossi margini assoluti:
 *  - Pool A: top per profitto assoluto × log(quantità) (grossi guadagni)
 *  - Pool B: top per sconto % su item con buona quantità (snipe su consumabili/materiali)
 *  - Pool C: top per sconto % puro con almeno 3 pezzi (anomalia estrema isolata)
 */
export function preselectCandidates(realmItems, cfg) {
  const raw = Object.values(realmItems.items || {});
  const eligible = [];

  for (const v of raw) {
    const price = v.price;
    const qty = v.quantity ?? 0;
    const med = v.recentMedian;
    if (!price || price <= 0) continue;
    if (qty < cfg.minTotalQty) continue;
    if (!med || med < cfg.minStandardCopper) continue;
    // Esclude rumore estremo (< 3% della mediana)
    if (price < 0.03 * med) continue;

    const discountPct = ((med - price) / med) * 100;
    if (discountPct < cfg.minDiscountPct) continue;

    const estUnitProfit = Math.round(med * AH_CUT - price);
    if (estUnitProfit < cfg.minProfitCopper) continue;

    eligible.push({
      itemId: Number(v.item),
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

  // Pool A: profitto × liquidità (grossi guadagni)
  const byProfitLiq = [...eligible].sort(
    (a, b) =>
      b.estUnitProfit * Math.log10(b.qty + 2) - a.estUnitProfit * Math.log10(a.qty + 2)
  );
  addTop(byProfitLiq, Math.ceil(cfg.inspectLimit * 0.36));

  // Pool B: mercato ad alto volume (qty >= 30: erbe, materiali, consumabili, incantamento)
  const byHighVolume = eligible
    .filter((c) => c.qty >= 30)
    .sort((a, b) => b.discountPct * Math.log10(b.qty) - a.discountPct * Math.log10(a.qty));
  addTop(byHighVolume, Math.ceil(cfg.inspectLimit * 0.28));

  // Pool C: buona liquidità (qty >= 10) ordinati per sconto %
  const byLiquidDiscount = eligible
    .filter((c) => c.qty >= 10)
    .sort((a, b) => b.discountPct - a.discountPct);
  addTop(byLiquidDiscount, Math.ceil(cfg.inspectLimit * 0.22));

  // Pool D: anomalie pure (sconto % massimo su qualsiasi item con qty >= 3)
  const byExtremeDiscount = [...eligible].sort((a, b) => b.discountPct - a.discountPct);
  addTop(byExtremeDiscount, cfg.inspectLimit);

  return {
    totalInRealm: raw.length,
    eligibleCount: eligible.length,
    candidates: Array.from(picked.values()).slice(0, cfg.inspectLimit),
  };
}

/**
 * Fase 2: Analisi dell'Order Book reale (now.json).
 * Cerca lo "scalino" (gap netto) tra un piccolo lotto di aste sottocosto
 * e il muro reale di mercato a prezzo X, incrociato con recentMedian.
 */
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

  // 1) Cerchiamo il miglior "breakout / step" k (1..min(6, len-1)):
  //    compriamo i livelli 0..k-1 e rivendiamo subito sotto al muro auctions[k].price
  //    (ma MAI sopra recentMedian * 0.99, per restare conservativi).
  let bestCut = null;
  const maxK = Math.min(6, auctions.length - 1);

  for (let k = 1; k <= maxK; k++) {
    const wallPrice = auctions[k].price;
    // Target conservativo: 1% sotto il minore tra muro del book e mediana storica
    const safeExit = Math.round(Math.min(wallPrice, recentMedian) * 0.99);
    const maxProfitableBuy = safeExit * AH_CUT;

    // Verifica che TUTTI i livelli 0..k-1 siano comprabili in profitto rispetto a safeExit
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

    if (netProfitUnit < cfg.minProfitCopper || netProfitBatch <= 0) continue;

    const bookGapPct = ((wallPrice - minBuyout) / wallPrice) * 100;
    const stepJumpPct = ((wallPrice - auctions[k - 1].price) / wallPrice) * 100;
    const medianDiscountPct = ((recentMedian - minBuyout) / recentMedian) * 100;
    const roiPct = (netProfitBatch / buyCost) * 100;
    const undercutShare = buyUnits / totalQty;

    // Quanto è "pulito" questo cut: premia scalino netto (stepJumpPct), muro solido e poca frazione da comprare
    const cutQuality =
      stepJumpPct * 1.4 +
      bookGapPct * 0.6 +
      (1 - undercutShare) * 35 +
      Math.min(wallUnits, 20) * 1.2 +
      Math.min(roiPct, 100) * 0.3 -
      (k - 1) * 6;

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

  // Fallback: nessuno scalino netto nel book, ma comunque sotto recentMedian
  let fallback = false;
  if (!bestCut) {
    const safeExit = Math.round(recentMedian * 0.98);
    const netProfitUnit = Math.round(safeExit * AH_CUT - minBuyout);
    if (netProfitUnit < cfg.minProfitCopper) return null;

    // Quante unità sono sotto il punto di pareggio
    const breakEven = safeExit * AH_CUT;
    const below = auctions.filter((a) => a.price < breakEven);
    const buyUnits = below.reduce((s, a) => s + a.quantity, 0);
    const buyCost = below.reduce((s, a) => s + a.price * a.quantity, 0);
    const k = below.length;
    const wallPrice = auctions[k]?.price ?? recentMedian;
    const wallUnits = auctions.slice(k).reduce((s, a) => s + a.quantity, 0);
    const netProfitBatch = Math.round(buyUnits * safeExit * AH_CUT) - buyCost;
    if (netProfitBatch <= 0) return null;

    fallback = true;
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

  // ——— Scoring trasparente 0–100 (4 pilastri) ———
  const category = meta?.category || 'other';
  const categoryLabel = meta?.categoryLabel || 'Altro';
  const liquidityTier = meta?.liquidityTier || 'medium';

  // 1. Isolamento / Scalino del book (0..35)
  const gapPts = Math.min(18, Math.max(0, bestCut.stepJumpPct * 0.45));
  const isolationPts = Math.min(12, Math.max(0, (1 - bestCut.undercutShare) * 14));
  const wallSolidPts = bestCut.wallUnits >= 5 ? 5 : bestCut.wallUnits >= 2 ? 3 : 1;
  const scoreAnomaly = Math.round(Math.min(35, gapPts + isolationPts + wallSolidPts));

  // 2. Conferma storica (0..20): il muro del book è vicino o sopra la mediana storica
  const wallVsMed = bestCut.wallPrice / recentMedian;
  let scoreConfirmation = 0;
  if (wallVsMed >= 0.9 && wallVsMed <= 1.6) {
    scoreConfirmation = 20; // muro allineato alla mediana storica
  } else if (wallVsMed >= 0.75) {
    scoreConfirmation = 14;
  } else if (wallVsMed > 1.6) {
    // Muro molto più alto della mediana: comunque usiamo recentMedian come safeExit
    scoreConfirmation = 16;
  } else {
    scoreConfirmation = 6;
  }

  // 3. Profitto netto & ROI (0..25)
  const roiPts = Math.min(13, Math.max(0, (bestCut.roiPct / 60) * 13));
  // Profitto batch in gold (logaritmico: 1g → 3pt, 10g → 7pt, 50g+ → 12pt)
  const profitGold = bestCut.netProfitBatch / 10000;
  const profitPts = Math.min(12, Math.max(0, Math.log10(profitGold + 1) * 7));
  const scoreProfit = Math.round(Math.min(25, roiPts + profitPts));

  // 4. Liquidità & rotazione (0..20)
  const qtyPts = Math.min(8, Math.log10(totalQty + 1) * 5);
  const listingPts = Math.min(4, Math.log10(totalListings + 1) * 4);
  const tierPts = liquidityTier === 'high' ? 8 : liquidityTier === 'medium' ? 4 : 1;
  const scoreLiquidity = Math.round(Math.min(20, qtyPts + listingPts + tierPts));

  let totalScore = scoreAnomaly + scoreConfirmation + scoreProfit + scoreLiquidity;
  if (fallback) totalScore = Math.min(totalScore, 58);

  // ——— Classificazione Archetipo ———
  let archetype = 'UNDER_MEDIAN';
  let archetypeLabel = 'Sotto mediana';
  if (
    !fallback &&
    bestCut.stepJumpPct >= 18 &&
    bestCut.bookGapPct >= 20 &&
    bestCut.undercutShare <= 0.35 &&
    bestCut.buyListings <= 3 &&
    bestCut.wallUnits >= 2
  ) {
    archetype = 'SNIPE';
    archetypeLabel = 'Snipe puro';
  } else if (
    !fallback &&
    bestCut.stepJumpPct >= 10 &&
    bestCut.undercutShare <= 0.5 &&
    bestCut.buyListings <= 5 &&
    bestCut.wallUnits >= 2
  ) {
    archetype = 'RESET';
    archetypeLabel = 'Reset leggero';
  }

  // ——— Evidenza / Motivazione concreta in italiano ———
  const reasons = [];
  const warnings = [];

  if (archetype === 'SNIPE') {
    const qtyText = bestCut.buyUnits === 1 ? '1 sola unità' : `solo ${bestCut.buyUnits} unità`;
    reasons.push(
      `Anomalia isolata: ${qtyText} (${bestCut.buyListings} ${bestCut.buyListings === 1 ? 'listino' : 'listini'}) a ${formatCopper(minBuyout)} contro ${bestCut.wallUnits} unità sul mercato da ${formatCopper(bestCut.wallPrice)} in su (scalino netto −${bestCut.stepJumpPct.toFixed(0)}%).`
    );
  } else if (archetype === 'RESET') {
    reasons.push(
      `Piccolo lotto sottocosto: ${bestCut.buyUnits} unità su ${totalQty} (${Math.round(bestCut.undercutShare * 100)}% del book) sotto il muro di ${formatCopper(bestCut.wallPrice)} (salto +${bestCut.stepJumpPct.toFixed(0)}%).`
    );
  } else {
    reasons.push(
      `Prezzo attuale ${formatCopper(minBuyout)} inferiore del ${bestCut.medianDiscountPct.toFixed(0)}% alla mediana recente (${formatCopper(recentMedian)}), senza un singolo scalino isolato.`
    );
  }

  reasons.push(
    `Target conservativo di rivendita: ${formatCopper(bestCut.safeExit)} (minore tra muro del book e mediana storica, −1% undercut) → guadagno netto ${formatCopper(bestCut.netProfitBatch)} (+${bestCut.roiPct.toFixed(0)}% ROI) dopo il 5% AH.`
  );

  if (wallVsMed > 1.35) {
    warnings.push(
      `Il muro del book (${formatCopper(bestCut.wallPrice)}) è più alto della mediana storica (${formatCopper(recentMedian)}): il profitto è già calcolato in modo prudente sulla mediana.`
    );
  }
  if (bestCut.undercutShare > 0.45) {
    warnings.push(
      `Alta quota sottocosto (${Math.round(bestCut.undercutShare * 100)}% del book): potrebbe essere un calo di mercato, non un singolo errore di prezzo.`
    );
  }
  if (liquidityTier === 'low') {
    warnings.push(
      `Categoria "${categoryLabel}": rotazione più lenta rispetto a consumabili/materiali, metti in conto tempi di rivendita più lunghi.`
    );
  }
  if (!meta?.name) {
    warnings.push(
      `Item recente di WoW Forever non ancora indicizzato su Wowhead Classic: clicca "Undermine ↗" per verificare il nome esatto prima di comprare.`
    );
  }
  if (bestCut.buyUnits > 25) {
    warnings.push(
      `Per ripulire tutto il lotto servono ${bestCut.buyUnits} unità (${formatCopper(bestCut.buyCost)}): valuta di comprare solo il primo livello (${auctions[0].quantity}× a ${formatCopper(minBuyout)}).`
    );
  }

  return {
    itemId: candidate.itemId,
    name: meta?.name || `Item #${candidate.itemId}`,
    unknownMeta: !meta?.name,
    quality: meta?.quality ?? 0,
    icon: iconUrl(meta?.icon),
    category,
    categoryLabel,
    liquidityTier,
    archetype,
    archetypeLabel,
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
    buyCutoffIndex: bestCut.k, // i livelli 0..k-1 sono nel batch BUY
    auctions: auctions.slice(0, 18), // fino a 18 livelli per la visualizzazione Price Ladder
    reasons,
    warnings,
    lastSeen: nowData.lastSeen || null,
    wowheadUrl: `https://www.wowhead.com/forever/item=${candidate.itemId}`,
    undermineUrl: `https://undermine.exchange/#${cfg.region}-${cfg.realm}/${candidate.itemId}`,
  };
}

/**
 * Esegue una scansione completa (o ritorna notModified se l'ETag di Undermine non è cambiato).
 */
export async function runLiveScan(options = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(options.config || {}) };
  const force = Boolean(options.force);
  const prevEtag = force ? null : options.etag || null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error(
      'API key Undermine mancante: imposta UNDERMINE_API_KEY o metti .undermine-key in flip-dashboard/ (o ../blog/).'
    );
  }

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
  const { totalInRealm, eligibleCount, candidates } = preselectCandidates(realmItems, cfg);

  onProgress({
    phase: 'books',
    total: candidates.length,
    done: 0,
    message: `${eligibleCount} candidati su ${totalInRealm} item → ispezione ${candidates.length} order book reali…`,
  });

  const metaCache = loadMetaCache();
  let completed = 0;

  const analyzed = await mapPool(candidates, cfg.concurrency, async (cand) => {
    try {
      const [nowRes, meta] = await Promise.all([
        undermineFetch(`/v1/realm/${cfg.region}/${cfg.realm}/items/${cand.itemId}/now.json`, apiKey),
        resolveItemMeta(cand.itemId, metaCache),
      ]);
      const result = analyzeOrderBook(cand, nowRes.result, meta, cfg);
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `Analizzati ${completed}/${candidates.length} order book…`,
      });
      return result;
    } catch {
      completed++;
      onProgress({
        phase: 'books',
        total: candidates.length,
        done: completed,
        message: `Analizzati ${completed}/${candidates.length} order book…`,
      });
      return null;
    }
  });

  saveMetaCache(metaCache);

  // Ordina: prima SNIPE puri, poi per score decrescente, poi per profitto netto
  const rankOrder = { SNIPE: 3, RESET: 2, UNDER_MEDIAN: 1 };
  const opportunities = analyzed
    .filter(Boolean)
    .sort((a, b) => {
      if (rankOrder[b.archetype] !== rankOrder[a.archetype]) {
        return rankOrder[b.archetype] - rankOrder[a.archetype];
      }
      if (b.score !== a.score) return b.score - a.score;
      return b.netProfitBatch - a.netProfitBatch;
    });

  return {
    notModified: false,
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
      foundCount: opportunities.length,
      snipeCount: opportunities.filter((o) => o.archetype === 'SNIPE').length,
      resetCount: opportunities.filter((o) => o.archetype === 'RESET').length,
    },
    opportunities,
  };
}
