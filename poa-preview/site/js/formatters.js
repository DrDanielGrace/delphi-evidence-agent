// Strict display & formatting helpers. Never coerce null/undefined/NaN to zero.

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const ch of children.flat()) {
    if (ch == null || ch === false) continue;
    node.appendChild(typeof ch === 'string' || typeof ch === 'number'
      ? document.createTextNode(String(ch))
      : ch);
  }
  return node;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

export function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v));
}

export function numOrNull(v) {
  return isFiniteNum(v) ? Number(v) : null;
}

export function fmtCompactPOA(val, { signed = false, unit = 'POA' } = {}) {
  const n = numOrNull(val);
  if (n === null) return 'Unavailable';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : (signed && n >= 0 ? '+' : '');
  const suffix = unit ? ` ${unit}` : '';
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B${suffix}`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M${suffix}`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K${suffix}`;
  return `${sign}${abs.toFixed(2)}${suffix}`;
}

export function fmtExactPOA(val, { decimals = 2 } = {}) {
  const n = numOrNull(val);
  if (n === null) return 'Unavailable';
  return `${n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })} POA`;
}

export function fmtInt(val) {
  const n = numOrNull(val);
  if (n === null) return 'Unavailable';
  return Math.round(n).toLocaleString('en-US');
}

export function fmtPct(val, decimals = 1) {
  const n = numOrNull(val);
  if (n === null) return 'Unavailable';
  return `${n.toFixed(decimals)}%`;
}

export function getActiveQuote(data, unitMode) {
  const v = data?.valuation;
  if (!v) return { mode: unitMode, valid: false, usdPer1m: null, solPer1m: null, basisLabel: 'No valuation telemetry' };
  if (unitMode === 'ask') {
    const usd = numOrNull(v.best_ask_usd_per_1m);
    const sol = numOrNull(v.best_ask_sol_per_1m);
    const valid = usd !== null && usd > 0;
    return {
      mode: 'ask',
      valid,
      usdPer1m: valid ? usd : null,
      solPer1m: sol !== null && sol > 0 ? sol : null,
      basisLabel: valid ? `Best live ask ($${usd.toFixed(4)} / 1M POA)` : 'Best ask quote unavailable',
    };
  }
  if (unitMode === 'last') {
    const usd = numOrNull(v.last_trade_usd_per_1m);
    const sol = numOrNull(v.last_trade_sol_per_1m);
    const valid = usd !== null && usd > 0;
    return {
      mode: 'last',
      valid,
      usdPer1m: valid ? usd : null,
      solPer1m: sol !== null && sol > 0 ? sol : null,
      basisLabel: valid ? `Last historical fill ($${usd.toFixed(2)} / 1M POA)` : 'Last trade quote unavailable',
    };
  }
  return { mode: 'poa', valid: true, usdPer1m: null, solPer1m: null, basisLabel: 'Native POA units' };
}

export function fmtUSD(usdAmount, { compact = false } = {}) {
  const n = numOrNull(usdAmount);
  if (n === null) return 'Unavailable';
  if (compact && Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function convertToDisplayValue(poaAmount, data, unitMode, { signed = false } = {}) {
  const n = numOrNull(poaAmount);
  if (n === null) {
    return { primary: 'Unavailable', exactTitle: 'Value unavailable', secondary: 'Source field missing', usdAvailable: true };
  }
  const exact = fmtExactPOA(n);
  if (unitMode === 'poa') {
    return {
      primary: fmtCompactPOA(n, { signed }),
      exactTitle: exact,
      secondary: exact,
      usdAvailable: true,
    };
  }
  const quote = getActiveQuote(data, unitMode);
  if (!quote.valid) {
    return {
      primary: 'USD Unavailable',
      exactTitle: `${exact} (${quote.basisLabel})`,
      secondary: `${fmtCompactPOA(n, { signed })} · Quote missing`,
      usdAvailable: false,
    };
  }
  const usd = (n / 1e6) * quote.usdPer1m;
  const prefix = signed && usd >= 0 ? '+' : '';
  return {
    primary: prefix + fmtUSD(usd),
    exactTitle: `${prefix}$${usd.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })} USD (${exact} @ ${quote.basisLabel})`,
    secondary: `${fmtCompactPOA(n, { signed })} · ${quote.mode === 'ask' ? 'Ask' : 'Last'} est.`,
    usdAvailable: true,
  };
}

export function fmtUnixUTC(tsSec) {
  const ts = numOrNull(tsSec);
  if (ts === null || ts <= 0) return 'Source timestamp unavailable';
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return 'Source timestamp unavailable';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function fmtAgeFromTs(tsSec, nowMs = Date.now()) {
  const ts = numOrNull(tsSec);
  if (ts === null || ts <= 0) return { label: 'Source timestamp unavailable', ageSec: null };
  const ageSec = Math.max(0, Math.round(nowMs / 1000 - ts));
  if (ageSec < 60) return { label: `${ageSec}s ago`, ageSec };
  if (ageSec < 3600) return { label: `${Math.round(ageSec / 60)}m ago`, ageSec };
  if (ageSec < 86400) return { label: `${(ageSec / 3600).toFixed(1)}h ago`, ageSec };
  return { label: `${(ageSec / 86400).toFixed(1)}d ago`, ageSec };
}

export function fmtDurationHMS(remSeconds) {
  const s = Math.max(0, Math.floor(Number(remSeconds) || 0));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function cleanModelName(m) {
  if (!m) return 'Unavailable';
  return String(m).replace(/^models\//, '');
}

/* ==================== LEGACY API ADAPTER ====================
   The /api/stats and /api/atp-intel payloads still emit legacy pod keys and
   pod labels for backwards compatibility with external JSON consumers.
   This block is the ONLY place in the console where those legacy names
   appear: every other module works purely with canonical tokens
   (slugs 'cluster-a' | 'cluster-b' | 'cluster-c', labels 'Cluster A|B|C',
   payload keys 'clusterA|clusterB|clusterC'). */

const _POD_SLUGS = { oracle: 'cluster-a', azure: 'cluster-b', aws: 'cluster-c' };
const _POD_KEY_SUBS = { oracle: 'clusterA', azure: 'clusterB', aws: 'clusterC', contabo: 'clusterC' };
const _POD_WORD_RX = /\b(oracle|azure|aws|contabo)\b/i;
const _POD_WORD_RX_G = /\b(oracle|azure|aws|contabo)\b(\s*pod)?/gi;
const _POD_SHAPE_RX = /^\s*(oracle|azure|aws|contabo)(\s*pod)?\s*$/i;
const _POD_LABELS = { 'cluster-a': 'Cluster A', 'cluster-b': 'Cluster B', 'cluster-c': 'Cluster C' };
const _podSlugExtra = Object.create(null);

/* Canonical pod slug for any raw pod-ish string ('Oracle Pod' -> 'cluster-a').
   Unknown pods get the next free letter in order of appearance. */
export function podSlugFor(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return '';
  if (_POD_LABELS[s]) return s;
  const bare = s.replace(/\s*pod\s*$/i, '');
  if (_POD_SLUGS[bare]) return _POD_SLUGS[bare];
  const m = s.match(_POD_WORD_RX);
  if (m && _POD_SLUGS[m[1]]) return _POD_SLUGS[m[1]];
  if (_podSlugExtra[s]) return _podSlugExtra[s];
  const slug = 'cluster-' + String.fromCharCode(100 + Object.keys(_podSlugExtra).length);
  _podSlugExtra[s] = slug;
  return slug;
}

export function displayPodLabel(raw) {
  const slug = podSlugFor(raw);
  if (!slug) return 'Unknown Pod';
  if (_POD_LABELS[slug]) return _POD_LABELS[slug];
  return 'Cluster ' + slug.slice(8).toUpperCase();
}

/* route for a pod: /cluster-a, /cluster-b, /cluster-c */
export function podClusterRoute(raw) {
  return '/' + podSlugFor(raw);
}

/* Legacy route aliases -> canonical cluster routes (old bookmarks still work). */
const _ROUTE_ALIASES = { '/oracle': '/cluster-a', '/azure': '/cluster-b', '/aws': '/cluster-c' };
export function normalizeRoutePath(p) {
  return _ROUTE_ALIASES[p] || p;
}

/* Payload key rename: pod-shaped keys become slugs ONLY inside maps that are
   explicitly keyed by pod name ('pods', 'pod_summary'); everywhere else a bare
   pod key maps to the canonical camel token ('oracle' -> 'clusterA'). */
export function normalizePodKey(key, parentKey) {
  const s = String(key);
  if (_POD_SHAPE_RX.test(s)) {
    if (parentKey === 'pods' || parentKey === 'pod_summary') return podSlugFor(s);
    const bare = s.trim().toLowerCase().replace(/\s*pod\s*$/i, '');
    return _POD_KEY_SUBS[bare] || _POD_KEY_SUBS[s.toLowerCase()] || podSlugFor(s);
  }
  return s.replace(/oracle|azure|aws|contabo/gi, (m) => _POD_KEY_SUBS[m.toLowerCase()] || m);
}

function _normalizePodString(v) {
  if (_POD_SHAPE_RX.test(v)) return podSlugFor(v);
  return v.replace(_POD_WORD_RX_G, (m, word) => displayPodLabel(podSlugFor(word)));
}

/* Deep-walk an API payload: rename every legacy key and normalize every
   pod-shaped string value so downstream code only ever sees canonical
   cluster tokens. */
export function normalizeStatsPayload(node, parentKey = '') {
  if (typeof node === 'string') return _normalizePodString(node);
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((v) => normalizeStatsPayload(v, parentKey));
  const out = {};
  for (const k of Object.keys(node)) out[normalizePodKey(k, parentKey)] = normalizeStatsPayload(node[k], k);
  return out;
}

/* Last-line OpSec pass: rewrite any legacy pod word left in rendered text. */
export function sanitizeRenderedPods(root) {
  if (!root) return;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const re = /\b(oracle|azure|aws|contabo)\b(\s*pod)?/i;
  const reAll = /\b(oracle|azure|aws|contabo)\b(\s*pod)?/gi;
  let n;
  while ((n = w.nextNode())) {
    if (re.test(n.nodeValue)) {
      n.nodeValue = n.nodeValue.replace(reAll, (m, word) => displayPodLabel(podSlugFor(word)));
    }
  }
}
