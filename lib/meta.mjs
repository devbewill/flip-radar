import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_PATH = resolve(ROOT, '.cache/item-meta.json');
const BLOG_ICON_MAP = resolve(ROOT, '../blog/src/data/icon-map.json');

const META_URL =
  process.env.FLIP_META_URL || 'https://nether.wowhead.com/forever/tooltip/item';
const META_FALLBACK_URL = 'https://nether.wowhead.com/classic/tooltip/item';
const ICON_TEMPLATE =
  process.env.FLIP_ICON_TEMPLATE ||
  'https://wow.zamimg.com/images/wow/icons/large/{icon}.jpg';

/**
 * Estrae Item Level, Requires Level, BoP, BoE e categoria dal tooltip HTML di Wowhead.
 */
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

  // Ricette / Pattern / Plans / Formula / Schematic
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

  // Equipaggiamento (BoE o slot armatura/arma/gioiello)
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

  // Consumabili (Pozioni, Flask, Elisir, Cibo, Pergamene, Oli, Bombe)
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

  // Trade Goods / Materiali crafting / Incantamento / Erbe / Minerali / Pelli / Stoffe / Gemme
  if (
    /\b(lotus|bloom|moss|leaf|weed|thorn|kelp|root|sage|gromsblood|plaguebloom|dreamfoil|silversage|mountain silversage|ore|bar|stone|crystal|shard|dust|essence|leather|hide|scale|cloth|silk|wool|linen|runecloth|mooncloth|felcloth|arcanite|thorium|mithril|truesilver|pearl|diamond|sapphire|ruby|emerald|opal|elemental|globe|heart|orb|venom|sac|eye|ichor|meat|fish|clam|thread|dye|vial|core|blood|sinew|bone|feather|oil|wax)\b/i.test(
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

export function loadMetaCache() {
  const cache = {};
  if (existsSync(BLOG_ICON_MAP)) {
    try {
      const seed = JSON.parse(readFileSync(BLOG_ICON_MAP, 'utf8'));
      for (const [id, v] of Object.entries(seed)) {
        if (v && v.name) {
          cache[id] = {
            name: v.name,
            icon: v.icon || null,
            quality: v.quality ?? 0,
            ...parseTooltipDetails(v.name, '', v.quality ?? 0),
            seeded: true,
          };
        }
      }
    } catch {
      /* ignora */
    }
  }
  if (existsSync(CACHE_PATH)) {
    try {
      const local = JSON.parse(readFileSync(CACHE_PATH, 'utf8'));
      Object.assign(cache, local);
    } catch {
      /* ignora */
    }
  }
  return cache;
}

export function saveMetaCache(cache) {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  const tmp = `${CACHE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2));
  renameSync(tmp, CACHE_PATH);
}

export async function resolveItemMeta(itemId, cache) {
  const key = String(itemId);
  const existing = cache[key];
  // Versione 2 include itemLevel/reqLevel/isBoP dal tooltip reale
  if (existing && !existing.seeded && existing.metaVersion === 2) {
    if (existing.missing && Date.now() - (existing.checkedAt || 0) < 24 * 3600 * 1000) {
      return null;
    }
    if (!existing.missing) return existing;
  }

  for (const baseUrl of [META_URL, META_FALLBACK_URL]) {
    try {
      const res = await fetch(`${baseUrl}/${itemId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (flip-dashboard/2.0)',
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

export function iconUrl(iconName) {
  if (!iconName) return null;
  if (iconName.startsWith('http://') || iconName.startsWith('https://')) return iconName;
  return ICON_TEMPLATE.replace('{icon}', iconName);
}
