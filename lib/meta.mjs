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
 * Deduce categoria + liquidità stimata dal nome e dal tooltip HTML di Wowhead.
 * Categorie: 'consumable' | 'trade' | 'recipe' | 'equipment' | 'other'
 */
export function classifyItem(name = '', tooltipHtml = '') {
  const n = String(name).toLowerCase();
  const t = String(tooltipHtml).toLowerCase();

  // Ricette / Pattern / Plans / Formula / Schematic
  if (
    /^(recipe|pattern|plans|formula|schematic|manual|design|technique):/i.test(name) ||
    t.includes('teaches you how to') ||
    t.includes('requires ') && (n.includes('recipe') || n.includes('pattern') || n.includes('formula') || n.includes('plans'))
  ) {
    return { category: 'recipe', categoryLabel: 'Ricetta', liquidityTier: 'low' };
  }

  // Equipaggiamento BoE / Armi / Armature / Gioielli
  const equipSlots = [
    'binds when equipped',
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
  ];
  if (equipSlots.some((s) => t.includes(s))) {
    return { category: 'equipment', categoryLabel: 'Equip BoE', liquidityTier: 'low' };
  }

  // Consumabili (Pozioni, Flask, Elisir, Cibo, Pergamene, Oli, Bandage)
  if (
    /\b(flask|elixir|potion|oil|scroll|food|water|juju|rumsey|sapper|dynamite|bomb|sharpening|weightstone|mana|health)\b/i.test(
      n
    ) ||
    (t.includes('use:') && !t.includes('teaches you') && !t.includes('binds when'))
  ) {
    return { category: 'consumable', categoryLabel: 'Consumabile', liquidityTier: 'high' };
  }

  // Trade Goods / Materiali crafting / Incantamento / Erbe / Minerali / Pelli / Stoffe
  if (
    /\b(lotus|bloom|moss|leaf|weed|thorn|kelp|root|sage|gromsblood|plaguebloom|dreamfoil|silversage|ore|bar|stone|crystal|shard|dust|essence|leather|hide|scale|cloth|silk|wool|linen|runecloth|mooncloth|arcanite|thorium|mithril|pearl|diamond|sapphire|ruby|emerald|opal|elemental|globe|heart|orb|venom|sac|eye|ichor|meat|fish|clam|thread|dye|vial)\b/i.test(
      n
    )
  ) {
    return { category: 'trade', categoryLabel: 'Materiale', liquidityTier: 'high' };
  }

  return { category: 'other', categoryLabel: 'Altro', liquidityTier: 'medium' };
}

export function loadMetaCache() {
  const cache = {};
  // Seed opzionale dalla cache già creata dal blog (solo lettura)
  if (existsSync(BLOG_ICON_MAP)) {
    try {
      const seed = JSON.parse(readFileSync(BLOG_ICON_MAP, 'utf8'));
      for (const [id, v] of Object.entries(seed)) {
        if (v && v.name) {
          const cls = classifyItem(v.name, '');
          cache[id] = {
            name: v.name,
            icon: v.icon || null,
            quality: v.quality ?? 0,
            ...cls,
            seeded: true,
          };
        }
      }
    } catch {
      /* ignora seed malformato */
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
  // Se abbiamo già meta completo (non solo seeded senza tooltip) o marcato missing recente (<24h), riusalo
  if (existing && !existing.seeded) {
    if (existing.missing && Date.now() - (existing.checkedAt || 0) < 24 * 3600 * 1000) {
      return null;
    }
    if (!existing.missing) return existing;
  }

  for (const baseUrl of [META_URL, META_FALLBACK_URL]) {
    try {
      const res = await fetch(`${baseUrl}/${itemId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (flip-dashboard/1.0)',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const j = await res.json();
      if (!j?.name) continue;
      const cls = classifyItem(j.name, j.tooltip || '');
      const meta = {
        name: j.name,
        icon: j.icon || null,
        quality: j.quality ?? 0,
        ...cls,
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
  cache[key] = { missing: true, checkedAt: Date.now() };
  return null;
}

export function iconUrl(iconName) {
  if (!iconName) return null;
  if (iconName.startsWith('http://') || iconName.startsWith('https://')) return iconName;
  return ICON_TEMPLATE.replace('{icon}', iconName);
}
