#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, runLiveScan } from './lib/engine.mjs';
import { ENGINE_VERSION, encodeAddonString, formatAddonLua } from './lib/core.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = resolve(ROOT, 'public');
const LAST_SCAN_FILE = resolve(ROOT, '.cache/last-scan.json');
const IGNORE_FILE = resolve(ROOT, '.cache/ignore-list.json');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4322);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const clients = new Set();

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(path, data) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, path);
  } catch {
    /* non fatale */
  }
}

// Ignore List TSM persistente sul server: { [itemId]: { id, name, addedAt } }
const ignoreMap = loadJson(IGNORE_FILE, {});

const state = {
  config: { ...DEFAULT_CONFIG },
  scanning: false,
  progress: null,
  etag: null,
  lastCheckedAt: null,
  nextCheckAt: null,
  lastError: null,
  scan: loadJson(LAST_SCAN_FILE, null),
  history: [],
};

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

function ignoredSet() {
  return new Set(Object.keys(ignoreMap).map(Number));
}

function publicState() {
  const ignored = ignoredSet();
  let scan = state.scan;
  if (scan && Array.isArray(scan.opportunities)) {
    const visible = scan.opportunities.filter((o) => !ignored.has(o.itemId));
    scan = {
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
    scanning: state.scanning,
    progress: state.progress,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: state.nextCheckAt,
    lastError: state.lastError,
    pollIntervalMs: state.config.pollIntervalMs,
    region: state.config.region,
    realm: state.config.realm,
    ignored: Object.values(ignoreMap),
    scan,
    history: state.history,
  };
}

let activeScanPromise = null;

async function triggerScan({ force = false, reason = 'poll' } = {}) {
  if (activeScanPromise) return activeScanPromise;

  state.scanning = true;
  state.lastError = null;
  state.progress = {
    phase: 'start',
    message: force ? 'Avvio scansione TSM manuale…' : 'Controllo nuovo snapshot AH…',
  };
  broadcast('progress', { scanning: true, progress: state.progress });

  activeScanPromise = (async () => {
    try {
      const result = await runLiveScan({
        config: state.config,
        etag: state.etag,
        force,
        ignoredSet: ignoredSet(),
        onProgress: (p) => {
          state.progress = p;
          broadcast('progress', { scanning: true, progress: p });
        },
      });

      const nowIso = new Date().toISOString();
      state.lastCheckedAt = nowIso;
      state.nextCheckAt = new Date(Date.now() + state.config.pollIntervalMs).toISOString();

      if (result.notModified) {
        state.etag = result.etag;
        state.lastError = null;
        console.log(`[${nowIso}] 304 Not Modified (snapshot invariato, reason=${reason})`);
        broadcast('heartbeat', {
          lastCheckedAt: state.lastCheckedAt,
          nextCheckAt: state.nextCheckAt,
          snapshotAt: state.scan?.snapshotAt || null,
          notModified: true,
        });
        return { notModified: true };
      }

      const prevStrict = new Map(
        (state.scan?.opportunities || [])
          .filter((o) => o.tier === 'STRICT')
          .map((o) => [o.itemId, o])
      );
      const hadPrev = Boolean(state.scan);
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

      if (freshSnipes.length > 0) {
        for (const s of freshSnipes) {
          state.history.unshift({
            at: nowIso,
            itemId: s.itemId,
            name: s.name,
            minBuyout: s.minBuyout,
            wallPrice: s.wallPrice,
            netProfitBatch: s.netProfitBatch,
            stepJumpPct: s.stepJumpPct,
          });
        }
        state.history = state.history.slice(0, 15);
      }

      state.etag = result.etag;
      state.scan = result;
      saveJson(LAST_SCAN_FILE, result);

      console.log(
        `[${nowIso}] TSM Scan OK in ${result.durationMs}ms · STRICT=${result.stats.snipeCount} · BALANCED=${result.stats.resetCount} · scartati=${result.stats.rejectedCount} · snapshot ${result.snapshotAt}`
      );
      broadcast('scan_complete', {
        ...publicState(),
        freshSnipesCount: freshSnipes.length,
      });
      return result;
    } catch (err) {
      state.lastError = err.message;
      state.lastCheckedAt = new Date().toISOString();
      state.nextCheckAt = new Date(Date.now() + state.config.pollIntervalMs).toISOString();
      console.error(`[${state.lastCheckedAt}] Scan ERROR: ${err.message}`);
      broadcast('scan_error', {
        error: err.message,
        lastCheckedAt: state.lastCheckedAt,
        nextCheckAt: state.nextCheckAt,
      });
      throw err;
    } finally {
      state.scanning = false;
      state.progress = null;
      activeScanPromise = null;
      broadcast('progress', { scanning: false, progress: null });
    }
  })();

  return activeScanPromise;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      scanning: state.scanning,
      hasScan: Boolean(state.scan),
      clients: clients.size,
    });
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, publicState());
  }

  if (req.method === 'GET' && (pathname === '/api/addon-targets' || pathname === '/api/addon-data.lua')) {
    const ignored = ignoredSet();
    const scan = state.scan;
    const targets = (scan?.addonTargets || []).filter((t) => !ignored.has(t.id));
    const payload = {
      version: scan?.engineVersion || ENGINE_VERSION,
      region: scan?.region || state.config.region,
      realm: scan?.realm || state.config.realm,
      generatedAt: scan?.scannedAt || new Date().toISOString(),
      targets,
    };
    if (pathname === '/api/addon-data.lua') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(formatAddonLua(payload));
    }
    return sendJson(res, 200, {
      ...payload,
      count: targets.length,
      compact: encodeAddonString(payload),
    });
  }

  if (req.method === 'POST' && pathname === '/api/scan') {
    try {
      const force = url.searchParams.get('force') !== '0';
      await triggerScan({ force, reason: 'manual' });
      return sendJson(res, 200, publicState());
    } catch (err) {
      return sendJson(res, 502, { error: err.message, ...publicState() });
    }
  }

  // API: TSM Ignore List (add / remove)
  if (req.method === 'POST' && pathname === '/api/ignore') {
    const body = await readBody(req);
    const id = Number(body.itemId);
    if (!id) return sendJson(res, 400, { error: 'itemId richiesto' });
    ignoreMap[String(id)] = {
      id,
      name: String(body.name || `Item #${id}`),
      addedAt: new Date().toISOString(),
    };
    saveJson(IGNORE_FILE, ignoreMap);
    const next = publicState();
    broadcast('state', next);
    return sendJson(res, 200, next);
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/ignore/')) {
    const id = pathname.slice('/api/ignore/'.length);
    delete ignoreMap[id];
    saveJson(IGNORE_FILE, ignoreMap);
    const next = publicState();
    broadcast('state', next);
    return sendJson(res, 200, next);
  }

  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`);
    clients.add(res);

    const keepalive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepalive);
        clients.delete(res);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepalive);
      clients.delete(res);
    });
    return;
  }

  if (req.method === 'GET') {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = resolve(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    return res.end(readFileSync(filePath));
  }

  res.writeHead(405);
  res.end('Method not allowed');
});

server.listen(PORT, HOST, () => {
  console.log(`\n⚡ Flip Radar (TSM Sniper Engine) attivo su http://${HOST}:${PORT}`);
  console.log(
    `   Realm: ${state.config.region}/${state.config.realm} · Check ETag ogni ${Math.round(state.config.pollIntervalMs / 1000)}s · Book ispezionati: ${state.config.inspectLimit}\n`
  );

  triggerScan({ force: true, reason: 'startup' }).catch(() => {});

  setInterval(() => {
    triggerScan({ force: false, reason: 'poll' }).catch(() => {});
  }, state.config.pollIntervalMs);
});
