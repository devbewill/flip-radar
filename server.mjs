#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname, extname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, runLiveScan } from './lib/engine.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = resolve(ROOT, 'public');
const LAST_SCAN_FILE = resolve(ROOT, '.cache/last-scan.json');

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

// ——— Stato in memoria + client SSE ———
const clients = new Set();

const state = {
  config: { ...DEFAULT_CONFIG },
  scanning: false,
  progress: null,
  etag: null,
  lastCheckedAt: null,
  nextCheckAt: null,
  lastError: null,
  scan: loadLastScan(),
  history: [], // ultime 15 rilevazioni di nuovi snipe
};

function loadLastScan() {
  if (!existsSync(LAST_SCAN_FILE)) return null;
  try {
    return JSON.parse(readFileSync(LAST_SCAN_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function saveLastScan(scan) {
  try {
    mkdirSync(dirname(LAST_SCAN_FILE), { recursive: true });
    const tmp = `${LAST_SCAN_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(scan, null, 2));
    renameSync(tmp, LAST_SCAN_FILE);
  } catch {
    /* non fatale */
  }
}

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

function publicState() {
  return {
    scanning: state.scanning,
    progress: state.progress,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: state.nextCheckAt,
    lastError: state.lastError,
    pollIntervalMs: state.config.pollIntervalMs,
    region: state.config.region,
    realm: state.config.realm,
    scan: state.scan,
    history: state.history,
  };
}

let activeScanPromise = null;

async function triggerScan({ force = false, reason = 'poll' } = {}) {
  if (activeScanPromise) return activeScanPromise;

  state.scanning = true;
  state.lastError = null;
  state.progress = { phase: 'start', message: force ? 'Avvio scansione manuale…' : 'Controllo nuovo snapshot AH…' };
  broadcast('progress', { scanning: true, progress: state.progress });

  activeScanPromise = (async () => {
    try {
      const result = await runLiveScan({
        config: state.config,
        etag: state.etag,
        force,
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

      // Diff rispetto alla scansione precedente per marcare NUOVI snipe o ribassi
      const prevMap = new Map((state.scan?.opportunities || []).map((o) => [o.itemId, o]));
      const hadPrev = prevMap.size > 0;
      const freshSnipes = [];

      for (const opp of result.opportunities) {
        const prev = prevMap.get(opp.itemId);
        if (hadPrev && !prev) {
          opp.isNew = true;
          if (opp.archetype === 'SNIPE') freshSnipes.push(opp);
        } else if (prev && opp.minBuyout < prev.minBuyout) {
          opp.priceDropped = true;
          opp.prevMinBuyout = prev.minBuyout;
          if (opp.archetype === 'SNIPE') freshSnipes.push(opp);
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
      saveLastScan(result);

      console.log(
        `[${nowIso}] Scan OK in ${result.durationMs}ms · ${result.stats.foundCount} flip (${result.stats.snipeCount} SNIPE, ${result.stats.resetCount} RESET) · snapshot ${result.snapshotAt}`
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

// ——— HTTP Server ———

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // API: Health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      scanning: state.scanning,
      hasScan: Boolean(state.scan),
      clients: clients.size,
    });
  }

  // API: Current state
  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, publicState());
  }

  // API: Trigger manual live scan
  if (req.method === 'POST' && pathname === '/api/scan') {
    try {
      const force = url.searchParams.get('force') !== '0';
      await triggerScan({ force, reason: 'manual' });
      return sendJson(res, 200, publicState());
    } catch (err) {
      return sendJson(res, 502, { error: err.message, ...publicState() });
    }
  }

  // API: Server-Sent Events stream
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

  // Static files in public/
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
  console.log(`\n⚡ Flip Radar attivo su http://${HOST}:${PORT}`);
  console.log(
    `   Realm: ${state.config.region}/${state.config.realm} · Check ETag ogni ${Math.round(state.config.pollIntervalMs / 1000)}s · Book ispezionati: ${state.config.inspectLimit}\n`
  );

  // Avvio immediato della prima scansione live
  triggerScan({ force: true, reason: 'startup' }).catch(() => {});

  // Polling automatico con ETag (leggero: 304 finché Blizzard non aggiorna lo snapshot)
  setInterval(() => {
    triggerScan({ force: false, reason: 'poll' }).catch(() => {});
  }, state.config.pollIntervalMs);
});
