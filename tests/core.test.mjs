import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIQUIDITY,
  TSM_GATES,
  analyzeOrderBook,
  applyLiquidity,
  computeLiquidity,
  finalizeOpportunity,
  normalizeDailyRows,
  preselectCandidates,
  runScanCore,
  summarizeDailyHistory,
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
    assert.equal(calls.length - callsBefore, 3); // 1 discovery + 2 now only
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
