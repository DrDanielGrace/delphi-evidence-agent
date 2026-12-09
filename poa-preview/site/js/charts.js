import { el, clear, numOrNull, convertToDisplayValue, getActiveQuote,
  displayPodLabel
} from './formatters.js';
import { auditHistoryCurve } from './data-audit.js';

// The dashboard recreates the SVG on polling. Keep presentation state outside the DOM.
const visitedCharts = new Set();
const selectedPoints = new Map();
const selectedRanges = new Map();
const openDataTables = new Set();
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}

export function renderTreasuryHistoryChart(container, data, {
  unitMode = 'poa',
  width = 760,
  height = 250,
  seriesMode = 'combined',
  showForecast = true,
  settledOnly = false,
  area = false,
} = {}) {
  clear(container);

  const audit = auditHistoryCurve(data);
  const rawPts = audit.raw;
  const mix = seriesMode === 'combined' && !showForecast;
  const change = seriesMode === 'change';
  const bars = mix || change;
  if (!rawPts.length) {
    container.appendChild(el('div', { class: 'notice-box', text: 'History unavailable. There are no recorded epochs in this feed.' }));
    return;
  }

  // Decide valuation scaling for chart
  const quote = getActiveQuote(data, unitMode);
  const scaleFactor = (unitMode !== 'poa' && quote.valid) ? (quote.usdPer1m / 1e6) : 1;
  const effectiveUnit = (unitMode !== 'poa' && quote.valid) ? unitMode : 'poa';
  const quoteFallbackNote = (unitMode !== 'poa' && !quote.valid)
    ? `Selected ${unitMode === 'ask' ? 'USD Ask' : 'USD Last'} quote unavailable -- chart scaled in POA.`
    : null;

  // Trim empty edges, but preserve missing epochs inside the observed window.
  let slots = rawPts.filter(p => (!p.modeled || (showForecast && audit.canPlotForecast))
    && (!settledOnly || (!p.modeled && Number.isInteger(p.epoch))));
  if (change) {
    slots = audit.settled.slice(1).map((point, idx) => {
      const previous = audit.settled[idx];
      return { epoch: point.epoch, label: `${previous.label} → ${point.label}`,
        combined: point.combined - previous.combined, span: point.epoch - previous.epoch };
    });
  }
  const hasValue = p => [p.combined, ...(mix || seriesMode === 'pods' ? [p.clusterA, p.clusterB] : [])]
    .some(value => numOrNull(value) !== null);
  if (!change) {
    slots = slots.flatMap((pt, idx) => {
      const prev = slots[idx - 1];
      if (!Number.isInteger(pt.epoch) || !Number.isInteger(prev?.epoch) || pt.epoch - prev.epoch < 2) return [pt];
      const from = prev.epoch + 1;
      const to = pt.epoch - 1;
      const label = from === to ? `E${from}` : `E${from}–${to}`;
      return [{ epoch: from, label, combined: null }, pt];
    });
  }
  const firstComplete = area ? slots.findIndex(pt => numOrNull(pt.combined) !== null) : 0;
  const earlierCount = Math.max(0, firstComplete);
  if (area) slots = firstComplete < 0 ? [] : slots.slice(firstComplete);
  const rangeKey = [container.id, seriesMode, showForecast, settledOnly].join(':');
  const activeRange = selectedRanges.get(rangeKey) || (window.innerWidth < 640 && slots.length > 24 ? '24E' : 'All');
  const fullSlotCount = slots.length;
  if (activeRange === '10E' && slots.length > 10) slots = slots.slice(-10);
  else if (activeRange === '24E' && slots.length > 24) slots = slots.slice(-24);
  const availableWidth = container.clientWidth;
  if (availableWidth > 0) width = Math.max(240, Math.min(width, availableWidth));
  const compact = width < 460;
  const chartKey = [container.id, seriesMode, showForecast, settledOnly].join(':');
  const revealOnEntry = !visitedCharts.has(chartKey);

  if (!slots.length) {
    container.appendChild(el('div', { class: 'notice-box', text: change ? 'At least two recorded fleet totals are needed to show a change.' : 'No recorded epoch balances are available.' }));
    return;
  }

  const fmtAxis = (rawVal) => {
    const scaled = Math.abs(rawVal * scaleFactor);
    const sign = rawVal < 0 ? '−' : '';
    if (effectiveUnit !== 'poa') {
      if (scaled >= 1e6) return `${sign}$${(scaled / 1e6).toFixed(1)}M`;
      if (scaled >= 1e3) return `${sign}$${(scaled / 1e3).toFixed(1)}K`;
      return `${sign}$${scaled.toFixed(0)}`;
    }
    if (scaled >= 1e9) return `${sign}${(scaled / 1e9).toFixed(2)}B`;
    if (scaled >= 1e6) return `${sign}${(scaled / 1e6).toFixed(0)}M`;
    return `${sign}${scaled.toFixed(0)}`;
  };

  // Gather Y domain across all non-null values shown in active seriesMode
  const yVals = [];
  for (const p of slots) {
    if (!area && (mix || seriesMode === 'pods')) {
      const o = numOrNull(p.clusterA);
      const a = numOrNull(p.clusterB);
      if (o !== null) yVals.push(o);
      if (a !== null) yVals.push(a);
      if (mix && o !== null && a !== null) yVals.push(Math.max(0, o) + Math.max(0, a));
      if (mix && numOrNull(p.combined) !== null) yVals.push(Number(p.combined));
    } else {
      const c = numOrNull(p.combined);
      if (c !== null) yVals.push(c);
    }
  }

  if (!yVals.length) {
    container.appendChild(el('div', { class: 'notice-box', text: 'Chart unavailable: all baseline observations are null.' }));
    return;
  }

  visitedCharts.add(chartKey);
  const rawMin = Math.min(...yVals);
  const rawMax = Math.max(...yVals);
  const padDomain = Math.max(rawMax * 0.03, (rawMax - rawMin) * 0.14, 1);
  const minV = bars ? Math.min(0, rawMin) : Math.max(0, rawMin - padDomain);
  const maxV = Math.max(0, rawMax) + padDomain;
  const spanV = Math.max(1, maxV - minV);

  const padL = compact ? 46 : 62;
  const padR = 22;
  const padT = 22;
  const padB = 36;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const slotWidth = plotW / slots.length;
  const barWidth = Math.min(44, slotWidth * 0.66);
  const xOf = (idx) => bars ? padL + slotWidth * (idx + 0.5) : slots.length === 1 ? (padL + plotW / 2) : (padL + (idx / (slots.length - 1)) * plotW);
  const yOf = (val) => padT + plotH - ((val - minV) / spanV) * plotH;

  // Legend
  const legendItems = mix
    ? [
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-solid', style: 'background:var(--cluster-a-accent)' }), displayPodLabel('cluster-a') + ' balance'),
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-solid', style: 'background:var(--cluster-b-accent)' }), displayPodLabel('cluster-b') + ' balance'),
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-trend' }), 'Recorded fleet total'),
      ]
    : change ? [] : seriesMode === 'pods'
    ? [
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-solid', style: 'background:var(--cluster-a-accent)' }), displayPodLabel(displayPodLabel('cluster-a')) + ' (Observed)'),
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-solid', style: 'background:var(--cluster-b-accent)' }), displayPodLabel(displayPodLabel('cluster-b')) + ' (Observed)'),
        !settledOnly ? el('span', { class: 'legend-item' }, el('span', { class: 'swatch-live' }), 'Current snapshot') : null,
      ]
    : [
        el('span', { class: 'legend-item' }, el('span', { class: 'swatch-solid' }), 'Recorded treasury'),
        !settledOnly && slots.some(p => !p.modeled && !Number.isInteger(p.epoch))
          ? el('span', { class: 'legend-item' }, el('span', { class: 'swatch-live' }), 'Current snapshot') : null,
        audit.canPlotForecast && showForecast
          ? el('span', { class: 'legend-item' }, el('span', { class: 'swatch-dashed' }), 'Modeled Projection (Run-Rate)')
          : null,
      ];

  const legendEl = el('div', { class: 'chart-legend' }, ...legendItems.filter(Boolean));
  if (settledOnly && mix) {
    const latest = slots.filter(pt => numOrNull(pt.combined) !== null).at(-1);
    if (latest) container.appendChild(el('div', {class:'chart-summary'},
      el('span', {class:'chart-summary-label', text: 'Last recorded · ' + latest.label}),
      el('strong', {class:'num', text:convertToDisplayValue(latest.combined, data, unitMode).primary})));
  }
  const rangeBar = fullSlotCount > 10 ? el('div', {
    class: 'chart-range-bar',
    style: 'display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;'
  },
    (!area && legendEl.childElementCount) ? legendEl : el('span', { style: 'font-size:11px; color:var(--ink-muted);', text: 'Touch or drag chart to inspect' }),
    el('div', { style: 'display:flex; gap:4px;' },
      ...['10E', '24E', 'All'].map(rk => el('button', {
        type: 'button',
        class: 'btn-secondary btn-sm',
        style: activeRange === rk ? 'background:var(--cg-blue); color:#FFFFF5; border-color:var(--cg-blue); font-weight:600; padding:3px 9px; font-size:11px;' : 'padding:3px 9px; font-size:11px;',
        text: rk === 'All' ? ('All (' + fullSlotCount + ')') : rk,
        onclick: () => {
          selectedRanges.set(rangeKey, rk);
          renderTreasuryHistoryChart(container, data, { unitMode, width, height, seriesMode, showForecast, settledOnly, area });
        }
      }))
    )
  ) : null;
  if (rangeBar) container.appendChild(rangeBar);
  else if (!area && legendEl.childElementCount) container.appendChild(legendEl);

  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': change ? 'Treasury change between recorded epochs' : 'Treasury balance by epoch' });

  const gradientId = `${container.id}-area-fill`;
  if (area) {
    const gradient = svgEl('linearGradient', { id: gradientId, x2: '0%', y2: '100%' });
    gradient.append(
      svgEl('stop', { offset: '0%', 'stop-color': 'var(--cg-blue)', 'stop-opacity': '.28' }),
      svgEl('stop', { offset: '100%', 'stop-color': 'var(--cg-blue)', 'stop-opacity': '0' })
    );
    const defs = svgEl('defs');
    defs.appendChild(gradient);
    svg.appendChild(defs);
  }

  // Horizontal grid lines (4 ticks)
  const tickCount = compact ? 3 : 4;
  for (let i = 0; i <= tickCount; i++) {
    const frac = i / tickCount;
    const y = padT + plotH * frac;
    const valAt = maxV - spanV * frac;
    svg.appendChild(svgEl('line', {
      x1: padL, x2: width - padR, y1: y.toFixed(1), y2: y.toFixed(1),
      stroke: i === tickCount ? 'var(--border-strong)' : 'var(--border)',
      'stroke-width': '1',
    }));
    svg.appendChild(svgEl('text', {
      x: padL - 8, y: (y + 3.5).toFixed(1),
      fill: 'var(--ink-muted)', 'font-size': '10.5', 'text-anchor': 'end',
      'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    }, fmtAxis(valAt)));
  }

  if (change) svg.appendChild(svgEl('line', {
    x1: padL, x2: width - padR, y1: yOf(0), y2: yOf(0), stroke: 'var(--ink-muted)',
  }));

  // Forecast boundary line (between last observed/live point and first modeled point)
  const firstModeledIdx = slots.findIndex(p => p.modeled);
  if (firstModeledIdx > 0 && seriesMode === 'combined' && showForecast && audit.canPlotForecast) {
    const bx = (xOf(firstModeledIdx - 1) + xOf(firstModeledIdx)) / 2;
    svg.appendChild(svgEl('rect', {
      x: bx.toFixed(1), y: padT,
      width: Math.max(0, (width - padR) - bx).toFixed(1),
      height: plotH,
      fill: 'var(--bg-subtle)',
    }));
    svg.appendChild(svgEl('line', {
      x1: bx.toFixed(1), x2: bx.toFixed(1),
      y1: padT, y2: padT + plotH,
      stroke: '#9CA3AF', 'stroke-width': '1.2', 'stroke-dasharray': '4 3',
    }));
    svg.appendChild(svgEl('text', {
      x: (bx + 6).toFixed(1), y: padT + 11,
      fill: 'var(--ink-muted)', 'font-size': '10', 'font-weight': '600',
    }, 'Forecast boundary'));
  }

  // Helper to plot segmented polyline (breaks cleanly on null!)
  const drawChunkedLine = (vals, stroke, { dash = null, strokeWidth = 2.4 } = {}) => {
    let seg = [];
    const flush = () => {
      if (seg.length >= 2) {
        if (area) {
          const base = padT + plotH;
          const points = [`${seg[0].x},${base}`, ...seg.map(pt => `${pt.x},${pt.y}`), `${seg.at(-1).x},${base}`];
          svg.appendChild(svgEl('polygon', { class: 'chart-treasury-area', fill: `url(#${gradientId})`, points: points.join(' ') }));
        }
        svg.appendChild(svgEl('polyline', {
          fill: 'none',
          class: revealOnEntry && !dash ? 'chart-line-reveal' : null,
          pathLength: revealOnEntry && !dash ? 1 : null,
          stroke,
          'stroke-width': strokeWidth,
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round',
          'stroke-dasharray': dash,
          points: seg.map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '),
        }));
      }
      seg = [];
    };
    vals.forEach((v, idx) => {
      if (v === null) {
        flush();
      } else {
        seg.push({ x: xOf(idx), y: yOf(v) });
      }
    });
    flush();
  };

  if (mix) {
    if (!area) slots.forEach((pt, idx) => {
      if (!Number.isInteger(pt.epoch)) return;
      let base = 0;
      for (const pod of [{ key: 'clusterA', slug: 'cluster-a' }, { key: 'clusterB', slug: 'cluster-b' }]) {
        const value = numOrNull(pt[pod.key]);
        if (value === null || value < 0) continue;
        const end = base + value;
        svg.appendChild(svgEl('rect', {
          class: `chart-stack-${pod.slug}`, x: xOf(idx) - barWidth / 2, y: value === 0 ? yOf(end) - 1 : yOf(end),
          width: barWidth, height: Math.max(1, yOf(base) - yOf(end)), fill: `var(--${pod.slug}-accent)`,
        }));
        base = end;
      }
    });
    drawChunkedLine(slots.map(pt => Number.isInteger(pt.epoch) ? numOrNull(pt.combined) : null),
      'var(--cg-blue)', { strokeWidth: 3 });
  }

  if (seriesMode === 'pods') {
    const oraVals = slots.map(p => !p.modeled ? numOrNull(p.clusterA) : null);
    const azVals = slots.map(p => !p.modeled ? numOrNull(p.clusterB) : null);
    drawChunkedLine(oraVals, 'var(--cluster-a-accent)', { strokeWidth: 2.3 });
    drawChunkedLine(azVals, 'var(--cluster-b-accent)', { strokeWidth: 2.3 });
  } else if (showForecast) {
    // 1. Solid Royal Blue for Settled baselines ONLY (break before live/modeled!)
    const settledVals = slots.map(p => (!p.modeled && Number.isInteger(p.epoch)) ? numOrNull(p.combined) : null);
    drawChunkedLine(settledVals, 'var(--cg-blue)', { strokeWidth: 2.6 });

    // Subtle connector from last settled to Live observation (explicit thin dotted bridge, never merged into forecast)
    const liveIdx = slots.findIndex(p => !p.modeled && !Number.isInteger(p.epoch));
    let lastSettledIdx = -1;
    for (let i = slots.length - 1; i >= 0; i--) {
      if (settledVals[i] !== null) { lastSettledIdx = i; break; }
    }
    if (liveIdx > -1 && lastSettledIdx > -1 && numOrNull(slots[liveIdx].combined) !== null) {
      svg.appendChild(svgEl('line', {
        x1: xOf(lastSettledIdx).toFixed(1),
        y1: yOf(settledVals[lastSettledIdx]).toFixed(1),
        x2: xOf(liveIdx).toFixed(1),
        y2: yOf(Number(slots[liveIdx].combined)).toFixed(1),
        stroke: 'var(--cg-blue)',
        'stroke-width': '1.6',
        'stroke-dasharray': '2 3',
        opacity: '0.75',
      }));
    }

    // 2. Dashed neutral forecast line strictly across modeled points (anchored optionally from lastSettled or starting cleanly inside forecast zone!)
    if (showForecast && audit.canPlotForecast && firstModeledIdx > -1) {
      const modeledVals = slots.map(p => p.modeled ? numOrNull(p.combined) : null);
      drawChunkedLine(modeledVals, 'var(--ink-muted)', { dash: '5 4', strokeWidth: 2.1 });
    }
  }

  // Tooltip Readout Bar
  const defaultFocusPt = slots.find(p => !p.modeled && !Number.isInteger(p.epoch))
    || slots.slice().reverse().find(p => !p.modeled && numOrNull(p.combined) !== null)
    || slots[slots.length - 1];

  const readoutEl = el('div', { class: 'chart-tooltip num', id: `${container.id}-readout` });
  const pointSelect = el('select', {
    class: 'select-ctrl chart-point-select',
    id: `${container.id}-point`,
    'aria-describedby': readoutEl.id,
  }, slots.map((pt, idx) => el('option', {
    value: idx, text: mix && numOrNull(pt.combined) === null ? `${pt.label} (missing)` : pt.label,
  })));
  const guide = svgEl('line', {
    y1: padT, y2: padT + plotH, stroke: 'var(--border-strong)',
    'stroke-dasharray': '3 4', 'pointer-events': 'none', 'aria-hidden': 'true',
  });
  svg.appendChild(guide);
  const activeDot = svgEl('g', {
    class: 'chart-active-point', 'pointer-events': 'none', 'aria-hidden': 'true',
  });
  activeDot.append(
    svgEl('circle', { r: 12, fill: 'var(--cg-blue)', 'fill-opacity': '.18' }),
    svgEl('circle', { r: 6.5, fill: 'var(--cg-blue)', stroke: 'var(--bg-surface)', 'stroke-width': 2 })
  );
  if (area) svg.classList.add('chart-area-interactive');
  const pointKey = pt => JSON.stringify([pt.epoch, Boolean(pt.modeled)]);
  const setReadout = (pt, remember = false) => {
    if (!pt) return;
    if (remember) selectedPoints.set(chartKey, pointKey(pt));
    const idx = slots.indexOf(pt);
    const x = xOf(idx).toFixed(1);
    guide.setAttribute('x1', x);
    guide.setAttribute('x2', x);
    if (area) {
      const balance = numOrNull(pt.combined);
      activeDot.setAttribute('visibility', balance === null ? 'hidden' : 'visible');
      if (balance !== null) activeDot.setAttribute('transform', `translate(${x} ${yOf(balance)})`);
    }
    if (remember) {
      pointSelect.value = String(idx);
      if (area) svg.querySelectorAll('rect[role="button"]').forEach((hit, i) => {
        hit.setAttribute('aria-pressed', String(i === idx));
      });
    }
    clear(readoutEl);
    const kind = change ? (pt.span > 1 ? `Change over ${pt.span} epochs` : 'Change over one epoch') : pt.modeled
      ? 'Modeled Estimate'
      : !Number.isInteger(pt.epoch)
        ? 'Current Live Snapshot'
        : (numOrNull(pt.combined) === null ? 'Combined balance unavailable' : 'Recorded balance');

    let valStr = 'Combined Unavailable';
    if (seriesMode === 'pods' || mix) {
      const oTxt = numOrNull(pt.clusterA) !== null ? convertToDisplayValue(pt.clusterA, data, unitMode).primary : 'Unavailable';
      const aTxt = numOrNull(pt.clusterB) !== null ? convertToDisplayValue(pt.clusterB, data, unitMode).primary : 'Unavailable';
      const wTxt = numOrNull(pt.clusterC) !== null ? convertToDisplayValue(pt.clusterC, data, unitMode).primary : null;
      valStr = `${displayPodLabel('cluster-a')} ${oTxt} · Cluster B ${aTxt}${wTxt ? ` · Cluster C ${wTxt}` : ''}`;
      const total = numOrNull(pt.combined);
      if (mix && total !== null) valStr += ` · Fleet ${convertToDisplayValue(total, data, unitMode).exactTitle}`;
    } else if (numOrNull(pt.combined) !== null) {
      const dv = convertToDisplayValue(pt.combined, data, unitMode, { signed: change });
      valStr = `${dv.primary} (${dv.exactTitle})`;
    } else if (numOrNull(pt.clusterA) !== null) {
      valStr = `${displayPodLabel('cluster-a')} recorded: ${convertToDisplayValue(pt.clusterA, data, unitMode).primary}`;
    } else if (numOrNull(pt.clusterB) !== null) {
      valStr = `${displayPodLabel('cluster-b')} recorded: ${convertToDisplayValue(pt.clusterB, data, unitMode).primary}`;
    } else {
      valStr = '';
    }

    readoutEl.appendChild(el('span', {},
      el('strong', { text: `${pt.label}: ` }),
      el('span', { text: kind })
    ));
    if (area && idx > 0) {
      const current = numOrNull(pt.combined);
      const previous = numOrNull(slots[idx - 1].combined);
      if (current !== null && previous !== null && pt.epoch - slots[idx - 1].epoch === 1) {
        const delta = convertToDisplayValue(current - previous, data, unitMode, { signed: true });
        valStr += ` · ${delta.primary} vs ${slots[idx - 1].label}`;
      }
    }
    if (valStr) readoutEl.appendChild(el('span', { text: valStr }));
  };
  const selectedPoint = slots.find(pt => pointKey(pt) === selectedPoints.get(chartKey)) || defaultFocusPt;
  pointSelect.value = String(slots.indexOf(selectedPoint));
  setReadout(selectedPoint);
  pointSelect.addEventListener('change', () => setReadout(slots[Number(pointSelect.value)], true));

  // X-axis labels & interactive points
  const stepXLabel = Math.max(1, Math.ceil((slots.length - 1) / (compact ? 3 : 7)));
  slots.forEach((pt, idx) => {
    const x = xOf(idx);
    const showLbl = idx === 0 || idx === slots.length - 1 || (idx % stepXLabel === 0 && idx + stepXLabel < slots.length);

    if (showLbl || (mix && numOrNull(pt.combined) === null && slots.length <= (compact ? 6 : 12))) {
      svg.appendChild(svgEl('text', {
        x: x.toFixed(1),
        y: height - 10,
        fill: pt.modeled ? 'var(--ink-muted)' : (!Number.isInteger(pt.epoch) ? 'var(--cg-blue)' : 'var(--ink-secondary)'),
        'font-size': '10',
        'font-weight': (!Number.isInteger(pt.epoch) || idx === firstModeledIdx) ? '700' : '500',
        'text-anchor': 'middle',
      }, change ? `E${pt.epoch}` : pt.label));
    }

    const bindPointEvents = (shape, pod = '') => {
      shape.style.cursor = 'pointer';
      shape.setAttribute('tabindex', '0');
      shape.setAttribute('role', 'button');
      shape.setAttribute('aria-label', `${pt.label}${pod ? ` ${pod}` : ''} balance`);
      shape.setAttribute('aria-describedby', readoutEl.id);
      shape.addEventListener('mouseenter', () => setReadout(pt));
      shape.addEventListener('focus', () => setReadout(pt));
      shape.addEventListener('click', () => setReadout(pt, true));
      shape.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          setReadout(pt, true);
        }
      });
    };

    if (seriesMode === 'pods') {
      const o = numOrNull(pt.clusterA);
      const a = numOrNull(pt.clusterB);
      if (o !== null && !p_isModeled(pt)) {
        const dotO = svgEl('circle', {
          cx: x.toFixed(1), cy: yOf(o).toFixed(1), r: '4',
          fill: !Number.isInteger(pt.epoch) ? 'var(--bg-surface)' : 'var(--cluster-a-accent)',
          stroke: 'var(--cluster-a-accent)', 'stroke-width': '2',
        });
        bindPointEvents(dotO, displayPodLabel('cluster-a'));
        svg.appendChild(dotO);
      }
      if (a !== null && !p_isModeled(pt)) {
        const dotA = svgEl('circle', {
          cx: x.toFixed(1), cy: yOf(a).toFixed(1), r: '4',
          fill: !Number.isInteger(pt.epoch) ? 'var(--bg-surface)' : 'var(--cluster-b-accent)',
          stroke: 'var(--cluster-b-accent)', 'stroke-width': '2',
        });
        bindPointEvents(dotA, displayPodLabel('cluster-b'));
        svg.appendChild(dotA);
      }
    } else {
      const c = numOrNull(pt.combined);
      if (change && c !== null) {
        const top = Math.min(yOf(c), yOf(0));
        const bar = svgEl('rect', {
          class: 'chart-epoch-bar',
          x: x - barWidth / 2, y: c === 0 ? top - 2 : top,
          width: barWidth, height: c === 0 ? 2 : Math.abs(yOf(c) - yOf(0)),
          rx: Math.min(4, barWidth / 3),
          fill: c < 0 ? 'var(--danger-ink)' : 'var(--cg-blue)',
        });
        const hit = svgEl('rect', {
          class: 'chart-epoch-hit',
          x: x - slotWidth / 2, y: padT, width: slotWidth, height: plotH, fill: 'transparent',
        });
        bindPointEvents(hit);
        svg.append(bar, hit);
      } else if (mix && Number.isInteger(pt.epoch)) {
        if (c === null) {
          svg.appendChild(svgEl('text', {
            class: 'chart-missing-marker', x, y: padT - 6,
            'text-anchor': 'middle', fill: 'var(--warn-ink)', 'font-size': '11', 'font-weight': '700',
          }, '×'));
        } else {
          svg.appendChild(svgEl('circle', {
            class: 'chart-fleet-point', cx: x, cy: yOf(c), r: area ? Math.min(5.5, slotWidth * .38) : 4,
            fill: 'var(--cg-blue)', stroke: 'var(--bg-surface)', 'stroke-width': '1.5',
          }));
        }
        const hit = svgEl('rect', {
          x: x - slotWidth / 2, y: padT - 14, width: slotWidth, height: plotH + 14, fill: 'transparent',
        });
        bindPointEvents(hit);
        if (area) hit.setAttribute('aria-pressed', String(pt === selectedPoint));
        if (c === null) hit.setAttribute('aria-label', `${pt.label}: fleet total missing`);
        svg.appendChild(hit);
      } else if (c === null) {
        // Gap tick strictly below baseline axis so missing observations never look like minV data points
        const gapHit = svgEl('rect', {
          x: (x - 6).toFixed(1), y: (padT + plotH - 2).toFixed(1), width: '12', height: '10',
          fill: 'transparent',
        });
        const gapTick = svgEl('line', {
          x1: x.toFixed(1), x2: x.toFixed(1),
          y1: (padT + plotH).toFixed(1), y2: (padT + plotH + 5).toFixed(1),
          stroke: '#9CA3AF', 'stroke-width': '1.6',
        });
        svg.appendChild(gapTick);
        bindPointEvents(gapHit);
        svg.appendChild(gapHit);
      } else if (pt.modeled) {
        const sq = svgEl('rect', {
          x: (x - 3.5).toFixed(1), y: (yOf(c) - 3.5).toFixed(1),
          width: '7', height: '7', rx: '1.5',
          fill: 'var(--bg-surface)', stroke: 'var(--ink-muted)', 'stroke-width': '2',
        });
        bindPointEvents(sq);
        svg.appendChild(sq);
      } else if (!Number.isInteger(pt.epoch)) {
        const liveCircle = svgEl('circle', {
          cx: x.toFixed(1), cy: yOf(c).toFixed(1), r: '5.5',
          fill: 'var(--bg-surface)', stroke: 'var(--cg-blue)', 'stroke-width': '2.6',
        });
        bindPointEvents(liveCircle);
        svg.appendChild(liveCircle);
      } else {
        const solidCircle = svgEl('circle', {
          cx: x.toFixed(1), cy: yOf(c).toFixed(1), r: '4',
          fill: 'var(--cg-blue)', stroke: 'var(--bg-surface)', 'stroke-width': '1.5',
        });
        bindPointEvents(solidCircle);
        svg.appendChild(solidCircle);
      }
    }
  });

  svg.style.touchAction = 'pan-y';
  svg.style.userSelect = 'none';
  svg.appendChild(activeDot);
  {
    let hoveredIndex = -1;
    let rafPending = false;
    let lastClientX = 0;
    let lastClientY = 0;
    let isTouchScrub = false;

    const scrubAt = (clientX, clientY, stick = false) => {
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const cursor = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
      const clampedX = Math.max(padL, Math.min(width - padR, cursor.x));
      const idx = slots.length <= 1 ? 0 : Math.max(0, Math.min(slots.length - 1,
        bars ? Math.floor((clampedX - padL) / slotWidth) : Math.round(((clampedX - padL) / plotW) * (slots.length - 1))
      ));
      if (idx !== hoveredIndex) {
        hoveredIndex = idx;
        if (stick && navigator.vibrate) try { navigator.vibrate(6); } catch {}
        setReadout(slots[idx], stick);
      } else if (stick) {
        setReadout(slots[idx], true);
      }
    };

    svg.addEventListener('pointerdown', event => {
      isTouchScrub = event.pointerType === 'touch';
      scrubAt(event.clientX, event.clientY, true);
    });
    svg.addEventListener('pointermove', event => {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        scrubAt(lastClientX, lastClientY, isTouchScrub);
      });
    });
    svg.addEventListener('touchmove', event => {
      if (!event.touches || !event.touches[0]) return;
      const t = event.touches[0];
      scrubAt(t.clientX, t.clientY, true);
    }, { passive: true });
    svg.addEventListener('pointerleave', () => { hoveredIndex = -1; });
  }
  svg.addEventListener('mouseleave', () => setReadout(slots[Number(pointSelect.value)]));
  svg.addEventListener('focusout', event => {
    if (!svg.contains(event.relatedTarget)) setReadout(slots[Number(pointSelect.value)]);
  });
  container.appendChild(el('div', { class: 'chart-inspector', style: 'margin-bottom:8px;' },
    el('label', { class: 'chart-point-label' }, 'Inspect epoch', pointSelect),
    readoutEl
  ));
  const wrap = el('div', { class: 'chart-wrap' }, svg);
  container.appendChild(wrap);

  if (earlierCount) container.appendChild(el('p', {
    class: 'chart-footnote',
    text: 'Earlier epochs are omitted because fleet totals were unavailable.',
  }));
  const incomplete = mix ? slots.filter(pt => numOrNull(pt.combined) === null) : [];
  if (incomplete.length) {
    const labels = incomplete.slice(0, 3).map(pt => {
      const missing = ['cluster-a', 'cluster-b'].filter(slug => numOrNull(pt[slug === 'cluster-a' ? 'clusterA' : 'clusterB']) === null);
      const names = missing.map(slug => displayPodLabel(slug)).join(' and ');
      return `${pt.label}: ${names ? names + ' missing' : 'fleet total missing'}`;
    });
    const more = incomplete.length > labels.length ? ` · ${incomplete.length - labels.length} more` : '';
    container.appendChild(el('p', { class: 'chart-footnote chart-gap-note', text: '×  ' + labels.join(' · ') + more }));
  }
  if (change) container.appendChild(el('p', { class: 'chart-footnote', text: 'Labels show the ending epoch. Select a bar to see the full period.' }));

  if (mix || change || seriesMode === 'pods') {
    const details = el('details', { class: 'chart-data', open: openDataTables.has(chartKey) },
      el('summary', { id: `${container.id}-data-toggle`, text: 'View chart data' }));
    const headers = change ? ['Period', 'Change'] : ['Epoch', displayPodLabel('cluster-a'), displayPodLabel('cluster-b'), 'Fleet total'];
    const fmt = value => convertToDisplayValue(value, data, unitMode, { signed: change }).exactTitle || 'Unavailable';
    const table = el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {}, headers.map(text => el('th', { scope: 'col', text })))),
      el('tbody', {}, slots.map(pt => el('tr', {},
        el('th', { scope: 'row', text: change && pt.span > 1 ? `${pt.label} (${pt.span} epochs)` : pt.label }),
        (change ? [pt.combined] : [pt.clusterA, pt.clusterB, pt.combined]).map(value => el('td', { class: 'num', text: fmt(value) }))
      )))
    );
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) openDataTables.add(chartKey);
      else openDataTables.delete(chartKey);
    });
    details.appendChild(el('div', { class: 'table-scroll' }, table));
    container.appendChild(details);
  }

  if (quoteFallbackNote) {
    container.appendChild(el('div', { class: 'notice-box is-warn', style: 'margin-top:8px;', text: quoteFallbackNote }));
  }

  if (showForecast && !audit.canPlotForecast) {
    container.appendChild(el('div', { class: 'notice-box', style: 'margin-top:8px;', text: audit.forecastReason }));
  }
}

function p_isModeled(pt) {
  return Boolean(pt?.modeled);
}
