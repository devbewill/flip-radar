import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENGINE_VERSION,
  LIQUIDITY,
  TSM_GATES,
  VENDOR_SNIPE,
  analyzeOrderBook,
  applyLiquidity,
  buildAddonTargets,
  computeLiquidity,
  encodeAddonString,
  finalizeOpportunity,
  formatAddonLua,
  normalizeDailyRows,
  parseTooltipDetails,
  parseVendorSell,
  preselectCandidates,
  runScanCore,
  summarizeDailyHistory,
  tsmMaxBuyPct,
  tsmMinRoiPct,
  tsmMinStepPct,
  updateObsStore,
} from '../lib/core.mjs';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 23, 0, 0, 0); // 2026-12-23T00:00:00Z

function dayString(offsetDays) {
  return new Date(NOW - offsetDays * DAY).toISOString().slice(0, 10);
}

function makeDailyRows(count, fn) {
  const rows = [];
  for (let i = count - 1; i >= 0; i--) {
    rows.push({ day: dayString(i), ...fn(count - 1 - i, count) });
  }
  return rows;
}

function baseMeta(overrides = {}) {
  return {
    name: 'Runecloth Bandage',
    icon: 'inv_misc_bandage_01',
    quality: 1,
    category: 'trade',
    categoryLabel: 'Trade Goods',
    liquidityTier: 'high',
    itemLevel: null,
    reqLevel: 40,
    isBoP: false,
    isBoE: false,
    ...overrides,
  };
}

function makeOrderBook(id, { buyPrice = 60_000, buyQty = 5, wallPrice = 90_000 } = {}) {
  return {
    candidate: { itemId: id, price: buyPrice, qty: buyQty, recentMedian: 100_000 },
    now: {
      lastSeen: '2026-12-23T11:55:00Z',
      auctions: [
        { price: buyPrice, quantity: buyQty },
        { price: wallPrice, quantity: 6 },
        { price: wallPrice + 2_000, quantity: 5 },
        { price: wallPrice + 5_000, quantity: 10 },
      ],
    },
  };
}

test('summarizeDailyHistory: 14-day declining quantity with stable price counts as absorption', () => {
  const rows = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const s = summarizeDailyHistory(rows, NOW);
  assert.equal(s.daysSeen, 14);
  assert.equal(s.absorbedUnits, 13);
  assert.equal(Math.round(s.freshnessDays), 0);
  assert.ok(Math.abs(s.priceTrendPct) < 1);
  assert.ok(s.absorbedPerDay > 0.9 && s.absorbedPerDay < 1);
});

test('summarizeDailyHistory: ignores rows older than the 14-day window', () => {
  const rows = [
    { day: dayString(30), price: 100_000, quantity: 50 },
    ...makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i })),
  ];
  const s = summarizeDailyHistory(rows, NOW);
  assert.equal(s.daysSeen, 14);
  assert.equal(s.absorbedUnits, 13); // old 30-day row is excluded
});

test('normalizeDailyRows: accepts full response, result object or raw array', () => {
  const raw = [
    { day: '2026-12-22', price: 1000, quantity: 2 },
    { day: '2026-12-21', price: 1000, quantity: 1 },
    { bad: true },
  ];
  const a = normalizeDailyRows({ result: { daily: raw } });
  const b = normalizeDailyRows({ daily: raw });
  const c = normalizeDailyRows(raw);
  assert.equal(a.length, 2);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.equal(a[0].day, '2026-12-21');
});

test('computeLiquidity: healthy turnover -> history / high', () => {
  const rows = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const liq = computeLiquidity({ category: 'trade', daily: rows, nowMs: NOW });
  assert.equal(liq.source, 'history');
  assert.equal(liq.tier, 'high');
  assert.ok(liq.score >= LIQUIDITY.highScore);
  assert.equal(liq.deadStock, false);
  assert.equal(liq.fallingKnife, false);
});

test('computeLiquidity: dead stock is flagged and scored below the floor', () => {
  const rows = makeDailyRows(14, () => ({ price: 100_000, quantity: 10 }));
  const liq = computeLiquidity({ category: 'trade', daily: rows, nowMs: NOW });
  assert.equal(liq.source, 'history');
  assert.equal(liq.deadStock, true);
  assert.ok(liq.score <= 15);
  assert.ok(liq.score < LIQUIDITY.minScore);
});

test('computeLiquidity: falling knife is flagged (price down >= 25%)', () => {
  const rows = makeDailyRows(14, (i) => ({ price: 100_000 - i * 7_000, quantity: 10 + i }));
  const liq = computeLiquidity({ category: 'other', daily: rows, nowMs: NOW });
  assert.equal(liq.source, 'history');
  assert.equal(liq.fallingKnife, true);
  assert.ok(liq.priceTrendPct <= -25);
  assert.ok(liq.score <= 25);
});

test('computeLiquidity: category hint is never tier high without data', () => {
  const liq = computeLiquidity({ category: 'consumable', hintTier: 'high', nowMs: NOW });
  assert.equal(liq.source, 'category');
  assert.equal(liq.tier, 'medium');
  const gear = computeLiquidity({ category: 'equipment', hintTier: 'low', nowMs: NOW });
  assert.equal(gear.tier, 'low');
});

test('observations accumulate quantity drops only when price holds', () => {
  const store = {};
  updateObsStore(store, { itemId: 1, minBuyout: 10_000, totalQty: 10, recentMedian: 20_000 }, NOW);
  updateObsStore(store, { itemId: 1, minBuyout: 10_000, totalQty: 6, recentMedian: 20_000 }, NOW + 3600_000);
  assert.equal(store['1'].a, 4);
  // price crash: the drop is not counted as absorption
  updateObsStore(store, { itemId: 1, minBuyout: 5_000, totalQty: 1, recentMedian: 20_000 }, NOW + 2 * 3600_000);
  assert.equal(store['1'].a, 4);
  // next day counts a second observed day
  updateObsStore(store, { itemId: 1, minBuyout: 5_000, totalQty: 1, recentMedian: 20_000 }, NOW + DAY);
  assert.equal(store['1'].days, 2);
  const liq = computeLiquidity({ category: 'trade', obs: store['1'], nowMs: NOW + DAY });
  assert.equal(liq.source, 'observed');
  assert.equal(liq.absorbedUnits, 4);
});

test('history-backed liquidity lets a fast item pass strict where category fallback rejects it', () => {
  const { candidate, now } = makeOrderBook(101, { buyPrice: 60_000 });
  const meta = baseMeta();

  // No history yet: category hint -> medium tier -> slow thresholds -> never STRICT
  const fallback = analyzeOrderBook(candidate, now, meta, { region: 'euf', realm: 'pve-alliance' });
  assert.equal(fallback.liquiditySource, 'category');
  assert.equal(fallback.liquidityTier, 'medium');
  assert.equal(fallback.tier, 'BALANCED');
  assert.ok(fallback.strictFailures.some((f) => f.includes('Buyout at')));

  // Same book + healthy 14-day history -> high tier -> fast thresholds -> STRICT
  const rows = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const liq = computeLiquidity({ category: 'trade', daily: rows, nowMs: NOW });
  const verified = applyLiquidity(fallback, liq);
  assert.equal(verified.liquiditySource, 'history');
  assert.equal(verified.liquidityTier, 'high');
  assert.equal(verified.tier, 'STRICT');
  assert.equal(verified.strictFailures.length, 0);
  assert.ok(verified.reasons[0].includes('Liquidity'));
});

test('dead stock and falling knife are rejected even with a clean order book', () => {
  const { candidate, now } = makeOrderBook(102);
  const meta = baseMeta();
  const base = analyzeOrderBook(candidate, now, meta, { region: 'euf', realm: 'pve-alliance' });

  const deadRows = makeDailyRows(14, () => ({ price: 100_000, quantity: 10 }));
  const deadLiq = computeLiquidity({ category: 'trade', daily: deadRows, nowMs: NOW });
  const dead = applyLiquidity(base, deadLiq);
  assert.equal(dead.tier, 'REJECTED');
  assert.ok(dead.strictFailures.some((f) => f.includes('Dead stock')));

  const knifeRows = makeDailyRows(14, (i) => ({ price: 100_000 - i * 7_000, quantity: 10 }));
  const knifeLiq = computeLiquidity({ category: 'trade', daily: knifeRows, nowMs: NOW });
  const knife = applyLiquidity(base, knifeLiq);
  assert.equal(knife.tier, 'REJECTED');
  assert.ok(knife.strictFailures.some((f) => f.includes('Falling knife')));
});

test('solid wall: single wall listing fails every lane', () => {
  const candidate = { itemId: 103, price: 60_000, qty: 5, recentMedian: 100_000 };
  const now = {
    auctions: [
      { price: 60_000, quantity: 5 },
      { price: 90_000, quantity: 10 }, // one single wall listing
    ],
  };
  const rows = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const liq = computeLiquidity({ category: 'trade', daily: rows, nowMs: NOW });
  const opp = analyzeOrderBook(candidate, now, baseMeta(), { region: 'euf', realm: 'pve-alliance' }, { daily: rows, nowMs: NOW });
  assert.equal(opp.liquidityTier, 'high');
  assert.equal(opp.tier, 'REJECTED');
  assert.ok(opp.strictFailures.some((f) => /need ≥ 2 sellers/.test(f)));
  assert.equal(liq.tier, 'high');
});

test('preselectCandidates still finds the discounted candidates', () => {
  const realmItems = {
    items: {
      1: { item: 1, price: 60_000, quantity: 5, recentMedian: 100_000 },
      2: { item: 2, price: 95_000, quantity: 5, recentMedian: 100_000 },
    },
  };
  const { candidates, eligibleCount } = preselectCandidates(
    realmItems,
    { ...{ inspectLimit: 32, preMinTotalQty: 3, preMinStandardCopper: 2_500, preMinDiscountPct: 22, preMinProfitCopper: 500 } },
    new Set()
  );
  assert.equal(eligibleCount, 1);
  assert.equal(candidates[0].itemId, 1);
});

test('runScanCore: fetches daily history for plausible books, blocks dead stock, tracks observations', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  const itemIds = [201, 202]; // 201 healthy, 202 dead stock
  const dailyHealthy = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const dailyDead = makeDailyRows(14, () => ({ price: 100_000, quantity: 12 }));

  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const headers = { 'content-type': 'application/json', etag: `"etag-${calls.length}"` };
    if (url.includes('/v1/realm/euf/pve-alliance/items.json')) {
      return new Response(
        JSON.stringify({
          result: {
            lastUpdated: '2026-12-23T11:00:00Z',
            items: {
              201: { item: 201, price: 60_000, quantity: 5, recentMedian: 100_000 },
              202: { item: 202, price: 40_000, quantity: 5, recentMedian: 100_000 },
            },
          },
        }),
        { status: 200, headers }
      );
    }
    const nowMatch = url.match(/\/items\/(\d+)\/now\.json$/);
    if (nowMatch) {
      return new Response(
        JSON.stringify({
          result: {
            lastSeen: '2026-12-23T11:55:00Z',
            auctions: [
              { price: Number(nowMatch[1]) === 201 ? 60_000 : 40_000, quantity: 5 },
              { price: 90_000, quantity: 6 },
              { price: 92_000, quantity: 5 },
              { price: 95_000, quantity: 10 },
            ],
          },
        }),
        { status: 200, headers }
      );
    }
    const dailyMatch = url.match(/\/items\/(\d+)\/daily\.json$/);
    if (dailyMatch) {
      return new Response(
        JSON.stringify({
          result: { lastUpdated: '2026-12-23T00:00:00Z', daily: Number(dailyMatch[1]) === 201 ? dailyHealthy : dailyDead },
        }),
        { status: 200, headers }
      );
    }
    if (url.startsWith('https://nether.wowhead.com/')) {
      const id = Number(url.split('/').pop());
      return new Response(
        JSON.stringify({
          name: id === 201 ? 'Runecloth Bandage' : 'Strange Dust',
          icon: 'inv_misc_test',
          quality: 1,
          tooltip: '<div>Requires Level <!--rlvl-->20</div>',
        }),
        { status: 200, headers }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const metaCache = {};
    const dailyCache = {};
    const obsStore = {};
    const result = await runScanCore({
      apiKey: 'test-key',
      config: { inspectLimit: 32, concurrency: 2 },
      metaCache,
      dailyCache,
      obsStore,
      maxMetaFetches: 10,
      maxHistoryFetches: 4,
      nowMs: NOW,
    });

    assert.equal(result.notModified, false);
    assert.equal(result.opportunities.length, 2);
    assert.equal(result.stats.historyFetched, 2);
    assert.equal(result.stats.liquidityVerifiedCount, 2);
    assert.equal(result.dailyCacheDirty, true);
    assert.equal(result.obsDirty, true);

    const healthy = result.opportunities.find((o) => o.itemId === 201);
    const dead = result.opportunities.find((o) => o.itemId === 202);
    assert.equal(healthy.liquiditySource, 'history');
    assert.equal(healthy.liquidityTier, 'high');
    assert.equal(healthy.tier, 'STRICT');
    assert.ok(healthy.strictFailures.length === 0);

    assert.equal(dead.liquiditySource, 'history');
    assert.equal(dead.liquidityDeadStock, true);
    assert.equal(dead.tier, 'REJECTED');
    assert.ok(dead.strictFailures.some((f) => f.includes('Dead stock')));

    assert.ok(dailyCache['201']?.rows?.length === 14);
    assert.ok(dailyCache['202']?.rows?.length === 14);
    assert.ok(obsStore['201'] && obsStore['202']);
    assert.equal(obsStore['201'].q, 26);

    // subrequest arithmetic: 1 discovery + 2 now + 2 daily + 2 Wowhead = 7
    const historyCalls = calls.filter((u) => u.includes('/daily.json'));
    assert.equal(historyCalls.length, 2);
    assert.equal(calls.length, 7);

    // second scan: daily cache is fresh -> no new daily fetch, observations continue
    const callsBefore = calls.length;
    const result2 = await runScanCore({
      apiKey: 'test-key',
      config: { inspectLimit: 32, concurrency: 2 },
      metaCache,
      dailyCache,
      obsStore,
      maxMetaFetches: 10,
      maxHistoryFetches: 4,
      nowMs: NOW + 10 * 60_000,
    });
    assert.equal(calls.length - callsBefore, 2); // 1 discovery + 1 now (cached dead-stock #202 skipped!)
    assert.equal(result2.stats.skippedKnownTrash, 1);
    assert.equal(result2.stats.historyFetched, 0);
    assert.ok(obsStore['201'].n >= 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('runScanCore: 304 Not Modified returns early with no writes flags', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(null, { status: 304, headers: { etag: '"same"' } });
  try {
    const result = await runScanCore({
      apiKey: 'test-key',
      etag: '"same"',
      maxHistoryFetches: 0,
      metaCache: {},
      dailyCache: {},
      obsStore: {},
    });
    assert.equal(result.notModified, true);
    assert.equal(result.dailyCacheDirty, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ——— v3.0 Engine Tests ———

test('parseVendorSell & parseTooltipDetails extract Wowhead Sell Price accurately', () => {
  const html =
    '<table><tr><td>Item Level <!--ilvl-->55</td></tr></table><div class="whtt-sellprice">Sell Price: <span class="moneygold">2</span> <span class="moneysilver">45</span> <span class="moneycopper">12</span></div>';
  assert.equal(parseVendorSell(html), 24_512);
  const details = parseTooltipDetails('Wicked Mithril Blade', html, 2);
  assert.equal(details.vendorSell, 24_512);
  assert.equal(details.itemLevel, 55);

  assert.equal(parseVendorSell('Sell Price: 1g 50s 5c'), 15_005);
  assert.equal(parseVendorSell('<div>No vendor value</div>'), null);
});

test('Lane 0 (VENDOR): multi-tier below-vendor snipe passes STRICT even on gray/low-ilvl item', () => {
  const candidate = { itemId: 301, price: 10_000, qty: 3, recentMedian: 30_000 };
  const now = {
    auctions: [
      { price: 10_000, quantity: 1 }, // 2g below vendor
      { price: 20_000, quantity: 1 }, // 1g below vendor
      { price: 35_000, quantity: 1 }, // above vendor
    ],
  };
  const meta = baseMeta({
    name: 'Vendor Trash Axe',
    quality: 0,
    category: 'equipment',
    itemLevel: 20,
    vendorSell: 30_000, // 3g NPC sell
  });
  const opp = analyzeOrderBook(candidate, now, meta, { region: 'euf', realm: 'pve-alliance' });
  assert.equal(opp.tier, 'STRICT');
  assert.equal(opp.archetype, 'VENDOR');
  assert.equal(opp.isVendorSnipe, true);
  assert.equal(opp.buyUnits, 2);
  assert.equal(opp.buyCost, 30_000);
  assert.equal(opp.netProfitBatch, 30_000); // 6g - 3g = 3g guaranteed (0% AH cut)
  assert.equal(opp.sellProbability, 1);
  assert.equal(opp.expectedValue, 30_000);
  assert.equal(opp.strictFailures.length, 0);
});

test('preselectCandidates: preserves fat-finger mistakes (< 3% of median) and cached vendor snipes', () => {
  const realmItems = {
    items: {
      10: { item: 10, price: 10_000, quantity: 4, recentMedian: 1_000_000 }, // 1g vs 100g median (1%!)
      11: { item: 11, price: 5_000, quantity: 1, recentMedian: 8_000 }, // cached vendorSell = 20_000
    },
  };
  const metaCache = {
    '11': { name: 'Cheap Vendor Item', vendorSell: 20_000, isBoP: false },
  };
  const { candidates } = preselectCandidates(
    realmItems,
    {
      inspectLimit: 32,
      preMinTotalQty: 3,
      preMinStandardCopper: 2_500,
      preMinDiscountPct: 22,
      preMinProfitCopper: 500,
    },
    new Set(),
    metaCache
  );
  const ids = candidates.map((c) => c.itemId);
  assert.ok(ids.includes(10), 'fat-finger 1g vs 100g must not be dropped');
  assert.ok(ids.includes(11), 'cached below-vendor snipe must be preselected even at qty=1');
});

test('TSM Price-Tiered Curve: strict on cheap items, accepts high-value liquid flips at 78%', () => {
  assert.ok(tsmMaxBuyPct(15_000, 'high', 'strict') <= 0.60);
  assert.ok(tsmMaxBuyPct(2_000_000, 'high', 'strict') >= 0.82);
  assert.ok(tsmMinRoiPct(2_000_000, 'high', 'strict') <= 16);
  assert.ok(tsmMinStepPct(2_000_000, 'high', 'strict') <= 15);

  // 200g liquid flask listed at 156g (78% of anchor, +31g net, +20% ROI, 22% gap)
  const candidate = { itemId: 401, price: 1_560_000, qty: 10, recentMedian: 2_000_000 };
  const now = {
    auctions: [
      { price: 1_560_000, quantity: 1 },
      { price: 2_000_000, quantity: 4 },
      { price: 2_050_000, quantity: 5 },
    ],
  };
  const rows = makeDailyRows(14, (i) => ({ price: 2_000_000, quantity: 25 - i }));
  const opp = analyzeOrderBook(
    candidate,
    now,
    baseMeta({ name: 'Flask of the Titans', category: 'consumable' }),
    { region: 'euf', realm: 'pve-alliance' },
    { daily: rows, nowMs: NOW }
  );
  assert.equal(opp.liquidityTier, 'high');
  assert.equal(opp.tier, 'STRICT');
  assert.ok(opp.netProfitBatch > 300_000);
});

test('Wall Cluster Coherence: distant troll listing above wallPrice does not confirm the wall', () => {
  const candidate = { itemId: 501, price: 50_000, qty: 6, recentMedian: 100_000 };
  const now = {
    auctions: [
      { price: 50_000, quantity: 1 },
      { price: 100_000, quantity: 2 }, // wall X = 10g
      { price: 250_000, quantity: 3 }, // +150% above wall X (> +30% cluster cap!)
    ],
  };
  const rows = makeDailyRows(14, (i) => ({ price: 100_000, quantity: 20 - i }));
  const opp = analyzeOrderBook(
    candidate,
    now,
    baseMeta(),
    { region: 'euf', realm: 'pve-alliance' },
    { daily: rows, nowMs: NOW }
  );
  assert.equal(opp.wallListings, 2);
  assert.equal(opp.wallClusterListings, 1);
  assert.equal(opp.tier, 'REJECTED');
  assert.ok(opp.strictFailures.some((f) => /coherent wall listing/.test(f)));
});

test('Triple Conservative Anchor: lower 14d weighted daily median tightens safeExit and profit', () => {
  // Recent median & wall spiked to 100g, but 14-day history sat at 60g
  const rows = makeDailyRows(14, (i) => ({
    price: i < 12 ? 600_000 : 1_000_000,
    quantity: 20 - i,
  }));
  const summary = summarizeDailyHistory(rows, NOW);
  assert.equal(summary.weightedDailyMedian, 600_000);

  const candidate = { itemId: 601, price: 550_000, qty: 10, recentMedian: 1_000_000 };
  const now = {
    auctions: [
      { price: 550_000, quantity: 1 },
      { price: 1_000_000, quantity: 5 },
      { price: 1_050_000, quantity: 4 },
    ],
  };
  const opp = analyzeOrderBook(
    candidate,
    now,
    baseMeta(),
    { region: 'euf', realm: 'pve-alliance' },
    { daily: rows, nowMs: NOW }
  );
  assert.equal(opp.weightedDailyMedian, 600_000);
  assert.equal(opp.anchorPrice, 600_000);
  assert.equal(opp.safeExit, Math.round(600_000 * 0.99));
  assert.equal(opp.tier, 'REJECTED'); // buying at 55g vs 60g real anchor is a trap!
});

test('Deposit-Risk Gate: high-deposit BoE whose 24h deposit exceeds profit is rejected', () => {
  // BoE weapon priced ABOVE vendorSell (not a vendor snipe), with high 24h AH deposit
  const candidate = { itemId: 701, price: 62_000, qty: 4, recentMedian: 85_000 };
  const now = {
    auctions: [
      { price: 62_000, quantity: 1 },
      { price: 82_000, quantity: 1 },
      { price: 85_000, quantity: 2 },
    ],
  };
  const meta = baseMeta({
    name: 'Heavy Deposit Greatsword',
    quality: 3,
    category: 'equipment',
    itemLevel: 52,
    isBoE: true,
    vendorSell: 50_000, // 5g vendor -> 24h deposit = 1g 50s (15_000c)
  });
  const opp = analyzeOrderBook(candidate, now, meta, { region: 'euf', realm: 'pve-alliance' });
  assert.equal(opp.isVendorSnipe, false);
  assert.equal(opp.deposit24h, Math.floor(50_000 * VENDOR_SNIPE.depositRate24h));
  assert.ok(opp.expectedDepositCost > 0);
  assert.ok(opp.adjNetProfitBatch < opp.netProfitBatch);

  // Extreme deposit case: 24h deposit (1g 80s) exceeds netProfitBatch (~1g 50s)
  const metaExtreme = { ...meta, vendorSell: 60_000 }; // deposit = 18_000c > ~15_000c net profit
  const oppBlocked = analyzeOrderBook(candidate, now, metaExtreme, { region: 'euf', realm: 'pve-alliance' });
  assert.equal(oppBlocked.isVendorSnipe, false);
  assert.equal(oppBlocked.tier, 'REJECTED');
  assert.ok(oppBlocked.strictFailures.some((f) => /Deposit risk too high/.test(f)));
});

test('Price-Bounce ups: floor price rises track turnover and prevent false dead-stock flags', () => {
  const store = {};
  updateObsStore(store, { itemId: 801, minBuyout: 10_000, totalQty: 10 }, NOW);
  updateObsStore(store, { itemId: 801, minBuyout: 11_000, totalQty: 12 }, NOW + 1800_000); // floor rose despite restock!
  updateObsStore(store, { itemId: 801, minBuyout: 12_000, totalQty: 15 }, NOW + 3600_000);
  assert.equal(store['801'].u, 2);

  // Even if daily.json shows flat max quantity, 2+ live price-bounce ups prove it moves
  const flatRows = makeDailyRows(14, () => ({ price: 10_000, quantity: 10 }));
  const liq = computeLiquidity({ category: 'trade', daily: flatRows, obs: store['801'], nowMs: NOW + 3600_000 });
  assert.equal(liq.deadStock, false);
  assert.equal(liq.priceUps, 2);
});

test('preselectCandidates: skips cached trash, low-ilvl BoEs, dead stock, and spike traps to save inspection slots', () => {
  const realmItems = {
    items: {
      1: { item: 1, price: 5_000, quantity: 10, recentMedian: 100_000 }, // white non-material (Rag Doll)
      2: { item: 2, price: 5_000, quantity: 10, recentMedian: 100_000 }, // low-ilvl green BoE
      3: { item: 3, price: 5_000, quantity: 10, recentMedian: 100_000 }, // gray trash
      4: { item: 4, price: 50_000, quantity: 10, recentMedian: 500_000 }, // spiked median (14d weighted = 50k)
      5: { item: 5, price: 60_000, quantity: 20, recentMedian: 100_000 }, // real liquid herb!
    },
  };
  const metaCache = {
    '1': { name: 'Rag Doll', quality: 1, category: 'other', isBoP: false, metaVersion: 4 },
    '2': { name: 'Green Trash Belt', quality: 2, category: 'equipment', itemLevel: 25, isBoP: false, metaVersion: 4 },
    '3': { name: 'Broken Fang', quality: 0, category: 'other', isBoP: false, metaVersion: 4 },
    '4': { name: 'Hammer', quality: 2, category: 'equipment', itemLevel: 50, isBoP: false, metaVersion: 4 },
    '5': { name: 'Black Lotus', quality: 1, category: 'trade', isBoP: false, metaVersion: 4 },
  };
  const dailyCache = {
    '4': { at: NOW, rows: makeDailyRows(14, (i) => ({ price: 50_000, quantity: 20 - i })) },
  };
  const res = preselectCandidates(
    realmItems,
    {
      inspectLimit: 32,
      preMinTotalQty: 3,
      preMinStandardCopper: 2_500,
      preMinDiscountPct: 22,
      preMinProfitCopper: 500,
    },
    new Set(),
    metaCache,
    dailyCache,
    NOW
  );
  assert.equal(res.skippedKnownTrash, 4);
  assert.deepEqual(res.candidates.map((c) => c.itemId), [5]);
  assert.ok(typeof ENGINE_VERSION === 'string' && ENGINE_VERSION.length > 0);
});

test('buildAddonTargets, encodeAddonString, and formatAddonLua produce valid targets & FR1/Lua payloads', () => {
  const realmItems = {
    items: {
      10: { item: 10, price: 80_000, quantity: 30, recentMedian: 100_000 }, // healthy liquid herb
      11: { item: 11, price: 20_000, quantity: 5, recentMedian: 100_000 }, // gray trash -> excluded
      12: { item: 12, price: 500_000, quantity: 8, recentMedian: 600_000 }, // expensive consumable
    },
  };
  const metaCache = {
    '10': { name: 'Black Lotus', quality: 1, category: 'trade', isBoP: false, vendorSell: 2500, metaVersion: 4 },
    '11': { name: 'Trash Bone', quality: 0, category: 'other', isBoP: false, metaVersion: 4 },
    '12': { name: 'Flask of "Titans"', quality: 1, category: 'consumable', isBoP: false, vendorSell: 5000, metaVersion: 4 },
  };
  const targets = buildAddonTargets(realmItems, { metaCache, maxTargets: 150, nowMs: NOW });
  assert.equal(targets.length, 2);
  assert.ok(!targets.some((t) => t.id === 11));
  assert.ok(targets.every((t) => t.maxBuy > 0 && t.maxBuy < t.anchor));

  const compact = encodeAddonString({ targets, region: 'euf', realm: 'pve-alliance', generatedAt: NOW });
  assert.ok(compact.startsWith('FR1:'));
  assert.ok(compact.includes(':euf/pve-alliance|'));

  const lua = formatAddonLua({ targets, region: 'euf', realm: 'pve-alliance', generatedAt: NOW });
  assert.ok(lua.includes('FlipRadarSniperData = {'));
  assert.ok(lua.includes('Flask of \\"Titans\\"'));
});
