// ——— Stato UI ———
let appState = null;
let activeArch = 'ALL';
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

// ——— Utilità ———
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
  if (sec < 60) return `${sec}s fa`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s fa`;
  const hrs = Math.floor(min / 60);
  return `${hrs}h ${min % 60}m fa`;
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
  }, 2200);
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

// ——— Elementi DOM ———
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

const fSearch = document.getElementById('f-search');
const fMaxCost = document.getElementById('f-max-cost');
const fMinProfit = document.getElementById('f-min-profit');
const fSort = document.getElementById('f-sort');
const fLiquidOnly = document.getElementById('f-liquid-only');
const fHideDone = document.getElementById('f-hide-done');
const btnResetDone = document.getElementById('btn-reset-done');

// ——— Render card singola ———
function renderLadder(opp) {
  const auctions = opp.auctions || [];
  const cut = opp.buyCutoffIndex ?? 0;
  const parts = [];

  auctions.forEach((a, i) => {
    if (i === cut && cut > 0 && i < auctions.length) {
      parts.push(`<span class="gap-divider">▲ GAP +${opp.stepJumpPct.toFixed(0)}% ▲</span>`);
    }
    const cls = i < cut ? 'pill pill-buy' : i === cut ? 'pill pill-wall' : 'pill';
    const tag = i < cut ? 'COMPRA · ' : i === cut ? 'MURO X · ' : '';
    parts.push(
      `<span class="${cls}" title="${tag}${formatCopper(a.price)} × ${a.quantity}">${formatCopper(a.price)}<em>×${a.quantity}</em></span>`
    );
  });

  if (opp.totalListings > auctions.length) {
    parts.push(`<span class="pill">… +${opp.totalListings - auctions.length} altri listini</span>`);
  }

  return `
    <div class="ladder-wrap">
      <div class="ladder-header">
        <span>Order Book live (${opp.totalListings} listini · ${opp.totalQty} unità) — rosa = lotto da comprare · dopo il GAP = muro mercato</span>
        <span>Mediana recente: <strong>${formatCopper(opp.recentMedian)}</strong></span>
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
  const fallbackIcon = `https://wow.zamimg.com/images/wow/icons/large/inv_misc_questionmark.jpg`;
  const iconTag = opp.icon
    ? `<img class="item-icon" src="${escapeHtml(opp.icon)}" alt="" loading="lazy" onerror="if(!this.dataset.fb){this.dataset.fb='1';this.src='${fallbackIcon}'}else{this.style.visibility='hidden'}" />`
    : `<img class="item-icon" src="${fallbackIcon}" alt="" loading="lazy" />`;

  const archPrefix = opp.archetype === 'SNIPE' ? '🎯 ' : opp.archetype === 'RESET' ? '⚡ ' : '📉 ';
  const newBadge = opp.isNew
    ? `<span class="badge badge-new">NUOVO</span>`
    : opp.priceDropped
      ? `<span class="badge badge-new">RIBASSO −${formatCopper(opp.prevMinBuyout - opp.minBuyout)}</span>`
      : '';

  const reasonsHtml = (opp.reasons || [])
    .map((r) => `<p class="reason">• ${escapeHtml(r)}</p>`)
    .join('');
  const warningsHtml = (opp.warnings || [])
    .map((w) => `<p class="warning">⚠ ${escapeHtml(w)}</p>`)
    .join('');

  const sb = opp.scoreBreakdown || { anomaly: 0, confirmation: 0, profit: 0, liquidity: 0 };

  return `
    <article class="card arch-${opp.archetype}${done ? ' is-done' : ''}" data-item-id="${opp.itemId}">
      <div class="card-head">
        ${iconTag}
        <div class="item-title-block">
          <div class="item-title-row">
            <span class="item-name q${q}">${escapeHtml(opp.name)}</span>
            <span class="badge badge-${opp.archetype}">${archPrefix}${escapeHtml(opp.archetypeLabel)}</span>
            ${newBadge}
            <span class="badge badge-cat liq-${opp.liquidityTier}">${escapeHtml(opp.categoryLabel)}</span>
          </div>
          <div class="item-sub">
            ID #${opp.itemId} · Quota sottocosto: ${opp.undercutSharePct}% del book · Sconto vs mediana: −${opp.medianDiscountPct}%
          </div>
        </div>
        <div class="score-box" title="Breakdown Score 0-100: Anomalia Book /35, Conferma Mediana /20, Profitto&ROI /25, Liquidità /20">
          <div class="score-num">${opp.score}<small>/100</small></div>
          <div class="score-bars">
            <span>Gap ${sb.anomaly}/35</span>
            <span>Med ${sb.confirmation}/20</span>
            <span>€ ${sb.profit}/25</span>
            <span>Liq ${sb.liquidity}/20</span>
          </div>
        </div>
      </div>

      <div class="metrics-row">
        <div class="metric">
          <span class="metric-label">Compra subito</span>
          <span class="metric-val">${opp.buyUnits}× da ${formatCopper(opp.minBuyout)}</span>
          <span class="metric-sub">Costo lotto: ${formatCopper(opp.buyCost)} (${opp.buyListings} list.)</span>
        </div>
        <div class="metric">
          <span class="metric-label">Muro mercato (X)</span>
          <span class="metric-val">${formatCopper(opp.wallPrice)}</span>
          <span class="metric-sub">Salto +${opp.stepJumpPct}% · ${opp.wallUnits} unità</span>
        </div>
        <div class="metric">
          <span class="metric-label">Rivendi a (sicuro)</span>
          <span class="metric-val">${formatCopper(opp.safeExit)}</span>
          <span class="metric-sub">min(Muro, Mediana) −1%</span>
        </div>
        <div class="metric">
          <span class="metric-label">Guadagno netto lotto</span>
          <span class="metric-val profit">+${formatCopper(opp.netProfitBatch)}</span>
          <span class="metric-sub">×1 unità: +${formatCopper(opp.netProfitUnit)} (netto 5%)</span>
        </div>
        <div class="metric">
          <span class="metric-label">ROI netto</span>
          <span class="metric-val profit">+${opp.roiPct}%</span>
          <span class="metric-sub">su capitale investito</span>
        </div>
      </div>

      ${renderLadder(opp)}

      <div class="evidence">
        ${reasonsHtml}
        ${warningsHtml}
      </div>

      <div class="card-actions">
        <button type="button" class="btn btn-primary btn-sm" data-copy="${escapeHtml(opp.name)}">
          📋 Copia nome per AH
        </button>
        <button type="button" class="btn btn-ghost btn-sm" data-toggle-done="${opp.itemId}" data-price="${opp.minBuyout}">
          ${done ? '↩ Ripristina' : '✓ Segna come preso'}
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

// ——— Render intero stato ———
function renderAll() {
  if (!appState) return;
  const scan = appState.scan;

  realmBadge.textContent = `${appState.region?.toUpperCase() || 'EUF'} · ${appState.realm || 'pve-alliance'}`;

  // Progress & scanning status
  btnScan.disabled = Boolean(appState.scanning);
  btnScan.textContent = appState.scanning ? '… Scansione' : '↻ Scansiona ora';
  dotEl.className = appState.scanning ? 'live-dot scanning' : 'live-dot connected';

  if (appState.scanning && appState.progress) {
    progressWrap.hidden = false;
    progressLabel.textContent = appState.progress.message || 'Scansione in corso…';
    if (appState.progress.total > 0) {
      const pct = Math.max(8, Math.round((appState.progress.done / appState.progress.total) * 100));
      progressBar.style.width = `${pct}%`;
    } else {
      progressBar.style.width = '20%';
    }
  } else {
    progressWrap.hidden = true;
  }

  // Error banner
  if (appState.lastError) {
    errorBanner.hidden = false;
    errorBanner.textContent = `⚠ Errore ultima scansione: ${appState.lastError}`;
  } else {
    errorBanner.hidden = true;
  }

  // History strip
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
    cardsRoot.innerHTML = `<div class="empty-state">Prima scansione live in corso… attendi qualche secondo.</div>`;
    return;
  }

  const all = scan.opportunities;

  // KPI
  const snipes = all.filter((o) => o.archetype === 'SNIPE');
  const resets = all.filter((o) => o.archetype === 'RESET');
  const bestProfit = [...all].sort((a, b) => b.netProfitBatch - a.netProfitBatch)[0];

  document.getElementById('kpi-snipes').textContent = String(snipes.length);
  document.getElementById('kpi-resets').textContent = String(resets.length);
  document.getElementById('kpi-top-profit').textContent = bestProfit
    ? `+${formatCopper(bestProfit.netProfitBatch)}`
    : '—';
  document.getElementById('kpi-top-name').textContent = bestProfit
    ? `${bestProfit.name} (+${bestProfit.roiPct}% ROI)`
    : 'Dopo 5% AH cut';
  document.getElementById('kpi-books').textContent = String(scan.stats?.inspectedBooks ?? all.length);
  document.getElementById('kpi-realm-total').textContent = `su ${(scan.stats?.totalInRealm ?? 0).toLocaleString('it-IT')} oggetti in asta`;

  document.getElementById('count-all').textContent = String(all.length);
  document.getElementById('count-snipe').textContent = String(snipes.length);
  document.getElementById('count-sr').textContent = String(snipes.length + resets.length);

  const doneCount = all.filter(isMarkedDone).length;
  document.getElementById('count-done').textContent = String(doneCount);
  btnResetDone.hidden = doneCount === 0;

  scanDurationEl.textContent = scan.durationMs
    ? `Ultima scansione: ${(scan.durationMs / 1000).toFixed(1)}s`
    : '';

  // Applica filtri
  const q = fSearch.value.trim().toLowerCase();
  const maxCostGold = Number(fMaxCost.value);
  const minProfitGold = Number(fMinProfit.value);
  const liquidOnly = fLiquidOnly.checked;
  const hideDone = fHideDone.checked;

  let filtered = all.filter((o) => {
    if (activeArch === 'SNIPE' && o.archetype !== 'SNIPE') return false;
    if (activeArch === 'SNIPE_RESET' && o.archetype === 'UNDER_MEDIAN') return false;
    if (q && !o.name.toLowerCase().includes(q) && !String(o.itemId).includes(q)) return false;
    if (maxCostGold > 0 && o.buyCost > maxCostGold * 10000) return false;
    if (minProfitGold > 0 && o.netProfitBatch < minProfitGold * 10000) return false;
    if (liquidOnly && (o.category === 'recipe' || o.category === 'equipment')) return false;
    if (hideDone && isMarkedDone(o)) return false;
    return true;
  });

  // Ordinamento
  const sortBy = fSort.value;
  filtered = [...filtered].sort((a, b) => {
    if (sortBy === 'gap') return b.stepJumpPct - a.stepJumpPct;
    if (sortBy === 'profit') return b.netProfitBatch - a.netProfitBatch;
    if (sortBy === 'roi') return b.roiPct - a.roiPct;
    if (sortBy === 'cost') return a.buyCost - b.buyCost;
    // default 'score'
    const rank = { SNIPE: 3, RESET: 2, UNDER_MEDIAN: 1 };
    if (rank[b.archetype] !== rank[a.archetype]) return rank[b.archetype] - rank[a.archetype];
    if (b.score !== a.score) return b.score - a.score;
    return b.netProfitBatch - a.netProfitBatch;
  });

  if (filtered.length === 0) {
    cardsRoot.innerHTML = `<div class="empty-state">Nessun oggetto corrisponde ai filtri attuali. Prova ad allargare budget, profitto minimo o tab archetipo.</div>`;
    return;
  }

  cardsRoot.innerHTML = filtered.map(renderCard).join('');
}

function updateTimers() {
  if (!appState) return;
  const snap = appState.scan?.snapshotAt;
  snapshotAgeEl.textContent = snap ? `Snapshot AH: ${formatAgo(snap)}` : 'Snapshot AH: —';
  nextCheckEl.textContent = appState.scanning
    ? 'Scansione live…'
    : `Prossimo check: ${formatCountdown(appState.nextCheckAt)}`;
}

// ——— Eventi UI ———
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    activeArch = tab.dataset.arch;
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
  showToast('Elementi presi ripristinati');
});

btnScan.addEventListener('click', async () => {
  try {
    await fetch('/api/scan?force=1', { method: 'POST' });
  } catch (err) {
    showToast('Errore avvio scansione');
  }
});

btnSound.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  btnSound.textContent = soundEnabled ? '🔔 Suono ON' : '🔕 Suono OFF';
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

cardsRoot.addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const name = copyBtn.dataset.copy;
    try {
      await navigator.clipboard.writeText(name);
      showToast(`Copiato: ${name}`);
    } catch {
      showToast('Copia non riuscita');
    }
    return;
  }

  const doneBtn = e.target.closest('[data-toggle-done]');
  if (doneBtn) {
    const id = Number(doneBtn.dataset.toggleDone);
    const price = Number(doneBtn.dataset.price);
    if (doneItems[id] === price) {
      delete doneItems[id];
      showToast('Ripristinato nella lista');
    } else {
      doneItems[id] = price;
      showToast('Segnato come preso');
    }
    saveDone();
    renderAll();
  }
});

// ——— Connessione SSE tempo reale ———
function connectStream() {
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
      showToast(`🎯 ${next.freshSnipesCount} nuovi Snipe rilevati!`);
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

connectStream();
setInterval(updateTimers, 1000);
