import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMetaCache, saveMetaCache } from './meta.mjs';
import { DEFAULT_CONFIG as CORE_DEFAULTS, runScanCore, formatCopper } from './core.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_CONFIG = {
  ...CORE_DEFAULTS,
  region: process.env.FLIP_REGION || CORE_DEFAULTS.region,
  realm: process.env.FLIP_REALM || CORE_DEFAULTS.realm,
  pollIntervalMs: Number(process.env.FLIP_POLL_MS || CORE_DEFAULTS.pollIntervalMs),
  inspectLimit: Number(process.env.FLIP_INSPECT_LIMIT || CORE_DEFAULTS.inspectLimit),
  preMinStandardCopper: Number(process.env.FLIP_MIN_STD || CORE_DEFAULTS.preMinStandardCopper),
  preMinDiscountPct: Number(process.env.FLIP_MIN_MARGIN || CORE_DEFAULTS.preMinDiscountPct),
  preMinProfitCopper: Number(process.env.FLIP_MIN_PROFIT || CORE_DEFAULTS.preMinProfitCopper),
  preMinTotalQty: Number(process.env.FLIP_MIN_QTY || CORE_DEFAULTS.preMinTotalQty),
};

export { formatCopper };

export function getApiKey() {
  if (process.env.UNDERMINE_API_KEY) return process.env.UNDERMINE_API_KEY.trim();
  const localKey = resolve(ROOT, '.undermine-key');
  if (existsSync(localKey)) return readFileSync(localKey, 'utf8').trim();
  const siblingKey = resolve(ROOT, '../blog/.undermine-key');
  if (existsSync(siblingKey)) return readFileSync(siblingKey, 'utf8').trim();
  return null;
}

export async function runLiveScan(options = {}) {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error(
      'API key Undermine mancante: imposta UNDERMINE_API_KEY o metti .undermine-key in flip-dashboard/ (o ../blog/).'
    );
  }
  const metaCache = loadMetaCache();
  const result = await runScanCore({
    apiKey,
    config: { ...DEFAULT_CONFIG, ...(options.config || {}) },
    etag: options.etag || null,
    force: Boolean(options.force),
    ignoredSet: options.ignoredSet || new Set(),
    metaCache,
    onProgress: options.onProgress,
  });
  if (!result.notModified && result.metaDirty) {
    saveMetaCache(metaCache);
  }
  return result;
}
