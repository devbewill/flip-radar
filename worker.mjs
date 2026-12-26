/**
 * worker.mjs — Cloudflare Worker (Free Plan friendly: KV + Static Assets + Cron 24/7).
 *
 * Rispetta i limiti Free Plan:
 *  - Max 50 subrequest esterne per invocazione: 1 items.json + max 32 now.json
 *    + max 10 Wowhead + max 4 daily.json (turnover 14 giorni) = <= 47
 *  - Zero scritture KV su 304 Not Modified (resta ampiamente sotto le 1.000 scritture KV/giorno)
 *  - Cron Trigger ogni 2 minuti per cogliere ogni nuovo snapshot Blizzard 24/7
 */

import {
  DEFAULT_CONFIG,
  ENGINE_VERSION,
  encodeAddonString,
  formatAddonLua,
  runScanCore,
} from './lib/core.mjs';

const CRON_INTERVAL_MS = 2 * 60 * 1000; // allineato a "*/2 * * * *"
const KV_KEYS = {
  scan: 'last_scan',
  etag: 'etag',
  meta: 'meta_cache',
  ignore: 'ignore_list',
  history: 'snipe_history',
  tracking: 'item_tracking', // { daily: dailyCache, obs: obsStore } in un'unica scrittura
};

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function nextCronIso() {
  const next = Math.ceil((Date.now() + 1000) / CRON_INTERVAL_MS) * CRON_INTERVAL_MS;
  return new Date(next).toISOString();
}

async function kvGetJson(kv, key, fallback) {
  try {
    const val = await kv.get(key, 'json');
    return val ?? fallback;
  } catch {
    return fallback;
  }
}

async function buildPublicState(env, extra = {}) {
  const [scan, ignoreMap, history] = await Promise.all([
    kvGetJson(env.FLIP_KV, KV_KEYS.scan, null),
    kvGetJson(env.FLIP_KV, KV_KEYS.ignore, {}),
    kvGetJson(env.FLIP_KV, KV_KEYS.history, []),
  ]);

  const ignoredIds = new Set(Object.keys(ignoreMap).map(Number));
  let filteredScan = scan;
  if (scan && Array.isArray(scan.opportunities)) {
    const visible = scan.opportunities.filter((o) => !ignoredIds.has(o.itemId));
    filteredScan = {
      ...scan,
      stats: {
        ...scan.stats,
        snipeCount: visible.filter((o) => o.tier === 'STRICT').length,
        resetCount: visible.filter((o) => o.tier === 'BALANCED').length,
        rejectedCount: visible.filter((o) => o.tier === 'REJECTED').length,
      },
      opportunities: visible,
    };
  }

  return {
    mode: 'cloudflare',
    scanning: false,
    progress: null,
    lastCheckedAt: filteredScan?.scannedAt || null,
    nextCheckAt: nextCronIso(),
    lastError: extra.lastError || null,
    pollIntervalMs: 30_000, // polling UI leggero su KV ogni 30s
    region: env.FLIP_REGION || DEFAULT_CONFIG.region,
    realm: env.FLIP_REALM || DEFAULT_CONFIG.realm,
    ignored: Object.values(ignoreMap),
    scan: filteredScan,
    history,
    freshSnipesCount: extra.freshSnipesCount || 0,
  };
}

async function performWorkerScan(env, { force = false } = {}) {
  const apiKey = env.UNDERMINE_API_KEY;
  if (!apiKey) {
    throw new Error('UNDERMINE_API_KEY secret is not configured on this Worker.');
  }

  const [prevScan, prevEtag, metaCache, ignoreMap, history, tracking] = await Promise.all([
    kvGetJson(env.FLIP_KV, KV_KEYS.scan, null),
    env.FLIP_KV.get(KV_KEYS.etag),
    kvGetJson(env.FLIP_KV, KV_KEYS.meta, {}),
    kvGetJson(env.FLIP_KV, KV_KEYS.ignore, {}),
    kvGetJson(env.FLIP_KV, KV_KEYS.history, []),
    kvGetJson(env.FLIP_KV, KV_KEYS.tracking, { daily: {}, obs: {} }),
  ]);

  const dailyCache = tracking?.daily && typeof tracking.daily === 'object' ? tracking.daily : {};
  const obsStore = tracking?.obs && typeof tracking.obs === 'object' ? tracking.obs : {};

  const ignoredSet = new Set(Object.keys(ignoreMap).map(Number));
  const inspectLimit = Number(env.FLIP_INSPECT_LIMIT || 32); // 1 + 32 + 10 + 4 = max 47 subrequests (< 50 Free cap)

  const result = await runScanCore({
    apiKey,
    config: {
      region: env.FLIP_REGION || DEFAULT_CONFIG.region,
      realm: env.FLIP_REALM || DEFAULT_CONFIG.realm,
      inspectLimit,
      concurrency: 6,
    },
    etag: prevEtag,
    force,
    ignoredSet,
    metaCache,
    dailyCache,
    obsStore,
    maxMetaFetches: 10,
    maxHistoryFetches: 4,
  });

  if (result.notModified) {
    // ZERO scritture KV su 304 Not Modified!
    return { notModified: true, freshSnipesCount: 0 };
  }

  // Diff contro i STRICT precedenti
  const prevStrict = new Map(
    (prevScan?.opportunities || [])
      .filter((o) => o.tier === 'STRICT')
      .map((o) => [o.itemId, o])
  );
  const hadPrev = Boolean(prevScan);
  const freshSnipes = [];

  for (const opp of result.opportunities) {
    if (opp.tier !== 'STRICT') continue;
    const prev = prevStrict.get(opp.itemId);
    if (hadPrev && !prev) {
      opp.isNew = true;
      freshSnipes.push(opp);
    } else if (prev && opp.minBuyout < prev.minBuyout) {
      opp.priceDropped = true;
      opp.prevMinBuyout = prev.minBuyout;
      freshSnipes.push(opp);
    }
  }

  const nextHistory = [...history];
  if (freshSnipes.length > 0) {
    const nowIso = result.scannedAt;
    for (const s of freshSnipes) {
      nextHistory.unshift({
        at: nowIso,
        itemId: s.itemId,
        name: s.name,
        minBuyout: s.minBuyout,
        wallPrice: s.wallPrice,
        netProfitBatch: s.netProfitBatch,
        stepJumpPct: s.stepJumpPct,
      });
    }
  }

  const writes = [env.FLIP_KV.put(KV_KEYS.scan, JSON.stringify(result))];
  if (result.etag && result.etag !== prevEtag) {
    writes.push(env.FLIP_KV.put(KV_KEYS.etag, result.etag));
  }
  if (result.metaDirty) {
    writes.push(env.FLIP_KV.put(KV_KEYS.meta, JSON.stringify(metaCache)));
  }
  if (freshSnipes.length > 0) {
    writes.push(env.FLIP_KV.put(KV_KEYS.history, JSON.stringify(nextHistory.slice(0, 15))));
  }
  if (result.dailyCacheDirty || result.obsDirty) {
    writes.push(
      env.FLIP_KV.put(
        KV_KEYS.tracking,
        JSON.stringify({ daily: dailyCache, obs: obsStore })
      )
    );
  }
  await Promise.all(writes);

  return { notModified: false, freshSnipesCount: freshSnipes.length };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'GET' && pathname === '/api/health') {
      return jsonResponse({ ok: true, mode: 'cloudflare' });
    }

    if (request.method === 'GET' && pathname === '/api/state') {
      const state = await buildPublicState(env);
      return jsonResponse(state);
    }

    if (request.method === 'GET' && (pathname === '/api/addon-targets' || pathname === '/api/addon-data.lua')) {
      const [scan, ignoreMap] = await Promise.all([
        kvGetJson(env.FLIP_KV, KV_KEYS.scan, null),
        kvGetJson(env.FLIP_KV, KV_KEYS.ignore, {}),
      ]);
      const ignoredIds = new Set(Object.keys(ignoreMap).map(Number));
      const targets = (scan?.addonTargets || []).filter((t) => !ignoredIds.has(t.id));
      const payload = {
        version: scan?.engineVersion || ENGINE_VERSION,
        region: scan?.region || env.FLIP_REGION || DEFAULT_CONFIG.region,
        realm: scan?.realm || env.FLIP_REALM || DEFAULT_CONFIG.realm,
        generatedAt: scan?.scannedAt || new Date().toISOString(),
        targets,
      };
      if (pathname === '/api/addon-data.lua') {
        return new Response(formatAddonLua(payload), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      return jsonResponse({
        ...payload,
        count: targets.length,
        compact: encodeAddonString(payload),
      });
    }

    if (request.method === 'POST' && pathname === '/api/scan') {
      try {
        const force = url.searchParams.get('force') !== '0';
        const res = await performWorkerScan(env, { force });
        const state = await buildPublicState(env, { freshSnipesCount: res.freshSnipesCount });
        return jsonResponse(state);
      } catch (err) {
        const state = await buildPublicState(env, { lastError: err.message });
        return jsonResponse({ error: err.message, ...state }, 502);
      }
    }

    if (request.method === 'POST' && pathname === '/api/ignore') {
      const body = await request.json().catch(() => ({}));
      const id = Number(body.itemId);
      if (!id) return jsonResponse({ error: 'itemId required' }, 400);
      const ignoreMap = await kvGetJson(env.FLIP_KV, KV_KEYS.ignore, {});
      ignoreMap[String(id)] = {
        id,
        name: String(body.name || `Item #${id}`),
        addedAt: new Date().toISOString(),
      };
      await env.FLIP_KV.put(KV_KEYS.ignore, JSON.stringify(ignoreMap));
      return jsonResponse(await buildPublicState(env));
    }

    if (request.method === 'DELETE' && pathname.startsWith('/api/ignore/')) {
      const id = pathname.slice('/api/ignore/'.length);
      const ignoreMap = await kvGetJson(env.FLIP_KV, KV_KEYS.ignore, {});
      delete ignoreMap[id];
      await env.FLIP_KV.put(KV_KEYS.ignore, JSON.stringify(ignoreMap));
      return jsonResponse(await buildPublicState(env));
    }

    // Serve static assets da public/
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      performWorkerScan(env, { force: false }).catch((err) => {
        console.error('Cron scan error:', err.message);
      })
    );
  },
};
