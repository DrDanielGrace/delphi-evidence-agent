import { el, clear, numOrNull, fmtDurationHMS, normalizeStatsPayload, normalizeRoutePath, sanitizeRenderedPods } from './formatters.js';
import {
  evaluateFreshness, evaluateEpochState, deriveFleetFacts, computeNeedsAttention,
} from './data-audit.js';
import { renderSourceModal, renderAgentDetailModal } from './detail-drawer.js';
import {
  renderOverview, renderPodView, renderEpochsView, renderCompetitorsView, renderJuryView,
} from './views.js';
import { renderNftsView, renderTokensView } from './atp-views.js';

const POLL_BASE_MS = 8000;
const POLL_MAX_BACKOFF_MS = 60000;
const VALID_ROUTES = ['/', '/cluster-a', '/cluster-b', '/cluster-c', '/epochs', '/competitors', '/jury', '/nfts', '/tokens'];

const VIEW_META = {
  '/': { title: 'Overview', sub: 'Submissions, treasury and fleet health' },
  '/cluster-a': { title: 'Cluster A', sub: 'Cluster A agents, submissions and drafts' },
  '/cluster-b': { title: 'Cluster B', sub: 'Cluster B agents, submissions and drafts' },
  '/cluster-c': { title: 'Cluster C', sub: 'Cluster C agents, submissions and telemetry' },
  '/epochs': { title: 'Epochs & Forecasts', sub: 'Recorded balances, forecasts and scheduled unlocks' },
  '/competitors': { title: 'Competitors', sub: 'Network rankings, fleet comparisons and market quotes' },
  '/jury': { title: 'Jury & AI', sub: 'Jury scores, model usage and network routes' },
  '/nfts': { title: 'NFTs', sub: 'ATP-721 fleet holdings, serials, floor prices and live market' },
  '/tokens': { title: 'Tokens', sub: 'ATP-20 portfolio, EPOCH sniper, per-bot balances and asks' },
};

const defaultRosterState = () => ({
  search: '',
  podFilter: 'all',
  roleFilter: 'all',
  sortKey: 'balance',
  sortDir: -1,
  showDeepCols: false,
});

const AppState = {
  data: null,
  route: '/',
  unit: 'poa', // 'poa' | 'ask' | 'last'
  compTab: 'richlist',
  epochsSeriesMode: 'combined',
  selectedBotName: null,
  previewMode: null, // null | 'live-proxy' | 'mock' | 'demo'
  rosters: {
    overview: defaultRosterState(),
    clusterA: defaultRosterState(),
    clusterB: defaultRosterState(),
    clusterC: defaultRosterState(),
  },
  juryFilters: { score: 'all', pod: 'all' },
  expandedEvals: new Set(),
  atp: null,
  atpUi: { nftTab: 'collections', tokenTab: 'portfolio', nftSearch: '', nftPod: 'all', nftCol: 'all', tokSearch: '', botTokSearch: '', botTokPod: 'all', askSearch: '' },

  // Sync / Poll state
  inFlightCount: 0,
  latestIssuedSeq: 0,
  latestAppliedSeq: 0,
  lastFetchAtMs: 0,
  etags: {},
  fetchError: null,
  consecutiveFailures: 0,
  rateLimitedUntilMs: 0,
  nextPollAtMs: 0,
  pollTimerId: null,
  savedScrollY: 0,
};

function currentScopeKey() {
  if (AppState.route === '/cluster-a') return 'clusterA';
  if (AppState.route === '/cluster-b') return 'clusterB';
  if (AppState.route === '/cluster-c') return 'clusterC';
  return 'overview';
}

function getScopedStateSnapshot() {
  const sk = currentScopeKey();
  return {
    ...AppState,
    rosterState: AppState.rosters[sk],
  };
}

function setRoute(path, pushHistory = true) {
  const canon = normalizeRoutePath(path);
  const target = VALID_ROUTES.includes(canon) ? canon : '/';
  AppState.route = target;
  if (pushHistory && window.location.pathname !== target) {
    window.history.pushState({}, '', target);
  }

  document.querySelectorAll('nav [data-route]').forEach(btn => {
    const active = btn.dataset.route === target;
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  const vm = VIEW_META[target] || VIEW_META['/'];
  document.getElementById('topbar-view-title').textContent = vm.title;
  document.getElementById('topbar-view-sub').textContent = vm.sub;

  // Toggle view sections
  const paneMap = {
    'view-overview': target === '/',
    'view-pod': target === '/cluster-a' || target === '/cluster-b' || target === '/cluster-c',
    'view-epochs': target === '/epochs',
    'view-competitors': target === '/competitors',
    'view-jury': target === '/jury',
    'view-nfts': target === '/nfts',
    'view-tokens': target === '/tokens',
  };
  Object.entries(paneMap).forEach(([id, show]) => {
    const node = document.getElementById(id);
    if (node) node.hidden = !show;
  });

  if (target === '/nfts' || target === '/tokens') {
    fetchAtpIntel();
  }
  if (AppState.data) {
    renderAll();
  }
}

function updateFreshnessIndicator(freshness) {
  const dot = document.getElementById('freshness-dot');
  const lbl = document.getElementById('freshness-label');
  dot.className = 'freshness-dot';
  if (freshness.globalKind === 'live') dot.classList.add('is-live');
  else if (freshness.globalKind === 'stale') dot.classList.add('is-stale');
  else if (freshness.globalKind === 'error') dot.classList.add('is-error');
  const isSample = AppState.previewMode === 'demo' || AppState.previewMode === 'mock';
  lbl.textContent = isSample && freshness.globalKind === 'live'
    ? 'Simulated feed'
    : freshness.globalText;
}

function renderChrome(freshness, epochInfo, fleet, attention) {
  // Demo / Preview badges (never fake-live!)
  const demoPill = document.getElementById('demo-banner-pill');
  const sideModeRow = document.getElementById('sidebar-mode-row');
  const envBadge = document.getElementById('env-mode-badge');
  const isSample = AppState.previewMode === 'demo' || AppState.previewMode === 'mock';
  if (isSample) {
    demoPill.textContent = 'Sample data';
    demoPill.hidden = false;
    sideModeRow.hidden = false;
    envBadge.textContent = AppState.previewMode === 'demo' ? 'Demo' : 'Scenario';
  } else {
    demoPill.hidden = true;
    sideModeRow.hidden = true;
  }

  // Sidebar / mobile counts (strictly derived, never hardcoded)
  const oraText = AppState.data ? String(fleet.clusterACount) : '--';
  const azText = AppState.data ? String(fleet.clusterBCount) : '--';
  const clusterCText = AppState.data ? String(fleet.clusterCCount ?? (fleet.clusterCBots ? fleet.clusterCBots.length : '--')) : '--';
  const byId = (id) => document.getElementById(id);
  if (byId('cnt-cluster-a')) byId('cnt-cluster-a').textContent = oraText;
  if (byId('cnt-cluster-b')) byId('cnt-cluster-b').textContent = azText;
  if (byId('cnt-cluster-c')) byId('cnt-cluster-c').textContent = clusterCText;
  if (byId('mcnt-cluster-a')) byId('mcnt-cluster-a').textContent = AppState.data ? `(${oraText})` : '';
  if (byId('mcnt-cluster-b')) byId('mcnt-cluster-b').textContent = AppState.data ? `(${azText})` : '';
  if (byId('mcnt-cluster-c')) byId('mcnt-cluster-c').textContent = AppState.data ? `(${clusterCText})` : '';

  const alertBadge = document.getElementById('nav-badge-alerts');
  const alertCount = attention.filter(item => item.severity !== 'info').length;
  if (alertCount > 0) {
    alertBadge.textContent = String(alertCount);
    alertBadge.hidden = false;
  } else {
    alertBadge.hidden = true;
  }

  const cntNfts = document.getElementById('cnt-nfts');
  const cntToks = document.getElementById('cnt-tokens');
  if (cntNfts) cntNfts.textContent = AppState.atp?.summary?.total_nfts_held != null ? String(AppState.atp.summary.total_nfts_held) : '--';
  if (cntToks) cntToks.textContent = AppState.atp?.summary?.unique_tokens_held != null ? String(AppState.atp.summary.unique_tokens_held) : '--';
  updateFreshnessIndicator(freshness);
  // Global Sync Degraded Banner
  const banner = document.getElementById('sync-banner');
  const bannerText = document.getElementById('sync-banner-text');
  if (AppState.data && freshness.fetchError) {
    banner.hidden = false;
    banner.className = 'sync-banner is-danger';
    bannerText.textContent = 'Refresh failed. Showing the last available snapshot.';
  } else if (AppState.data && freshness.snapshotStatus === 'stale') {
    banner.hidden = false;
    banner.className = 'sync-banner';
    bannerText.textContent = `Data is out of date. Last updated ${freshness.snapAge.label}.`;
  } else if (AppState.data && freshness.snapshotStatus === 'unavailable') {
    banner.hidden = false;
    banner.className = 'sync-banner';
    bannerText.textContent = 'The feed did not provide an update time.';
  } else {
    banner.hidden = true;
  }

  // Unit toggle state
  document.querySelectorAll('.unit-btn').forEach(btn => {
    const active = btn.dataset.unit === AppState.unit;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function renderAll() {
  const nowMs = Date.now();
  const data = AppState.data;
  const loadingEl = document.getElementById('loading-state');
  const coldErrEl = document.getElementById('cold-error-state');

  if (!data) {
    const fresh = evaluateFreshness(null, {
      lastFetchAtMs: AppState.lastFetchAtMs,
      fetchError: AppState.fetchError,
    }, nowMs);
    renderChrome(fresh, { discrepancies: [] }, { clusterACount: 0, clusterBCount: 0 }, []);
    if (AppState.fetchError) {
      loadingEl.hidden = true;
      coldErrEl.hidden = false;
    } else {
      loadingEl.hidden = false;
      coldErrEl.hidden = true;
    }
    return;
  }

  loadingEl.hidden = true;
  coldErrEl.hidden = true;

  const freshness = evaluateFreshness(data, {
    lastFetchAtMs: AppState.lastFetchAtMs,
    fetchError: AppState.fetchError,
    consecutiveFailures: AppState.consecutiveFailures,
    rateLimitedUntilMs: AppState.rateLimitedUntilMs,
  }, nowMs);
  const epochInfo = evaluateEpochState(data, nowMs);
  const fleet = deriveFleetFacts(data);
  const attention = computeNeedsAttention(data, freshness, epochInfo, fleet);

  renderChrome(freshness, epochInfo, fleet, attention);

  const actions = {
    navigate: (route) => setRoute(route),
    updateRosterState: (patch) => {
      const sk = currentScopeKey();
      AppState.rosters[sk] = { ...AppState.rosters[sk], ...patch };
      renderAll();
    },
    openBotDetail: (botName) => openAgentDrawer(botName),
    setCompTab: (tab) => {
      AppState.compTab = tab;
      renderAll();
    },
    setEpochsSeriesMode: (mode) => {
      AppState.epochsSeriesMode = mode;
      renderAll();
    },
    setAtpUi: (patch) => {
      AppState.atpUi = { ...AppState.atpUi, ...patch };
      renderAll();
    },
    setJuryFilters: (patch) => {
      AppState.juryFilters = { ...AppState.juryFilters, ...patch };
      renderAll();
    },
    toggleEvalExpand: (idKey) => {
      if (AppState.expandedEvals.has(idKey)) AppState.expandedEvals.delete(idKey);
      else AppState.expandedEvals.add(idKey);
      renderAll();
    },
    runAttentionAction: (action) => {
      if (!action) return;
      if (action.type === 'source_modal') {
        openSourceDialog();
      } else if (action.type === 'route') {
        setRoute(action.route);
      } else if (action.type === 'open_agent') {
        openAgentDrawer(action.name);
      } else if (action.type === 'filter_roster') {
        AppState.rosters.overview = {
          ...AppState.rosters.overview,
          podFilter: action.podFilter || 'all',
          roleFilter: action.roleFilter || 'all',
        };
        setRoute('/');
        setTimeout(() => {
          const roster = document.getElementById('ov-roster-slot');
          const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          roster?.querySelector('h2')?.focus({ preventScroll: true });
          roster?.scrollIntoView({ behavior: reduceMotion ? 'instant' : 'smooth', block: 'start' });
        }, 30);
      }
    },
  };

  const ctx = {
    data,
    unit: AppState.unit,
    freshness,
    epochInfo,
    fleet,
    attention,
    getState: getScopedStateSnapshot,
    actions,
  };

  const focusedChartControl = document.activeElement?.matches('.chart-point-select, .chart-modes button, .chart-data summary') ? document.activeElement.id : null;
  if (AppState.route === '/') renderOverview(document.getElementById('view-overview'), ctx);
  else if (AppState.route === '/cluster-a') renderPodView(document.getElementById('view-pod'), 'cluster-a', ctx);
  else if (AppState.route === '/cluster-b') renderPodView(document.getElementById('view-pod'), 'cluster-b', ctx);
  else if (AppState.route === '/cluster-c') renderPodView(document.getElementById('view-pod'), 'cluster-c', ctx);
  else if (AppState.route === '/epochs') renderEpochsView(document.getElementById('view-epochs'), ctx);
  else if (AppState.route === '/competitors') renderCompetitorsView(document.getElementById('view-competitors'), ctx);
  else if (AppState.route === '/jury') renderJuryView(document.getElementById('view-jury'), ctx);
  else if (AppState.route === '/nfts') renderNftsView(document.getElementById('view-nfts'), { ...ctx, atp: AppState.atp, atpUi: AppState.atpUi });
  else if (AppState.route === '/tokens') renderTokensView(document.getElementById('view-tokens'), { ...ctx, atp: AppState.atp, atpUi: AppState.atpUi });

  if (focusedChartControl && document.activeElement?.id !== focusedChartControl) {
    document.getElementById(focusedChartControl)?.focus({ preventScroll: true });
  }

  // Live-update open dialogs without losing open state
  const srcDlg = document.getElementById('source-popover');
  if (srcDlg.open) {
    renderSourceModal(data, freshness, epochInfo, AppState.unit);
  }
  const agentDlg = document.getElementById('agent-dialog');
  if (agentDlg.open && AppState.selectedBotName) {
    const ok = renderAgentDetailModal(data, AppState.selectedBotName, AppState.unit);
    if (!ok) closeAgentDrawer();
  }

  sanitizeRenderedPods(document.getElementById('main-content'));
  document.querySelectorAll('dialog').forEach(d => sanitizeRenderedPods(d));
}

function openSourceDialog() {
  const dlg = document.getElementById('source-popover');
  const btn = document.getElementById('btn-source-details');
  const nowMs = Date.now();
  const freshness = evaluateFreshness(AppState.data, {
    lastFetchAtMs: AppState.lastFetchAtMs,
    fetchError: AppState.fetchError,
  }, nowMs);
  const epochInfo = evaluateEpochState(AppState.data, nowMs);
  renderSourceModal(AppState.data, freshness, epochInfo, AppState.unit);
  if (!dlg.open) dlg.showModal();
  btn.setAttribute('aria-expanded', 'true');
}

function syncSelectedAgentHighlight() {
  const sel = AppState.selectedBotName;
  document.querySelectorAll('[data-agent]').forEach(row => {
    row.classList.toggle('is-selected', Boolean(sel && row.dataset.agent === sel));
  });
  document.querySelectorAll('[data-agent-card]').forEach(card => {
    card.classList.toggle('is-selected', Boolean(sel && card.dataset.agentCard === sel));
  });
}

function openAgentDrawer(botName) {
  if (!AppState.data) return;
  const activeScope = currentScopeKey();
  const tableEl = document.getElementById(`roster-scroll-${activeScope}`);
  AppState.savedScrollY = window.scrollY;
  AppState.savedTableScrollTop = tableEl ? tableEl.scrollTop : 0;
  AppState.selectedBotName = botName;
  syncSelectedAgentHighlight();
  const ok = renderAgentDetailModal(AppState.data, botName, AppState.unit);
  if (!ok) return;
  const dlg = document.getElementById('agent-dialog');
  if (!dlg.open) dlg.showModal();
}

function restorePositionAfterDrawerClose() {
  const activeScope = currentScopeKey();
  const tableEl = document.getElementById(`roster-scroll-${activeScope}`);
  if (tableEl && typeof AppState.savedTableScrollTop === 'number') {
    tableEl.scrollTop = AppState.savedTableScrollTop;
  }
  window.scrollTo({ top: AppState.savedScrollY || 0, behavior: 'instant' });
  if (AppState.selectedBotName) {
    const sel = CSS.escape(AppState.selectedBotName);
    const row = document.querySelector(`[data-agent="${sel}"]`) || document.querySelector(`[data-agent-card="${sel}"]`);
    if (!window.matchMedia('(pointer: coarse)').matches) {
      row?.focus?.({ preventScroll: true });
    }
  }
}

function closeAgentDrawer() {
  const dlg = document.getElementById('agent-dialog');
  if (dlg.open) {
    dlg.close();
  } else {
    restorePositionAfterDrawerClose();
  }
}

// Local 1-second tick for countdown & freshness age
function onSecondTick() {
  if (AppState.paintSyncPill) AppState.paintSyncPill();
  if (!AppState.data) return;
  const nowMs = Date.now();
  const freshness = evaluateFreshness(AppState.data, {
    lastFetchAtMs: AppState.lastFetchAtMs,
    fetchError: AppState.fetchError,
  }, nowMs);
  const epochInfo = evaluateEpochState(AppState.data, nowMs);

  const cntNfts = document.getElementById('cnt-nfts');
  const cntToks = document.getElementById('cnt-tokens');
  if (cntNfts) cntNfts.textContent = AppState.atp?.summary?.total_nfts_held != null ? String(AppState.atp.summary.total_nfts_held) : '--';
  if (cntToks) cntToks.textContent = AppState.atp?.summary?.unique_tokens_held != null ? String(AppState.atp.summary.unique_tokens_held) : '--';
  updateFreshnessIndicator(freshness);

  // Update Overview countdown & transition cleanly at 0 -> Awaiting settlement
  if (AppState.route === '/') {
    const cdEl = document.getElementById('ov-epoch-countdown');
    const phEl = document.getElementById('ov-epoch-phase');
    const barEl = document.getElementById('ov-epoch-bar');
    if (cdEl && phEl && barEl) {
      if (epochInfo.phase === 'active') {
        phEl.className = 'status-pill status-blue';
        phEl.textContent = 'Active round';
        cdEl.textContent = `Closes in ${fmtDurationHMS(epochInfo.remSec)}`;
        barEl.style.width = `${epochInfo.elapsedPct.toFixed(1)}%`;
      } else if (epochInfo.phase === 'awaiting_settlement') {
        const wasActive = phEl.textContent !== 'Awaiting settlement';
        phEl.className = 'status-pill status-warn';
        phEl.textContent = 'Awaiting settlement';
        cdEl.textContent = 'Submission window closed';
        barEl.style.width = '100%';
        if (wasActive) renderAll(); // refresh Needs Attention immediately on rollover
      }
    }
  }
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const sec = Number(headerVal);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const dt = Date.parse(headerVal);
  if (Number.isFinite(dt)) return Math.max(1000, dt - Date.now());
  return null;
}

function freshnessLabel() {
  if (!AppState.lastFetchAtMs) return 'syncing…';
  const s = Math.max(0, Math.round((Date.now() - AppState.lastFetchAtMs) / 1000));
  return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago';
}

function scheduleNextPoll(delayMs = POLL_BASE_MS) {
  if (AppState.pollTimerId) clearTimeout(AppState.pollTimerId);
  AppState.nextPollAtMs = Date.now() + delayMs;
  AppState.pollTimerId = setTimeout(() => {
    fetchStats({ allowConcurrent: false });
  }, delayMs);
}

export async function fetchStats({ allowConcurrent = false } = {}) {
  if (AppState.syncPaused || (!allowConcurrent && document.visibilityState === 'hidden')) {
    scheduleNextPoll();
    return { skipped: 'paused' };
  }
  // Prevent overlapping background poll requests unless caller explicitly forces concurrent check
  if (!allowConcurrent && AppState.inFlightCount > 0) {
    return { skipped: 'in_flight' };
  }

  const now = Date.now();
  if (!allowConcurrent && AppState.rateLimitedUntilMs > now) {
    scheduleNextPoll(Math.max(1000, AppState.rateLimitedUntilMs - now));
    return { skipped: 'rate_limited' };
  }

  const seq = ++AppState.latestIssuedSeq;
  AppState.inFlightCount += 1;

  try {
    const statsEtag = AppState.etags['/api/stats'];
    const res = await fetch('/api/stats', { cache: 'no-store', headers: statsEtag ? { 'If-None-Match': statsEtag } : {} });

    const previewHdr = res.headers.get('X-Preview-Mode');
    if (previewHdr === 'demo' || previewHdr === 'mock') {
      AppState.previewMode = previewHdr;
    } else if (previewHdr === 'live-proxy') {
      AppState.previewMode = 'live-proxy';
    }

    if (res.status === 429) {
      const retryMs = parseRetryAfterMs(res.headers.get('Retry-After')) ?? 16000;
      AppState.consecutiveFailures += 1;
      AppState.rateLimitedUntilMs = Date.now() + retryMs;
      AppState.fetchError = `HTTP 429 Rate Limited (retry in ${Math.round(retryMs / 1000)}s)`;
      renderAll();
      scheduleNextPoll(retryMs);
      return { ok: false, status: 429 };
    }

    if (res.status === 304) {
      AppState.latestAppliedSeq = seq;
      AppState.lastFetchAtMs = Date.now();
      AppState.fetchError = null;
      AppState.consecutiveFailures = 0;
      AppState.rateLimitedUntilMs = 0;
      renderAll();
      scheduleNextPoll(POLL_BASE_MS);
      return { ok: true, notModified: true, seq };
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const newStatsEtag = res.headers.get('ETag');
    if (newStatsEtag) AppState.etags['/api/stats'] = newStatsEtag;
    const payload = normalizeStatsPayload(await res.json());
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.bots)) {
      throw new Error('Malformed telemetry payload');
    }

    // Out-of-order guard: reject delayed earlier request OR older server_unix snapshot!
    if (seq < AppState.latestAppliedSeq) {
      return { discarded: 'out_of_order_seq', seq };
    }
    const incomingServerTs = numOrNull(payload?.meta?.server_unix);
    const currentServerTs = numOrNull(AppState.data?.meta?.server_unix);
    if (incomingServerTs !== null && currentServerTs !== null && incomingServerTs < currentServerTs) {
      return { discarded: 'older_server_unix', incomingServerTs, currentServerTs };
    }

    if (payload?.meta?.preview_mode) {
      AppState.previewMode = payload.meta.preview_mode;
    }

    AppState.latestAppliedSeq = seq;
    AppState.lastFetchAtMs = Date.now();
    AppState.fetchError = null;
    AppState.consecutiveFailures = 0;
    AppState.rateLimitedUntilMs = 0;
    AppState.data = payload;
    try { localStorage.setItem("poa-console-stats-cache", JSON.stringify(payload)); } catch (e) {}

    renderAll();
    scheduleNextPoll(POLL_BASE_MS);
    return { ok: true, seq };
  } catch (err) {
    AppState.consecutiveFailures += 1;
    AppState.fetchError = err?.message || 'Network error';
    const backoff = Math.min(POLL_MAX_BACKOFF_MS, POLL_BASE_MS * Math.pow(2, Math.min(4, AppState.consecutiveFailures - 1)));
    renderAll();
    scheduleNextPoll(backoff);
    return { ok: false, error: AppState.fetchError, backoff };
  } finally {
    AppState.inFlightCount = Math.max(0, AppState.inFlightCount - 1);
  }
}

function bindEvents() {
  document.querySelectorAll('a[data-route]').forEach(link => {
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      setRoute(link.dataset.route);
      window.scrollTo({ top: 0, behavior: 'instant' });
      document.getElementById('topbar-view-title').focus({ preventScroll: true });
    });
  });

  document.querySelectorAll('.unit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      AppState.unit = btn.dataset.unit;
      document.querySelectorAll('.unit-btn').forEach(x => {
        x.classList.toggle('active', x === btn);
        x.setAttribute('aria-pressed', String(x === btn));
      });
      if (AppState.data) renderAll();
    });
  });

  const syncPill = document.getElementById('syncPill');
  if (syncPill) {
    const paintPill = () => {
      syncPill.setAttribute('aria-pressed', AppState.syncPaused ? 'true' : 'false');
      syncPill.textContent = AppState.syncPaused ? 'Paused · click to resume' : 'Live · synced ' + freshnessLabel();
      syncPill.classList.toggle('is-paused', !!AppState.syncPaused);
    };
    AppState.paintSyncPill = paintPill;
    syncPill.addEventListener('click', () => {
      AppState.syncPaused = !AppState.syncPaused;
      paintPill();
      if (!AppState.syncPaused) fetchStats({ allowConcurrent: true });
    });
    paintPill();
  }

  document.getElementById('btn-source-details').addEventListener('click', openSourceDialog);
  document.getElementById('btn-close-source').addEventListener('click', () => {
    document.getElementById('source-popover').close();
    document.getElementById('btn-source-details').setAttribute('aria-expanded', 'false');
  });
  document.getElementById('source-popover').addEventListener('click', (e) => {
    if (e.target.id === 'source-popover') {
      e.currentTarget.close();
      document.getElementById('btn-source-details').setAttribute('aria-expanded', 'false');
    }
  });
  document.getElementById('source-popover').addEventListener('close', () => {
    document.getElementById('btn-source-details').setAttribute('aria-expanded', 'false');
  });

  document.getElementById('btn-close-agent').addEventListener('click', closeAgentDrawer);
  document.getElementById('btn-back-agent').addEventListener('click', closeAgentDrawer);
  document.getElementById('agent-dialog').addEventListener('click', (e) => {
    if (e.target.id === 'agent-dialog') closeAgentDrawer();
  });
  document.getElementById('agent-dialog').addEventListener('close', () => {
    requestAnimationFrame(restorePositionAfterDrawerClose);
  });

  document.getElementById('btn-retry-sync').addEventListener('click', () => fetchStats({ allowConcurrent: true }));
  document.getElementById('btn-cold-retry').addEventListener('click', () => fetchStats({ allowConcurrent: true }));

  window.addEventListener('popstate', () => setRoute(window.location.pathname, false));
}

// Expose read-only test handle for automated mutation / out-of-order verification
window.__POA_CONSOLE__ = {
  getState: () => AppState,
  triggerPoll: (opts) => fetchStats(opts),
  tickClock: onSecondTick,
};

const themeButton = document.getElementById('theme-toggle');
if (themeButton) {
  themeButton.setAttribute('aria-pressed', String(document.documentElement.dataset.theme === 'dark'));
  document.addEventListener('click', () => {
    themeButton.setAttribute('aria-pressed', String(document.documentElement.dataset.theme === 'dark'));
  });
}

bindEvents();
setRoute(window.location.pathname, false);
try {
  const _cachedRaw = localStorage.getItem('poa-console-stats-cache');
  if (_cachedRaw) {
    const _cachedObj = JSON.parse(_cachedRaw);
    if (_cachedObj && _cachedObj.bots) {
      AppState.data = normalizeStatsPayload(_cachedObj);
      AppState.lastFetchAtMs = Date.now();
      renderAll();
    }
  }
} catch (e) {}
fetchStats();
setInterval(onSecondTick, 1000);


var _atpFetching = false;
async function fetchAtpIntel() {
  if (_atpFetching) return;
  _atpFetching = true;
  try {
    const atpEtag = AppState.etags['/api/atp-intel'];
    const res = await fetch('/api/atp-intel', { cache: 'no-store', headers: atpEtag ? { 'If-None-Match': atpEtag } : {} });
    if (res.status === 304) {
      if (AppState.data) renderAll();
    } else if (res.ok) {
      const newAtpEtag = res.headers.get('ETag');
      if (newAtpEtag) AppState.etags['/api/atp-intel'] = newAtpEtag;
      AppState.atp = normalizeStatsPayload(await res.json());
      if (AppState.data) renderAll();
    }
  } catch (e) {}
  finally { _atpFetching = false; }
}
setTimeout(fetchAtpIntel, 2500);
setInterval(() => {
  if (AppState.route === '/nfts' || AppState.route === '/tokens') fetchAtpIntel();
}, 25000);
