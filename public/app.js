// ——— UI State ———
let appState = null;
let activeTier = 'STRICT'; // Default: true TSM Snipes only
let soundEnabled = false;

const DONE_STORAGE_KEY = 'flip-radar-done-v1';
let doneItems = loadDone();

function loadDone() {
  try {
    return JSON.parse(localStorage.getItem(DONE_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveDone() {
  try {
    localStorage.setItem(DONE_STORAGE_KEY, JSON.stringify(doneItems));
  } catch {}
}

// ——— Utilities ———
function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatCopper(copper) {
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

function formatAgo(iso) {
  if (!iso) return '—';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s ago`;
  const hrs = Math.floor(min / 60);
  return `${hrs}h ${min % 60}m ago`;
}

function formatCountdown(iso) {
  if (!iso) return '—';
  const sec = Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 1000));
  return `${sec}s`;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

function playSnipePing() {
  if (!soundEnabled) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
  } catch {}
}

// ——— DOM Elements ———
const dotEl = document.getElementById('live-dot');
const realmBadge = document.getElementById('realm-badge');
const snapshotAgeEl = document.getElementById('snapshot-age');
const nextCheckEl = document.getElementById('next-check');
const btnScan = document.getElementById('btn-scan');
const btnSound = document.getElementById('btn-sound');
const btnTheme = document.getElementById('btn-theme');
const progressWrap = document.getElementById('progress-wrap');
const progressBar = document.getElementById('progress-bar');
const progressLabel = document.getElementById('progress-label');
const errorBanner = document.getElementById('error-banner');
const cardsRoot = document.getElementById('cards-root');
const alertsStrip = document.getElementById('alerts-strip');
const alertsList = document.getElementById('alerts-list');
const scanDurationEl = document.getElementById('scan-duration');
const ignoreDrawer = document.getElementById('ignore-drawer');
const ignoreListEl = document.getElementById('ignore-list');

const fSearch = document.getElementById('f-search');
const fMaxCost = document.getElementById('f-max-cost');
const fMinProfit = document.getElementById('f-min-profit');
const fSort = document.getElementById('f-sort');
const fLiquidOnly = document.getElementById('f-liquid-only');
const fHideDone = document.getElementById('f-hide-done');
const btnResetDone = document.getElementById('btn-reset-done');

// ——— Render Price Ladder ———
function renderLadder(opp) {
  const auctions = opp.auctions || [];
  const cut = opp.buyCutoffIndex ?? 0;
  const parts = [];

  auctions.forEach((a, i) => {
    if (i === cut && cut > 0 && i < auctions.length) {
      parts.push(`<span class="gap-divider">▲ GAP +${opp.stepJumpPct.toFixed(0)}% ▲</span>`);
    }
    const cls = i < cut ? 'pill pill-buy' : i === cut ? 'pill pill-wall' : 'pill';
    const tag = i < cut ? 'BUY · ' : i === cut ? 'WALL X · ' : '';
    parts.push(
      `<span class="${cls}" title="${tag}${formatCopper(a.price)} × ${a.quantity}">${formatCopper(a.price)}<em>×${a.quantity}</em></span>`
    );
  });

  if (opp.totalListings > auctions.length) {
    parts.push(`<span class="pill">… +${opp.totalListings - auctions.length} more listings</span>`);
  }

  return `
    <div class="ladder-wrap">
      <div class="ladder-header">
        <span>Live Order Book (${opp.totalListings} listings · ${opp.totalQty} units) — violet = buy batch · after GAP = market wall</span>
        <span>Median: <strong>${formatCopper(opp.recentMedian)}</strong> · TSM cap: <strong>≤ ${formatCopper(opp.tsmMaxBuyPrice)}</strong></span>
      </div>
      <div class="ladder">${parts.join('')}</div>
    </div>
  `;
}

function isMarkedDone(opp) {
  const savedPrice = doneItems[opp.itemId];
  return savedPrice !== undefined && savedPrice === opp.minBuyout;
}

function renderCard(opp) {
  const q = Math.min(Math.max(opp.quality ?? 0, 0), 5);
  const done = isMarkedDone(opp);
  const fallbackIcon = 'https://wow.zamimg.com/images/wow/icons/large/inv_misc_questionmark.jpg';
  const iconTag = opp.icon
    ? `<img class="item-icon" src="${escapeHtml(opp.icon)}" alt="" loading="lazy" onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src='${fallbackIcon}'}else{this.style.visibility='hidden'}" />`
    : `<img class="item-icon" src="${fallbackIcon}" alt="" loading="lazy" />`;

  const archPrefix = opp.tier === 'STRICT' ? '🎯 ' : opp.tier === 'BALANCED' ? '⚡ ' : '✕ ';
  const newBadge = opp.isNew
    ? `<span class="badge badge-new">NEW</span>`
    : opp.priceDropped
      ? `<span class="badge badge-new">DROP −${formatCopper(opp.prevMinBuyout - opp.minBuyout)}</span>`
      : '';

  const ilvlBadge = opp.itemLevel
    ? `<span class="badge badge-cat">ilvl ${opp.itemLevel}${opp.reqLevel ? ` · lv ${opp.reqLevel}` : ''}</span>`
    : '';

  const reasonsHtml = (opp.reasons || [])
    .map((r) => `<p class="reason">• ${escapeHtml(r)}</p>`)
    .join('');

  const failuresHtml =
    opp.tier !== 'STRICT' && (opp.strictFailures || []).length > 0
      ? `<div class="reject-box">
          <strong>Failed strict TSM Sniper gates:</strong>
          ${opp.strictFailures.map((f) => `<p class="reject-reason">✕ ${escapeHtml(f)}</p>`).join('')}
        </div>`
      : '';

  const warningsHtml = (opp.warnings || [])
    .map((w) => `<p class="warning">⚠ ${escapeHtml(w)}</p>`)
    .join('');

  const sb = opp.scoreBreakdown || { anomaly: 0, confirmation: 0, profit: 0, liquidity: 0 };
  const liqSourceLabel =
    opp.liquiditySource === 'history'
      ? '14d turnover data'
      : opp.liquiditySource === 'observed'
        ? 'live observations'
        : 'category hint (unverified)';
  const liqTierLabel =
    opp.liquidityTier === 'high' ? 'fast' : opp.liquidityTier === 'medium' ? 'medium' : 'slow';

  return `
    <article class="card arch-${opp.archetype}${done ? ' is-done' : ''}" data-item-id="${opp.itemId}">
      <div class="card-head">
        ${iconTag}
        <div class="item-title-block">
          <div class="item-title-row">
            <span class="item-name q${q}">${escapeHtml(opp.name)}</span>
            <span class="badge badge-${opp.archetype}">${archPrefix}${escapeHtml(opp.archetypeLabel)}</span>
            ${newBadge}
            <span class="badge badge-cat liq-${opp.liquidityTier}" title="Measured liquidity: ${liqSourceLabel}">${escapeHtml(opp.categoryLabel)}</span>
            ${ilvlBadge}
          </div>
          <div class="item-sub">
            ID #${opp.itemId} · Priced at <strong>${opp.tsmBuyPctOfAnchor}%</strong> of dual anchor · Undercut share: ${opp.undercutSharePct}%
          </div>
        </div>
        <div class="score-box" title="Score 0-100: Book Anomaly /35, Median Confirmation /20, Profit&ROI /25, Liquidity /20">
          <div class="score-num">${opp.score}<small>/100</small></div>
          <div class="score-bars">
            <span>Gap ${sb.anomaly}/35</span>
            <span>Med ${sb.confirmation}/20</span>
            <span>$ ${sb.profit}/25</span>
            <span>Liq ${sb.liquidity}/20</span>
          </div>
        </div>
      </div>

      <div class="metrics-row">
        <div class="metric">
          <span class="metric-label">Buy now</span>
          <span class="metric-val">${opp.buyUnits}× from ${formatCopper(opp.minBuyout)}</span>
          <span class="metric-sub">Batch cost: ${formatCopper(opp.buyCost)} (${opp.buyListings} list.)</span>
        </div>
        <div class="metric">
          <span class="metric-label">Market wall (X)</span>
          <span class="metric-val">${formatCopper(opp.wallPrice)}</span>
          <span class="metric-sub">Jump +${opp.stepJumpPct}% · ${opp.wallUnits} units</span>
        </div>
        <div class="metric">
          <span class="metric-label">Safe relist</span>
          <span class="metric-val">${formatCopper(opp.safeExit)}</span>
          <span class="metric-sub">min(Wall, Median) −1%</span>
        </div>
        <div class="metric">
          <span class="metric-label">Batch net profit</span>
          <span class="metric-val profit">+${formatCopper(opp.netProfitBatch)}</span>
          <span class="metric-sub">Per unit: +${formatCopper(opp.netProfitUnit)} (net 5%)</span>
        </div>
        <div class="metric">
          <span class="metric-label">Net ROI</span>
          <span class="metric-val profit">+${opp.roiPct}%</span>
          <span class="metric-sub">on capital spent</span>
        </div>
        <div class="metric">
          <span class="metric-label">Liquidity ${liqTierLabel === 'fast' ? '🔥' : liqTierLabel === 'slow' ? '🐌' : '≈'}</span>
          <span class="metric-val">${opp.liquidityScore ?? '—'}/100 <small>${liqTierLabel}</small></span>
          <span class="metric-sub">${opp.liquiditySource === 'history'
            ? `${opp.liquidityDaysSeen}/${opp.liquidityWindowDays} days listed · ${opp.absorbedPerDay}/day absorbed · trend ${opp.priceTrendPct}%`
            : opp.liquiditySource === 'observed'
              ? `${opp.liquidityDaysSeen}d observed · ${opp.absorbedPerDay}/day absorbed`
              : 'category hint only — not measured yet'}</span>
        </div>
      </div>

      ${renderLadder(opp)}

      <div class="evidence">
        ${reasonsHtml}
        ${failuresHtml}
        ${warningsHtml}
      </div>

      <div class="card-actions">
        <button type="button" class="btn btn-primary btn-sm" data-copy="${escapeHtml(opp.name)}">
          📋 Copy name for AH
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-toggle-done="${opp.itemId}" data-price="${opp.minBuyout}">
          ${done ? '↩ Restore' : '✓ Bought'}
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-ignore-id="${opp.itemId}" data-ignore-name="${escapeHtml(opp.name)}" title="Add to persistent TSM Ignore List">
          🚫 Ignore
        </button>
        <a class="btn btn-ghost btn-sm" href="${escapeHtml(opp.wowheadUrl)}" target="_blank" rel="noopener">
          Wowhead ↗
        </a>
        <a class="btn btn-ghost btn-sm" href="${escapeHtml(opp.undermineUrl)}" target="_blank" rel="noopener">
          Undermine ↗
        </a>
      </div>
    </article>
  `;
}

function renderIgnoreList() {
  const ignored = appState?.ignored || [];
  document.getElementById('count-ignored').textContent = String(ignored.length);
  if (ignored.length === 0) {
    ignoreDrawer.hidden = true;
    return;
  }
  ignoreDrawer.hidden = false;
  ignoreListEl.innerHTML = ignored
    .map(
      (it) =>
        `<span class="ignore-pill">
          ${escapeHtml(it.name)} <small>#${it.id}</small>
          <button type="button" data-unignore-id="${it.id}" title="Remove from Ignore List">✕</button>
        </span>`
    )
    .join('');
}

// ——— Render full state ———
function renderAll() {
  if (!appState) return;
  const scan = appState.scan;

  realmBadge.textContent = `${appState.region?.toUpperCase() || 'EUF'} · ${appState.realm || 'pve-alliance'}`;
  renderIgnoreList();

  btnScan.disabled = Boolean(appState.scanning);
  btnScan.textContent = appState.scanning ? '… Scanning' : '↻ Scan now';
  dotEl.className = appState.scanning ? 'live-dot scanning' : 'live-dot connected';

  if (appState.scanning && appState.progress) {
    progressWrap.hidden = false;
    progressLabel.textContent = appState.progress.message || 'Running TSM scan…';
    if (appState.progress.total > 0) {
      const pct = Math.max(8, Math.round((appState.progress.done / appState.progress.total) * 100));
      progressBar.style.width = `${pct}%`;
    } else {
      progressBar.style.width = '20%';
    }
  } else {
    progressWrap.hidden = true;
  }

  if (appState.lastError) {
    errorBanner.hidden = false;
    errorBanner.textContent = `⚠ Last scan error: ${appState.lastError}`;
  } else {
    errorBanner.hidden = true;
  }

  const hist = appState.history || [];
  if (hist.length > 0) {
    alertsStrip.hidden = false;
    alertsList.innerHTML = hist
      .slice(0, 5)
      .map(
        (h) =>
          `<span class="alert-pill">${escapeHtml(h.name)} · ${formatCopper(h.minBuyout)} → +${formatCopper(h.netProfitBatch)}</span>`
      )
      .join('');
  } else {
    alertsStrip.hidden = true;
  }

  if (!scan || !Array.isArray(scan.opportunities)) {
    cardsRoot.innerHTML = `<div class="empty-state">Running initial live TSM scan… hold tight.</div>`;
    return;
  }

  const all = scan.opportunities;
  const strictItems = all.filter((o) => o.tier === 'STRICT');
  const balancedItems = all.filter((o) => o.tier === 'STRICT' || o.tier === 'BALANCED');
  const rejectedItems = all.filter((o) => o.tier === 'REJECTED');

  const bestStrict = [...strictItems].sort((a, b) => b.netProfitBatch - a.netProfitBatch)[0];

  document.getElementById('kpi-snipes').textContent = String(strictItems.length);
  document.getElementById('kpi-resets').textContent = String(balancedItems.length - strictItems.length);
  document.getElementById('kpi-top-profit').textContent = bestStrict
    ? `+${formatCopper(bestStrict.netProfitBatch)}`
    : '—';
  document.getElementById('kpi-top-name').textContent = bestStrict
    ? `${bestStrict.name} (+${bestStrict.roiPct}% ROI)`
    : 'Waiting for a clean TSM snipe';
  document.getElementById('kpi-books').textContent = `${scan.stats?.inspectedBooks ?? all.length} / ${rejectedItems.length} rej.`;
  document.getElementById('kpi-realm-total').textContent = `out of ${(scan.stats?.totalInRealm ?? 0).toLocaleString('en-US')} AH items`;

  document.getElementById('count-strict').textContent = String(strictItems.length);
  document.getElementById('count-balanced').textContent = String(balancedItems.length);
  document.getElementById('count-rejected').textContent = String(rejectedItems.length);

  const doneCount = all.filter(isMarkedDone).length;
  document.getElementById('count-done').textContent = String(doneCount);
  btnResetDone.hidden = doneCount === 0;

  scanDurationEl.textContent = scan.durationMs
    ? `Last scan: ${(scan.durationMs / 1000).toFixed(2)}s`
    : '';

  const q = fSearch.value.trim().toLowerCase();
  const maxCostGold = Number(fMaxCost.value);
  const minProfitGold = Number(fMinProfit.value);
  const liquidOnly = fLiquidOnly.checked;
  const hideDone = fHideDone.checked;

  let basePool =
    activeTier === 'STRICT'
      ? strictItems
      : activeTier === 'BALANCED'
        ? balancedItems
        : rejectedItems;

  let filtered = basePool.filter((o) => {
    if (q && !o.name.toLowerCase().includes(q) && !String(o.itemId).includes(q)) return false;
    if (maxCostGold > 0 && o.buyCost > maxCostGold * 10000) return false;
    if (minProfitGold > 0 && o.netProfitBatch < minProfitGold * 10000) return false;
    if (liquidOnly && o.liquidityTier !== 'high') return false;
    if (hideDone && isMarkedDone(o)) return false;
    return true;
  });

  const sortBy = fSort.value;
  filtered = [...filtered].sort((a, b) => {
    if (sortBy === 'gap') return b.stepJumpPct - a.stepJumpPct;
    if (sortBy === 'profit') return b.netProfitBatch - a.netProfitBatch;
    if (sortBy === 'roi') return b.roiPct - a.roiPct;
    if (sortBy === 'cost') return a.buyCost - b.buyCost;
    const rank = { STRICT: 3, BALANCED: 2, REJECTED: 1 };
    if (rank[b.tier] !== rank[a.tier]) return rank[b.tier] - rank[a.tier];
    if (b.score !== a.score) return b.score - a.score;
    return b.netProfitBatch - a.netProfitBatch;
  });

  if (filtered.length === 0) {
    if (activeTier === 'STRICT' && strictItems.length === 0) {
      cardsRoot.innerHTML = `
        <div class="empty-state empty-radar">
          <div class="empty-icon">🎯</div>
          <strong>No clean TSM Snipes in this snapshot</strong>
          <p>
            The radar inspected <strong>${scan.stats?.inspectedBooks ?? 0} order books</strong> across
            <strong>${(scan.stats?.totalInRealm ?? 0).toLocaleString('en-US')} AH items</strong> and filtered out
            all traps and weak margins — exactly how a real TSM sniper works.<br />
            Turn on <strong>🔔 Sound ON</strong> above to get pinged the moment a real misprice lands in the next snapshot.
          </p>
        </div>`;
    } else {
      cardsRoot.innerHTML = `<div class="empty-state">No items match the current filters.</div>`;
    }
    return;
  }

  cardsRoot.innerHTML = filtered.map(renderCard).join('');
}

function updateTimers() {
  if (!appState) return;
  const snap = appState.scan?.snapshotAt;
  snapshotAgeEl.textContent = snap ? `AH Snapshot: ${formatAgo(snap)}` : 'AH Snapshot: —';
  nextCheckEl.textContent = appState.scanning
    ? 'Scanning live…'
    : `Next check: ${formatCountdown(appState.nextCheckAt)}`;
}

// ——— UI Events ———
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    activeTier = tab.dataset.tier;
    renderAll();
  });
});

[fSearch, fMaxCost, fMinProfit, fSort, fLiquidOnly, fHideDone].forEach((el) => {
  el.addEventListener('input', renderAll);
  el.addEventListener('change', renderAll);
});

btnResetDone.addEventListener('click', () => {
  doneItems = {};
  saveDone();
  renderAll();
  showToast('Restored bought items');
});

btnScan.addEventListener('click', async () => {
  if (appState?.mode === 'cloudflare') {
    appState.scanning = true;
    appState.progress = { phase: 'start', message: 'Running live scan on Cloudflare Workers…' };
    renderAll();
    updateTimers();
  }
  try {
    const res = await fetch('/api/scan?force=1', { method: 'POST' });
    const data = await res.json();
    if (data && data.mode === 'cloudflare') {
      appState = data;
      renderAll();
      updateTimers();
      if (data.freshSnipesCount > 0) {
        playSnipePing();
        showToast(`🎯 ${data.freshSnipesCount} new TSM Snipes spotted!`);
      } else if (!data.error) {
        showToast('Scan complete');
      }
    }
  } catch {
    if (appState?.mode === 'cloudflare') {
      appState.scanning = false;
      appState.progress = null;
      renderAll();
    }
    showToast('Failed to trigger scan');
  }
});

btnSound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  btnSound.textContent = soundEnabled ? '🔔 Sound ON' : '🔕 Sound OFF';
  btnSound.classList.toggle('active', soundEnabled);
  if (soundEnabled) playSnipePing();
});

btnTheme.addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  try {
    localStorage.setItem('flip-radar-theme', next);
  } catch {}
});

try {
  const savedTheme = localStorage.getItem('flip-radar-theme');
  if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);
} catch {}

ignoreListEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-unignore-id]');
  if (!btn) return;
  const id = btn.dataset.unignoreId;
  try {
    const res = await fetch(`/api/ignore/${id}`, { method: 'DELETE' });
    const data = await res.json().catch(() => null);
    if (data?.mode === 'cloudflare') {
      appState = data;
      renderAll();
    }
    showToast(`Removed #${id} from Ignore List`);
  } catch {
    showToast('Failed to update Ignore List');
  }
});

cardsRoot.addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const name = copyBtn.dataset.copy;
    try {
      await navigator.clipboard.writeText(name);
      showToast(`Copied: ${name}`);
    } catch {
      showToast('Copy failed');
    }
    return;
  }

  const ignoreBtn = e.target.closest('[data-ignore-id]');
  if (ignoreBtn) {
    const itemId = Number(ignoreBtn.dataset.ignoreId);
    const name = ignoreBtn.dataset.ignoreName;
    try {
      const res = await fetch('/api/ignore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId, name }),
      });
      const data = await res.json().catch(() => null);
      if (data?.mode === 'cloudflare') {
        appState = data;
        renderAll();
      }
      showToast(`Permanently ignored: ${name}`);
    } catch {
      showToast('Failed to save Ignore List');
    }
    return;
  }

  const doneBtn = e.target.closest('[data-toggle-done]');
  if (doneBtn) {
    const id = Number(doneBtn.dataset.toggleDone);
    const price = Number(doneBtn.dataset.price);
    if (doneItems[id] === price) {
      delete doneItems[id];
      showToast('Restored to list');
    } else {
      doneItems[id] = price;
      showToast('Marked as bought');
    }
    saveDone();
    renderAll();
  }
});

// ——— Live Connection: SSE locally, lightweight KV polling on Cloudflare ———
async function pollCloudflareState() {
  if (appState?.scanning) return;
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) {
      dotEl.className = 'live-dot offline';
      return;
    }
    const next = await res.json();
    const prevSnap = appState?.scan?.scannedAt;
    const prevStrictIds = new Set(
      (appState?.scan?.opportunities || []).filter((o) => o.tier === 'STRICT').map((o) => o.itemId)
    );
    appState = next;
    renderAll();
    updateTimers();

    if (prevSnap && next.scan?.scannedAt && next.scan.scannedAt !== prevSnap) {
      const newStrict = (next.scan.opportunities || []).filter(
        (o) => o.tier === 'STRICT' && !prevStrictIds.has(o.itemId)
      );
      if (newStrict.length > 0) {
        playSnipePing();
        showToast(`🎯 ${newStrict.length} new TSM Snipes spotted!`);
      }
    }
  } catch {
    dotEl.className = 'live-dot offline';
  }
}

async function initConnection() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (res.ok) {
      appState = await res.json();
      renderAll();
      updateTimers();
      if (appState.mode === 'cloudflare') {
        setInterval(pollCloudflareState, appState.pollIntervalMs || 30_000);
        return;
      }
    }
  } catch {}

  const es = new EventSource('/api/stream');

  es.addEventListener('open', () => {
    dotEl.className = appState?.scanning ? 'live-dot scanning' : 'live-dot connected';
  });

  es.addEventListener('state', (ev) => {
    appState = JSON.parse(ev.data);
    renderAll();
    updateTimers();
  });

  es.addEventListener('progress', (ev) => {
    const p = JSON.parse(ev.data);
    if (!appState) appState = {};
    appState.scanning = p.scanning;
    appState.progress = p.progress;
    renderAll();
    updateTimers();
  });

  es.addEventListener('heartbeat', (ev) => {
    const h = JSON.parse(ev.data);
    if (!appState) return;
    appState.lastError = null;
    appState.lastCheckedAt = h.lastCheckedAt;
    appState.nextCheckAt = h.nextCheckAt;
    renderAll();
    updateTimers();
  });

  es.addEventListener('scan_complete', (ev) => {
    const next = JSON.parse(ev.data);
    appState = next;
    renderAll();
    updateTimers();
    if (next.freshSnipesCount > 0) {
      playSnipePing();
      showToast(`🎯 ${next.freshSnipesCount} new TSM Snipes spotted!`);
    }
  });

  es.addEventListener('scan_error', (ev) => {
    const err = JSON.parse(ev.data);
    if (!appState) appState = {};
    appState.lastError = err.error;
    appState.lastCheckedAt = err.lastCheckedAt;
    appState.nextCheckAt = err.nextCheckAt;
    renderAll();
    updateTimers();
  });

  es.onerror = () => {
    dotEl.className = 'live-dot offline';
  };
}

initConnection();
setInterval(updateTimers, 1000);
