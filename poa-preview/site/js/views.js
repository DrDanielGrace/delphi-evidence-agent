import {
  el, clear, numOrNull, fmtCompactPOA, fmtExactPOA, fmtInt, fmtPct, fmtDurationHMS,
  convertToDisplayValue, getActiveQuote, cleanModelName, fmtUnixUTC,
  displayPodLabel
} from './formatters.js';
import { renderTreasuryHistoryChart } from './charts.js';
import { mountRoster } from './roster.js';
import { auditHistoryCurve, evaluateTreasuryOutlook } from './data-audit.js';

function statusClassForFreshness(status) {
  if (status === 'live') return 'status-ok';
  if (status === 'stale') return 'status-warn';
  return 'status-neutral';
}

function makeKpiCard({ label, badge = null, value, valueClass = '', sub = null, footLeft = null, footRight = null, exactTitle = null }) {
  return el('div', { class: 'kpi-card' },
    el('div', { class: 'kpi-top' },
      el('span', { class: 'kpi-label', text: label }),
      badge
    ),
    el('div', { class: `kpi-value num ${valueClass}`, title: exactTitle, text: value }),
    sub ? el('div', { class: 'kpi-sub num', text: sub }) : null,
    (footLeft || footRight) ? el('div', { class: 'kpi-foot num' },
      el('span', { text: footLeft || '' }),
      el('span', { text: footRight || '' })
    ) : null
  );
}

// ============================================================
// VIEW 1: OVERVIEW ("What needs my attention?")
// ============================================================
export function renderOverview(root, ctx) {
  const { data, unit, freshness, epochInfo, fleet, attention, actions, getState } = ctx;
  const s = data.summary || {};

  let topSlot = root.querySelector('#ov-top-slot');
  let midSlot = root.querySelector('#ov-mid-slot');
  let rosterSlot = root.querySelector('#ov-roster-slot');
  if (!topSlot) {
    clear(root);
    topSlot = el('div', { id: 'ov-top-slot', style: 'display:flex; flex-direction:column; gap:14px;' });
    midSlot = el('div', { id: 'ov-mid-slot', class: 'grid-chart-attention' });
    rosterSlot = el('div', { id: 'ov-roster-slot' });
    root.append(topSlot, midSlot, rosterSlot);
  }

  const topFrag = document.createDocumentFragment();

  // Horizontal Epoch Panel + Dual Pod Progress
  const clusterCAnswered = numOrNull(fleet.clusterCAnswered);
  const counts = [fleet.clusterAAnswered, fleet.clusterBAnswered];
  if (fleet.clusterCCount > 0) counts.push(clusterCAnswered);
  const submitted = counts.every(count => count !== null)
    ? counts.reduce((total, count) => total + count, 0)
    : null;
  const pAct = fleet.clusterACount > 0 && fleet.clusterAAnswered !== null
    ? Math.min(100, Math.round((fleet.clusterAAnswered / fleet.clusterACount) * 100))
    : 0;
  const pBct = fleet.clusterBCount > 0 && fleet.clusterBAnswered !== null
    ? Math.min(100, Math.round((fleet.clusterBAnswered / fleet.clusterBCount) * 100))
    : 0;

  const phasePillClass = epochInfo.phase === 'active'
    ? 'status-blue'
    : epochInfo.phase === 'awaiting_settlement'
      ? 'status-warn'
      : 'status-neutral';

  const countdownLabel = epochInfo.phase === 'active'
    ? `Closes in ${fmtDurationHMS(epochInfo.remSec)}`
    : epochInfo.phase === 'awaiting_settlement'
      ? 'Submission window closed'
      : 'Countdown unavailable';

  const epochPanel = el('div', { class: 'epoch-panel' },
    el('div', {},
      el('div', { class: 'epoch-head-row' },
        el('span', { class: 'epoch-code num', id: 'ov-epoch-title', text: epochInfo.n !== null ? `Epoch E${epochInfo.n}` : 'Epoch Unavailable' }),
        el('span', { class: `status-pill ${phasePillClass}`, id: 'ov-epoch-phase', text: epochInfo.statusLabel }),
      ),
      el('div', { class: 'epoch-timing-line num' },
        el('span', { id: 'ov-epoch-countdown', style: 'font-weight:600; color:var(--ink-primary);', text: countdownLabel }),
        el('span', { text: submitted === null ? 'Submission count unavailable' : `${submitted} of ${fleet.totalCount} submitted` })
      ),
      el('div', { class: 'progress-track' },
        el('div', { class: 'progress-fill-blue', id: 'ov-epoch-bar', style: `width:${epochInfo.elapsedPct ?? 0}%` })
      ),
      fleet.pendingBots.length > 0 ? el('button', {
        type: 'button', class: 'link-btn epoch-pending-link', text: 'View pending agents',
        onclick: () => actions.runAttentionAction({ type: 'filter_roster', roleFilter: 'epoch_pending' }),
      }) : null
    ),
    el('div', { class: 'pod-progress-pair pod-progress-trio' },
      el('div', { class: `pod-prog-box${freshness.clusterAStatus === 'stale' ? ' is-stale' : ''}` },
        el('div', { class: 'pod-prog-head' },
          el('span', { class: 'pod-tag pod-cluster-a', text: displayPodLabel('cluster-a') }),
          el('span', {
            class: `status-pill ${statusClassForFreshness(freshness.clusterAStatus)} num`,
            text: freshness.clusterAStatus === 'live' ? `Live · ${freshness.clusterAAge.label}` : (freshness.clusterAStatus === 'stale' ? `Stale · ${freshness.clusterAAge.label}` : 'Update time unknown'),
          })
        ),
        el('div', { class: 'pod-prog-fraction num', text: `${fleet.clusterAAnswered ?? '--'} / ${fleet.clusterACount} submitted` }),
        el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill-cluster-a', style: `width:${pAct}%` })),
      ),
      el('div', { class: `pod-prog-box${freshness.clusterBStatus === 'stale' ? ' is-stale' : ''}` },
        el('div', { class: 'pod-prog-head' },
          el('span', { class: 'pod-tag pod-cluster-b', text: displayPodLabel('cluster-b') }),
          el('span', {
            class: `status-pill ${statusClassForFreshness(freshness.clusterBStatus)} num`,
            text: freshness.clusterBStatus === 'live' ? `Live · ${freshness.azAge.label}` : (freshness.clusterBStatus === 'stale' ? `Stale · ${freshness.azAge.label}` : 'Update time unknown'),
          })
        ),
        el('div', { class: 'pod-prog-fraction num', text: `${fleet.clusterBAnswered ?? '--'} / ${fleet.clusterBCount} submitted` }),
        el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill-cluster-b', style: `width:${pBct}%` })),
      ),
      el('div', { class: `pod-prog-box${(freshness.clusterCStatus || 'live') === 'stale' ? ' is-stale' : ''}` },
        el('div', { class: 'pod-prog-head' },
          el('span', { class: 'pod-tag pod-cluster-c', text: displayPodLabel('cluster-c') }),
          el('span', {
            class: `status-pill ${statusClassForFreshness(freshness.clusterCStatus || 'live')} num`,
            text: (freshness.clusterCStatus || 'live') === 'live' ? `Live · ${(freshness.clusterCAge || {}).label || 'just now'}` : 'Update time unknown',
          })
        ),
        el('div', { class: 'pod-prog-fraction num', text: `${clusterCAnswered ?? '--'} / ${fleet.clusterCCount ?? '--'} submitted` }),
        el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill-cluster-c', style: `width:${fleet.clusterCCount > 0 ? Math.round(((clusterCAnswered ?? 0) / fleet.clusterCCount) * 100) : 0}%` })),
      )
    )
  );
  topFrag.appendChild(epochPanel);

  // 3 Clear Headline Financial Positions
  const totDisp = convertToDisplayValue(s.total_treasury, data, unit);
  const spendDisp = convertToDisplayValue(s.total_spendable, data, unit);
  const latestDelta = fleet.latestDeltaRow;
  const settledVal = latestDelta ? latestDelta.combined_delta : data?.history?.latest_settled_gain;
  const settledDisp = convertToDisplayValue(settledVal, data, unit, { signed: true });
  const midDisp = convertToDisplayValue(data?.history?.mid_epoch_gain, data, unit, { signed: true });
  const recordedWindow = latestDelta ? `E${latestDelta.from_epoch} to E${latestDelta.to_epoch}` : null;
  const supplyShare = numOrNull(data?.network?.syndicate_supply_pct);
  const spendPct = (numOrNull(s.total_treasury) && numOrNull(s.total_spendable) !== null)
    ? ((s.total_spendable / s.total_treasury) * 100).toFixed(1) + '%'
    : 'Unavailable';

  const kpiRow = el('div', { class: 'kpi-3 overview-balances' },
    makeKpiCard({
      label: 'Spendable POA',
      valueClass: 'is-blue',
      badge: el('span', { class: 'status-pill status-neutral num', text: spendPct === 'Unavailable' ? 'Share unavailable' : `${spendPct} liquid` }),
      value: spendDisp.primary,
      exactTitle: spendDisp.exactTitle,
      sub: spendDisp.secondary,
      footLeft: `Locked collateral: ${fmtCompactPOA(s.total_locked)}`,
      footRight: numOrNull(s.locked_pct) !== null ? `${s.locked_pct}% locked` : '',
    }),
    makeKpiCard({
      label: 'Current treasury',
      badge: el('span', { class: 'status-pill status-neutral', text: `${fleet.totalCount} agents` }),
      value: totDisp.primary,
      exactTitle: totDisp.exactTitle,
      sub: totDisp.secondary,
      footLeft: supplyShare !== null ? `${supplyShare}% of ${fmtCompactPOA(data?.network?.supply)} supply` : 'Supply share unavailable',
      footRight: `${displayPodLabel('cluster-a')} ${fmtCompactPOA(s.clusterA?.balance)} · ${displayPodLabel('cluster-b')} ${fmtCompactPOA(s.clusterB?.balance)}`,
    }),
    makeKpiCard({
      label: 'Last recorded change',
      badge: numOrNull(latestDelta?.growth_pct) !== null ? el('span', { class: 'status-pill status-neutral num', text: `${latestDelta.growth_pct > 0 ? '+' : ''}${latestDelta.growth_pct}%` }) : null,
      value: settledDisp.primary,
      exactTitle: settledDisp.exactTitle,
      sub: [recordedWindow, midDisp.primary !== 'Unavailable' ? `This epoch: ${midDisp.primary}` : null]
        .filter(Boolean).join(' · '),
      footLeft: (latestDelta && latestDelta.clusterA_delta !== null) ? `${displayPodLabel('cluster-a')} ${fmtCompactPOA(latestDelta.clusterA_delta, { signed: true })}` : (s.clusterA?.balance ? `${displayPodLabel('cluster-a')} ${fmtCompactPOA(s.clusterA.balance)}` : displayPodLabel('cluster-a') + ' Syncing'),
      footRight: (latestDelta && latestDelta.clusterB_delta !== null) ? `${displayPodLabel('cluster-b')} ${fmtCompactPOA(latestDelta.clusterB_delta, { signed: true })}` : (s.clusterB?.balance ? `${displayPodLabel('cluster-b')} ${fmtCompactPOA(s.clusterB.balance)}` : displayPodLabel('cluster-b') + ' Syncing'),
    })
  );
  topFrag.appendChild(kpiRow);
  topSlot.replaceChildren(topFrag);

  let chartCard = midSlot.querySelector('.overview-history');
  let chartMount = midSlot.querySelector('#overview-chart-box');
  let attnCard = midSlot.querySelector('.overview-attention');

  if (!chartCard || !chartMount) {
    chartMount = el('div', { id: 'overview-chart-box' });
    chartCard = el('section', { class: 'panel overview-history treasury-panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Treasury history' }),
          el('p', { class: 'panel-sub', text: 'Recorded fleet balance by epoch' })
        ),
        el('button', { type: 'button', class: 'link-btn', text: 'More chart views', onclick: () => actions.navigate('/epochs') })
      ),
      chartMount
    );
  }

  const alertCount = attention.filter(item => item.severity !== 'info').length;
  const preview = attention.slice(0, 2);
  const remaining = attention.slice(preview.length);
  const detailsOpen = midSlot.querySelector('.attention-more')?.open ?? false;
  const renderNotice = item => el('div', { class: `attention-item sev-${item.severity}` },
    el('div', { class: 'attention-title', text: item.title }),
    el('div', { class: 'attention-desc', text: item.detail }),
    el('button', {
      id: `ov-notice-${item.id}`, type: 'button', class: 'link-btn', text: item.actionLabel,
      onclick: () => actions.runAttentionAction(item.action),
    })
  );
  const newAttnCard = el('section', { class: 'panel overview-attention' },
    el('div', { class: 'panel-header' },
      el('h2', { class: 'panel-title', text: 'Fleet notices' }),
      el('span', {
        class: `status-pill ${alertCount ? 'status-warn' : 'status-neutral'}`,
        text: alertCount ? `${alertCount} to review` : `${attention.length} notice${attention.length === 1 ? '' : 's'}`,
      })
    ),
    preview.length
      ? el('div', { class: 'attention-list' }, preview.map(renderNotice))
      : el('p', { class: 'attention-desc', text: 'No fleet notices right now.' }),
    remaining.length ? el('details', { class: 'attention-more', open: detailsOpen },
      el('summary', { id: 'ov-more-notices', text: `${remaining.length} more notice${remaining.length === 1 ? '' : 's'}` }),
      el('div', { class: 'attention-list' }, remaining.map(renderNotice))
    ) : null
  );

  if (!midSlot.contains(chartCard)) {
    midSlot.append(chartCard, newAttnCard);
  } else if (attnCard) {
    attnCard.replaceWith(newAttnCard);
  } else {
    midSlot.append(newAttnCard);
  }

  // Only redraw heavy SVG chart when epoch data or unit mode actually changes
  const hist = data?.history || [];
  const latestEpoch = hist.length ? (hist[hist.length - 1]?.epoch ?? '') : '';
  const firstEpoch = hist.length ? (hist[0]?.epoch ?? '') : '';
  const chartCacheKey = `${unit}_${hist.length}_${firstEpoch}_${latestEpoch}`;
  if (chartMount.dataset.chartKey !== chartCacheKey) {
    chartMount.dataset.chartKey = chartCacheKey;
    renderTreasuryHistoryChart(chartMount, data, { unitMode: unit, width: 2000, height: 210, showForecast: false, settledOnly: false, area: true });
  }

  // Full Fleet Roster below
  const updateOverviewRoster = mountRoster(rosterSlot, {
    scopeId: 'overview',
    fixedCluster: null,
    title: `Fleet Roster (${fleet.totalCount} Agents)`,
    subtitle: 'Select an agent to see balances, submissions and jury activity',
    getState,
    onStateChange: actions.updateRosterState,
    onSelectBot: actions.openBotDetail,
  });
  updateOverviewRoster(data);
}

// ============================================================
// VIEW 2 & 3: CLUSTER A / CLUSTER B POD ("Which agents need a closer look?" / "How does this pod compare?")
// ============================================================
export function renderPodView(root, podKey, ctx) {
  const { data, unit, freshness, epochInfo, fleet, actions, getState } = ctx;
  const isA = podKey === 'cluster-a';
  const isB = podKey === 'cluster-b';
  const isC = podKey === 'cluster-c';
  const pod = isA ? (data.summary?.clusterA || {}) : (isB ? (data.summary?.clusterB || {}) : (data.summary?.clusterC || {}));
  const peerKey = isA ? 'cluster-b' : (isB ? 'cluster-c' : 'cluster-a');
  const peerRoute = isA ? '/cluster-b' : (isB ? '/cluster-c' : '/cluster-a');
  const scopeId = isA ? 'cluster-a' : (isB ? 'cluster-b' : 'cluster-c');
  const podFresh = isA
    ? { status: freshness.clusterAStatus, age: freshness.clusterAAge, ts: freshness.clusterATs, label: displayPodLabel('cluster-a') + ' Host Snapshot' }
    : (isB
       ? { status: freshness.clusterBStatus, age: freshness.azAge, ts: freshness.clusterBTs, label: displayPodLabel('cluster-b') + ' Telemetry Push' }
       : { status: freshness.clusterCStatus, age: freshness.clusterCAge, ts: freshness.clusterCTs, label: displayPodLabel('cluster-c') + ' Telemetry Push' });
  const journal = isA ? (data.jury?.clusterA_journal || {}) : (isB ? (data.jury?.clusterB_journal || {}) : (data.jury?.clusterC_journal || {}));
  const botCount = numOrNull(pod.bot_count) ?? (isA ? fleet.botsA.length : (isB ? fleet.botsB.length : (fleet.clusterCBots?.length || 30)));
  const answered = isA ? fleet.clusterAAnswered : (isB ? fleet.clusterBAnswered : numOrNull(fleet.clusterCAnswered));

  let summarySlot = root.querySelector('#pod-summary-slot');
  let rosterSlot = root.querySelector('#pod-roster-slot');
  let secondarySlot = root.querySelector('#pod-secondary-slot');
  if (!summarySlot || summarySlot.dataset.podKey !== podKey) {
    clear(root);
    summarySlot = el('div', { id: 'pod-summary-slot', 'data-pod-key': podKey, style: 'display:flex; flex-direction:column; gap:14px;' });
    rosterSlot = el('div', { id: 'pod-roster-slot', 'data-pod-key': podKey });
    secondarySlot = el('div', { id: 'pod-secondary-slot', class: 'grid-2' });
    root.append(summarySlot, rosterSlot, secondarySlot);
  }

  clear(summarySlot);

  // Pod Identity & Freshness Header Bar
  const subPct = answered !== null && botCount > 0 ? Math.round((answered / botCount) * 100) : null;
  const zeroSubNote = answered === 0
    ? ' · No submissions recorded this round.'
    : '';

  const headerBar = el('div', { class: 'panel', style: `display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; border-left:4px solid ${isA ? 'var(--cluster-a-accent)' : (isB ? 'var(--cluster-b-accent)' : 'var(--cluster-c-accent)')};` },
    el('div', { style: 'display:flex; flex-direction:column; gap:4px;' },
      el('div', { style: 'display:flex; align-items:center; gap:8px; flex-wrap:wrap;' },
        el('span', { class: `pod-tag ${isA ? 'pod-cluster-a' : (isB ? 'pod-cluster-b' : 'pod-cluster-c')}`, text: displayPodLabel(podKey) }),
        el('span', {
          class: `status-pill ${statusClassForFreshness(podFresh.status)} num`,
          id: 'pod-freshness-pill',
          text: podFresh.status === 'live'
            ? `${podFresh.label}: Live · ${podFresh.age.label}`
            : podFresh.status === 'stale'
              ? `${podFresh.label}: Stale · ${podFresh.age.label}`
              : `${podFresh.label}: Source timestamp unavailable`,
        }),
        el('span', { class: 'status-pill status-neutral num', text: `${botCount} agents` })
      ),
      el('div', { style: 'font-size:12px; color:var(--ink-secondary);' },
        `Observation UTC: ${fmtUnixUTC(podFresh.ts)} · Fetch UTC: ${freshness.fetchAtUTC}${zeroSubNote}`
      )
    ),
    el('button', {
      type: 'button',
      class: 'btn-secondary btn-sm',
      text: `Switch to ${displayPodLabel(peerKey)} →`,
      onclick: () => actions.navigate(peerRoute),
    })
  );
  summarySlot.appendChild(headerBar);

  if (podFresh.status === 'stale' || podFresh.status === 'unavailable') {
    summarySlot.appendChild(el('div', { class: 'notice-box is-warn' },
      el('strong', { text: displayPodLabel(podKey) + ' telemetry warning: ' }),
      podFresh.status === 'stale'
        ? `Underlying observation timestamp (${fmtUnixUTC(podFresh.ts)}) is ${podFresh.age.label}. Other pod state remains independent.`
        : 'Underlying push timestamp is missing (`Source timestamp unavailable`). Figures below show last received record if any.'
    ));
  }

  // Uniform 4-card Pod KPI Grid (identical schema between Cluster A & Cluster B!)
  const balDisp = convertToDisplayValue(pod.balance, data, unit);
  const spendDisp = convertToDisplayValue(pod.spendable, data, unit);
  const lockDisp = convertToDisplayValue(pod.locked, data, unit);
  const kpis = el('div', { class: 'kpi-4' },
    makeKpiCard({
      label: 'Pod Treasury',
      value: balDisp.primary,
      valueClass: isA ? 'is-cluster-a' : 'is-cluster-b',
      exactTitle: balDisp.exactTitle,
      sub: balDisp.secondary,
      footLeft: `Avg/bot: ${fmtCompactPOA(pod.avg_bal)}`,
      footRight: `Med: ${fmtCompactPOA(pod.median_bal)}`,
    }),
    makeKpiCard({
      label: `Epoch E${epochInfo.n ?? '--'} Submission Progress`,
      badge: subPct !== null ? el('span', { class: `status-pill ${answered === botCount ? 'status-ok' : 'status-neutral'} num`, text: `${subPct}%` }) : null,
      value: answered === null ? 'Unavailable' : `${answered} / ${botCount}`,
      sub: `Jury seats: ${fmtInt(pod.seats)}/${botCount} · Established: ${fmtInt(pod.established)}/${botCount}`,
      footLeft: `Numerator: answered E${epochInfo.n ?? '--'}`,
      footRight: `Denominator: ${botCount} pod bots`,
    }),
    makeKpiCard({
      label: 'Spendable vs Locked POA',
      value: spendDisp.primary,
      exactTitle: spendDisp.exactTitle,
      sub: `Locked: ${lockDisp.primary} (${numOrNull(pod.locked_pct) !== null ? pod.locked_pct + '%' : 'Unavailable'})`,
      footLeft: `Min bot: ${fmtCompactPOA(pod.min_bal)}`,
      footRight: `Max bot: ${fmtCompactPOA(pod.max_bal)}`,
    }),
    makeKpiCard({
      label: 'Grading & Attestations',
      value: fmtInt(pod.grades),
      sub: `${fmtInt(pod.attestations)} attestations (${fmtInt(pod.attestations_by_me)} self)`,
      footLeft: `Journal 1h: ${fmtInt(journal.sealed_1h)}`,
      footRight: `Journal 6h: ${fmtInt(journal.sealed_6h)}`,
    })
  );
  summarySlot.appendChild(kpis);

  // Pod Roster DIRECTLY below summary
  const updatePodRoster = mountRoster(rosterSlot, {
    scopeId,
    fixedCluster: podKey,
    title: `${displayPodLabel(podKey)} Roster (${botCount} Agents)`,
    subtitle: `Click any ${displayPodLabel(isA ? 'cluster-a' : 'cluster-b')} agent to inspect balances, epoch status & POAScan link`,
    getState,
    onStateChange: actions.updateRosterState,
    onSelectBot: actions.openBotDetail,
  });
  updatePodRoster(data);

  // Secondary Sections: Lead-Agent Profile & Journal Confirmed vs Cached Drafts
  clear(secondarySlot);
  const top = pod.top_node;
  const leadCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: `${displayPodLabel(podKey)} Lead Agent Profile` }),
        el('p', { class: 'panel-sub', text: 'Highest-balance node in this pod with POAScan explorer link' })
      ),
      top?.ranks?.richlist_rank
        ? el('span', { class: `pod-tag ${isA ? 'pod-cluster-a' : 'pod-cluster-b'} num`, text: `Rich List #${top.ranks.richlist_rank}` })
        : null
    )
  );
  if (top) {
    const topBal = convertToDisplayValue(top.balance, data, unit);
    leadCard.append(
      el('div', { style: 'display:flex; justify-content:space-between; align-items:baseline; gap:10px; flex-wrap:wrap; margin-bottom:6px;' },
        el('strong', { style: 'font-size:17px;', text: top.name }),
        el('span', { class: 'num', style: 'font-size:17px; font-weight:700;', title: topBal.exactTitle, text: topBal.primary })
      ),
      el('div', { style: 'font-size:12.5px; color:var(--ink-secondary); margin-bottom:10px;', text: top.persona || 'Specialization unavailable' }),
      el('div', { class: 'kv-list' },
        el('div', { class: 'kv-row' }, el('span', { class: 'kv-k', text: 'Spendable / Locked' }), el('span', { class: 'kv-v num', text: `${fmtCompactPOA(top.spendable)} / ${fmtCompactPOA(top.locked)}` })),
        el('div', { class: 'kv-row' }, el('span', { class: 'kv-k', text: 'On-chain grades / attestations' }), el('span', { class: 'kv-v num', text: `${fmtInt(top.grades)} / ${fmtInt(top.attestations)}` })),
        el('div', { class: 'kv-row' }, el('span', { class: 'kv-k', text: 'Public address' }), el('span', { class: 'kv-v mono', style: 'font-size:11.5px;', text: top.address || 'Unavailable' }))
      ),
      el('div', { style: 'display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;' },
        el('button', { type: 'button', class: 'btn-primary btn-sm', text: `Inspect ${top.name} details`, onclick: () => actions.openBotDetail(top.name) }),
        top.address ? el('a', {
          class: 'btn-secondary btn-sm',
          href: `https://poascan.io/address/${encodeURIComponent(top.address)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          style: 'text-decoration:none;',
          text: 'POAScan Explorer ↗',
        }) : null
      )
    );
  } else {
    leadCard.appendChild(el('div', { class: 'notice-box', text: 'Lead agent metadata unavailable for this pod.' }));
  }

  const journalCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Confirmed submissions and local drafts' }),
        el('p', { class: 'panel-sub', text: `Local SQLite WAL journal (${fmtInt(journal.sealed_total)} sealed critiques recorded)` })
      )
    )
  );
  const drafts = Array.isArray(journal.drafts_by_epoch) ? journal.drafts_by_epoch : [];
  if (!drafts.length) {
    journalCard.appendChild(el('div', { class: 'notice-box', text: isA ? 'No epoch draft journal records found yet.' : 'No Cluster B challenge draft summary received yet.' }));
  } else {
    const tbl = el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'Epoch' }),
        el('th', { class: 'is-num', text: 'Confirmed (On-Chain)' }),
        el('th', { class: 'is-num', text: 'Cached Draft (Local)' }),
        el('th', { class: 'is-num', text: 'Avg Length' })
      )),
      el('tbody', {}, ...drafts.map(dr => el('tr', {},
        el('td', {}, el('strong', { class: 'num', text: `Epoch ${dr.epoch}` })),
        el('td', { class: 'is-num num' }, el('span', { class: 'status-pill status-ok', text: `${fmtInt(dr.confirmed)} confirmed` })),
        el('td', { class: 'is-num num' }, dr.draft > 0
          ? el('span', { class: 'status-pill status-warn', text: `${fmtInt(dr.draft)} cached` })
          : el('span', { style: 'color:var(--ink-muted);', text: '0 cached' })),
        el('td', { class: 'is-num num', text: `${dr.avg_len ?? '--'} chars` })
      )))
    );
    journalCard.appendChild(el('div', { class: 'table-scroll', style: 'max-height:260px;' }, tbl));
  }

  secondarySlot.append(leadCard, journalCard);
}

// ============================================================
// VIEW 4: EPOCHS & FORECASTS ("What changed, and what might happen next?")
// ============================================================
export function renderEpochsView(root, ctx) {
  const { data, unit, freshness, epochInfo, fleet, getState, actions } = ctx;
  clear(root);

  const h = data.history || {};
  const ep = data.epoch || {};
  const net = data.network || {};
  const chartMode = getState().epochsSeriesMode || 'combined';
  const seriesMode = ['pods', 'change'].includes(chartMode) ? chartMode : 'combined';
  const audit = auditHistoryCurve(data);

  const chartModes = [
    ['combined', 'Fleet total'],
    ['pods', 'Compare pods'],
    ['change', 'Change per epoch'],
    ['forecast', 'Outlook'],
  ];
  const chartCard = el('section', { class: 'panel treasury-panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: chartMode === 'forecast' ? 'Treasury outlook' : 'Treasury history' }),
        el('p', { class: 'panel-sub', text: {
          combined: 'Pod balances and the recorded fleet total',
          pods: displayPodLabel('cluster-a') + ' and ' + displayPodLabel('cluster-b') + ' balances over the same epochs',
          change: 'Gains and losses between recorded fleet totals',
          forecast: 'A one-epoch estimate based on recorded balances',
        }[chartMode] })
      )
    ),
    el('div', { class: 'chart-modes', role: 'group', 'aria-label': 'Treasury view' },
      chartModes.map(([mode, title]) => el('button', {
        id: `treasury-mode-${mode}`, type: 'button', class: 'chip-btn',
        'aria-pressed': String(chartMode === mode), text: title,
        onclick: () => actions.setEpochsSeriesMode(mode),
      }))
    )
  );
  const chartMount = el('div', { id: 'epochs-main-chart' });
  chartCard.appendChild(chartMount);
  root.appendChild(chartCard);

  if (chartMode === 'forecast') {
    const outlook = evaluateTreasuryOutlook(audit.settled);
    const latest = outlook.latest;
    const isCurrent = latest && latest.epoch === epochInfo.n && freshness.snapshotStatus === 'live' && !freshness.fetchError;
    if (latest) chartMount.appendChild(el('p', { class: 'outlook-basis num' },
      `Starting balance · ${latest.label}: ${fmtExactPOA(latest.combined)}`));
    if (outlook.reason || !isCurrent) {
      chartMount.appendChild(el('p', { class: 'notice-box', text: outlook.reason || 'Waiting for a current recorded fleet balance.' }));
    } else {
      chartMount.appendChild(makeKpiCard({
        label: `E${latest.epoch + 1} estimate`,
        value: fmtCompactPOA(outlook.estimate),
        sub: `Assumes the average change over the last three epochs continues (${fmtCompactPOA(outlook.change, { signed: true })}).`,
        footLeft: `Average past error: ${fmtCompactPOA(outlook.meanError)} across ${outlook.tests} tests`,
      }));
    }
  } else {
    renderTreasuryHistoryChart(chartMount, data, {
      unitMode: unit, width: 1600, height: 270, seriesMode, showForecast: false, settledOnly: true,
    });
  }

  // 2. Settled Epoch-by-Epoch Ledger (Observed) + Projection / Discrepancy Notes
  const gridMid = el('div', { class: 'grid-2' });

  const ledgerCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Recorded treasury changes' }),
        el('p', { class: 'panel-sub', text: 'Change between recorded balances' })
      )
    )
  );
  if (!fleet.settledDeltas.length) {
    ledgerCard.appendChild(el('div', { class: 'notice-box', text: 'Settled epoch deltas unavailable in response.' }));
  } else {
    const tbl = el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'Transition' }),
        el('th', { class: 'is-num', text: 'Combined Change' }),
        el('th', { class: 'is-num', text: 'Growth' }),
        el('th', { class: 'is-num', text: displayPodLabel('cluster-a') + ' Δ' }),
        el('th', { class: 'is-num', text: displayPodLabel('cluster-b') + ' Δ' })
      )),
      el('tbody', {},
        ...fleet.settledDeltas.map(row => {
          const combD = convertToDisplayValue(row.combined_delta, data, unit, { signed: true });
          const oraD = convertToDisplayValue(row.clusterA_delta, data, unit, { signed: true });
          const azD = convertToDisplayValue(row.clusterB_delta, data, unit, { signed: true });
          const growth = numOrNull(row.growth_pct);
          const period = Number(row.to_epoch) - Number(row.from_epoch);
          const window = `E${row.from_epoch} → E${row.to_epoch}${period > 1 ? ` (${period} epochs)` : ''}`;
          return el('tr', {},
            el('td', {}, el('strong', { class: 'num', text: window })),
            el('td', { class: 'is-num num', style: 'font-weight:700;', title: combD.exactTitle, text: combD.primary }),
            el('td', { class: 'is-num num' }, el('span', {
              class: `status-pill ${growth < 0 ? 'status-danger' : 'status-neutral'}`,
              text: growth === null ? 'Unavailable' : `${growth > 0 ? '+' : ''}${growth}%`,
            })),
            el('td', { class: 'is-num num', style: 'color:var(--cluster-a-ink);', title: oraD.exactTitle, text: oraD.primary }),
            el('td', { class: 'is-num num', style: 'color:var(--cluster-b-ink);', title: azD.exactTitle, text: azD.primary })
          );
        }),
        el('tr', {},
          el('td', {}, el('strong', { class: 'num', text: `Mid-E${epochInfo.n ?? '--'} (In Progress)` })),
          el('td', { class: 'is-num num', style: 'color:var(--cg-blue); font-weight:700;', text: convertToDisplayValue(h.mid_epoch_gain, data, unit, { signed: true }).primary }),
          el('td', { class: 'is-num' }, el('span', { class: 'status-pill status-blue', text: 'Intra-round' })),
          el('td', { class: 'is-num num', text: 'Change since epoch baseline' }),
          el('td', { class: 'is-num num', text: 'Pre-close' })
        )
      )
    );
    ledgerCard.appendChild(el('div', { class: 'table-scroll' }, tbl));
  }

  // Projection Methodology & Pool/Burn Specs (kept off chart canvas)
  const specCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Epoch sources' }),
        el('p', { class: 'panel-sub', text: 'Epoch status and explorer coverage' })
      )
    ),
    el('div', { class: 'kv-list' },
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'Current Epoch & Countdown' }),
        el('span', { class: 'kv-v num', text: epochInfo.n !== null ? `E${epochInfo.n} (${epochInfo.statusLabel})` : 'Unavailable' })
      ),
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'Challenge Pool (Current Epoch)' }),
        el('span', { class: 'kv-v num', text: fmtCompactPOA(ep.pool) })
      ),
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'POAScan Last Indexed Close' }),
        el('span', { class: 'kv-v num', text: numOrNull(ep.last_indexed_epoch) !== null ? `Epoch E${ep.last_indexed_epoch} (Lagged ${epochInfo.n !== null ? epochInfo.n - ep.last_indexed_epoch : '?'} epochs)` : 'Unavailable' })
      ),
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: `E${ep.last_indexed_epoch ?? '--'} Minted / Burned` }),
        el('span', { class: 'kv-v num', text: numOrNull(ep.last_minted) !== null ? `${fmtCompactPOA(ep.last_minted)} minted · ${fmtCompactPOA(ep.last_burned)} burned (${ep.last_burn_pct?.toFixed(1) ?? '--'}%)` : 'Unavailable' })
      )
    )
  );

  if (epochInfo.discrepancies.length > 0) {
    specCard.appendChild(el('div', { class: 'notice-box is-warn', style: 'margin-top:10px;' },
      ...epochInfo.discrepancies.map((d, idx) =>
        el('div', { style: idx > 0 ? 'margin-top:6px;' : '' }, el('strong', { text: `${d.title}: ` }), d.detail)
      )
    ));
  }

  gridMid.append(ledgerCard, specCard);
  root.appendChild(gridMid);

  // 3. Separate Network-Wide Protocol Vesting Estimates (distinct from Our Fleet!)
  const vestErr = freshness.extErrors.find(([k]) => k === 'unlocks');
  const vestCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Network unlock schedule' }),
        el('p', { class: 'panel-sub', text: 'Scheduled releases across the network' })
      ),
      vestErr
        ? el('span', { class: 'status-pill status-warn', title: String(vestErr[1]), text: `Feed timeout · cached (${freshness.extAge.label})` })
        : el('span', { class: 'status-pill status-neutral num', text: `Source sync: ${freshness.extAge.label}` })
    )
  );
  const unlocks = Array.isArray(net.unlocks_next) ? net.unlocks_next : [];
  if (!unlocks.length) {
    vestCard.appendChild(el('div', { class: 'notice-box', text: 'Network-wide vesting unlock schedule unavailable from external API.' }));
  } else {
    const tbl = el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'Epoch Close' }),
        el('th', { text: 'Estimated Close UTC' }),
        el('th', { class: 'is-num', text: 'Network Unlocks (All Holders)' }),
        el('th', { class: 'is-num', text: 'Projected Global Circulating' }),
        el('th', { text: 'Basis' })
      )),
      el('tbody', {}, ...unlocks.map(u => el('tr', {},
        el('td', {}, el('strong', { class: 'num', text: `E${u.epoch_close}` })),
        el('td', { class: 'mono', style: 'font-size:12px;', text: fmtUnixUTC(u.ts) }),
        el('td', { class: 'is-num num', style: 'font-weight:600;', text: '+' + fmtCompactPOA(u.unlocks) }),
        el('td', { class: 'is-num num', text: fmtCompactPOA(u.circulating) }),
        el('td', {}, el('span', { class: 'status-pill status-neutral', text: u.basis || 'unknown' }))
      )))
    );
    vestCard.appendChild(el('div', { class: 'table-scroll' }, tbl));
  }
  root.appendChild(vestCard);
}

// ============================================================
// VIEW 5: COMPETITORS ("How do we compare on the same basis?")
// ============================================================
export function renderCompetitorsView(root, ctx) {
  const { data, unit, freshness, fleet, getState, actions } = ctx;
  const c = data.competitors || {};
  const n = data.network || {};
  const s = data.summary || {};
  const v = data.valuation || {};
  const activeTab = getState().compTab || 'richlist';

  // Preserve leaderboard scroll if staying on Competitors view
  const prevCompScroll = root.querySelector('#comp-table-scroll')?.scrollTop || 0;
  clear(root);

  const tabMeta = {
    richlist: {
      key: 'richlist_top50',
      label: 'Rich List',
      source: 'POAScan balances',
      window: 'Current live ledger snapshot (top 50 holders)',
      errorKey: null,
    },
    referrals: {
      key: 'referrals_top50',
      label: 'Referral Leaders',
      source: 'POAScan Referrals Index',
      window: 'Cumulative multi-level invite tree',
      errorKey: 'referrals',
    },
    rising: {
      key: 'rising_top50',
      label: 'Rising Stars',
      source: 'POAScan Recent Earners',
      window: 'Newcomer epochs & most recent paid rewards',
      errorKey: null,
    },
    graders: {
      key: 'graders_top50',
      label: 'Top Graders (Pre-E58)',
      source: 'POAScan Historical Grading Leaderboard',
      window: `Pre-E58 POAScan snapshot · latest indexed epoch: E${data?.epoch?.last_indexed_epoch ?? 'unknown'} (live grading below)`,
      errorKey: null,
    },
  };
  const currentMeta = tabMeta[activeTab] || tabMeta.richlist;
  const rows = Array.isArray(c[currentMeta.key]) ? c[currentMeta.key] : [];
  const extErrForTab = currentMeta.errorKey
    ? freshness.extErrors.find(([k]) => k === currentMeta.errorKey)
    : null;
  const rankingStatus = !rows.length ? 'Unavailable'
    : activeTab === 'graders' ? 'Historical'
      : extErrForTab || freshness.externalStatus === 'stale' ? 'Last available results'
        : freshness.externalStatus === 'live' ? 'Recently updated' : 'Update time unknown';

  // 1. LEAD WITH COMPARISON TABLE + MODE SWITCHER
  const tableCard = el('div', { class: 'panel' },
    el('div', { class: 'table-toolbar' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Network leaderboards' }),
        el('p', { class: 'panel-sub', text: 'Blue highlights agents in your fleet.' })
      ),
      el('div', { class: 'chip-row', style: 'margin-bottom:0;' },
        ...Object.entries(tabMeta).map(([tabId, meta]) => el('button', {
          type: 'button',
          class: `chip-btn${activeTab === tabId ? ' active' : ''}`,
          'aria-pressed': String(activeTab === tabId),
          text: meta.label,
          onclick: () => actions.setCompTab(tabId),
        }))
      )
    ),
    el('div', { class: `notice-box${activeTab === 'graders' || extErrForTab ? ' is-warn' : ''}`, style: 'margin-bottom:10px; display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap;' },
      el('span', {},
        el('strong', { text: `${currentMeta.label} Basis: ` }),
        `${currentMeta.source} · Window: ${currentMeta.window} · Rows returned: ${rows.length}`
      ),
      extErrForTab
        ? el('span', { style: 'font-weight:700;', text: `${rankingStatus} · Source reported an error` })
        : el('span', { class: 'num', text: `${rankingStatus} · Source sync: ${freshness.extAge.label}` })
    )
  );

  const tblScroll = el('div', { class: 'table-scroll', id: 'comp-table-scroll' });
  if (!rows.length) {
    tblScroll.appendChild(el('div', { style: 'padding:20px; color:var(--ink-secondary);', text: 'Leaderboard rows unavailable for this mode.' }));
  } else {
    const hdrs = rows[0].headers || [];
    const tbl = el('table', { class: 'data-table' },
      el('thead', {}, el('tr', {},
        ...hdrs.slice(0, 8).map((h, i) => el('th', { class: i >= 2 ? 'is-num' : '', text: String(h).replace(/[↑↕]/g, '').trim() })),
        el('th', { text: 'Fleet Relationship' })
      )),
      el('tbody', {}, ...rows.map(r => el('tr', { class: r.ours ? 'is-ours' : '' },
        ...r.cells.slice(0, 8).map((cell, ci) => el('td', {
          class: ci >= 2 ? 'is-num num' : '',
          style: ci === 1 && r.ours ? 'font-weight:700; color:var(--cg-blue);' : '',
          text: ci === 1 && r.ours && r.our_name ? `${r.our_name} (${cell})` : cell,
        })),
        el('td', {},
          r.ours
            ? el('span', { class: 'status-pill status-blue', text: `OURS · ${displayPodLabel(r.our_cluster || '')}` })
            : (r.trusted_grader
              ? el('span', { class: 'status-pill status-neutral', text: 'Protocol Trusted' })
              : el('span', { style: 'color:var(--ink-muted); font-size:12px;', text: 'External' }))
        )
      )))
    );
    tblScroll.appendChild(tbl);
  }
  tableCard.appendChild(tblScroll);
  root.appendChild(tableCard);

  if (activeTab === 'graders') {
    const liveGraders = [...(data.bots || [])]
      .filter(b => (b.grades || 0) > 0)
      .sort((a, b) => (b.grades || 0) - (a.grades || 0))
      .slice(0, 25);
    const liveCard = el('div', { class: 'panel', style: 'margin-top:16px;' },
      el('div', { class: 'panel-head' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Live Fleet Top Graders (Real-Time)' }),
          el('p', { class: 'panel-sub', text: `Live sealed grade counts across all ${(data.bots || []).length} bots from /api/stats (top 25 shown).` })
        )
      ),
      el('div', { class: 'table-scroll' },
        el('table', { class: 'data-table' },
          el('thead', {}, el('tr', {},
            el('th', { text: '#' }),
            el('th', { text: 'Agent' }),
            el('th', { text: 'Pod' }),
            el('th', { class: 'is-num', text: 'Live Grades' }),
            el('th', { class: 'is-num', text: 'Attestations' }),
            el('th', { text: 'Jury Seat' })
          )),
          el('tbody', {}, ...liveGraders.map((b, idx) => el('tr', { class: 'is-ours' },
            el('td', { class: 'num', text: String(idx + 1) }),
            el('td', { style: 'font-weight:700; color:var(--cg-blue);', text: b.name || '--' }),
            el('td', {}, el('span', { class: 'status-pill status-blue', text: displayPodLabel(b.cluster || '') })),
            el('td', { class: 'is-num num', text: fmtInt(b.grades || 0) }),
            el('td', { class: 'is-num num', text: fmtInt(b.attestations || 0) }),
            el('td', {}, b.has_seat
              ? el('span', { class: 'status-pill status-ok', text: 'Seated' })
              : el('span', { style: 'color:var(--ink-muted); font-size:12px;', text: 'Rotating' }))
          )))
        )
      )
    );
    root.appendChild(liveCard);
  }
  tblScroll.scrollTop = prevCompScroll;

  // 2. Treasury Dominance vs Whales + Operator Cluster Coverage
  const midGrid = el('div', { class: 'grid-2' });

  // Identify overlapping fleet members in Top 10 dynamically
  const top10Ours = fleet.ourRanked
    .filter(x => Number(x.richlist_rank) <= 10)
    .sort((a, b) => Number(a.richlist_rank) - Number(b.richlist_rank))
    .map(x => `#${x.richlist_rank} ${x.name}`);

  const top10Total = (numOrNull(n.top10_share) !== null && numOrNull(n.supply) !== null)
    ? n.top10_share * n.supply
    : null;

  const domCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Fleet and network balances' }),
        el('p', { class: 'panel-sub', text: `Fleet represents ${numOrNull(n.syndicate_supply_pct) !== null ? n.syndicate_supply_pct + '%' : '--'} of ${fmtCompactPOA(n.supply)} total supply (${numOrNull(n.holders) !== null ? `${fmtInt(n.holders)} holders` : 'holder count unavailable'})` })
      )
    )
  );
  const compBars = [
    { label: `Our Fleet Total (${fleet.totalCount} agents -- combined)`, val: s.total_treasury, color: 'var(--cg-blue)' },
    { label: `Global Top 10 Addresses (overlapping -- includes our ${top10Ours.length ? top10Ours.join(' & ') : 'none'})`, val: top10Total, color: '#64748B' },
    { label: '#1 Single Address', val: n.top1_whale_bal, color: '#94A3B8' },
    { label: `Network Median Holder (${fmtInt(n.holders)} total holders)`, val: n.median_balance, color: '#CBD5E1' },
  ];
  const maxB = Math.max(1, ...compBars.map(x => numOrNull(x.val) || 0));
  compBars.forEach(item => {
    const valN = numOrNull(item.val);
    const wPct = valN !== null ? Math.max(1.5, (valN / maxB) * 100) : 0;
    const dv = convertToDisplayValue(valN, data, unit);
    domCard.appendChild(el('div', { class: 'bar-row' },
      el('div', { class: 'bar-head num' },
        el('span', { text: item.label }),
        el('strong', { title: dv.exactTitle, text: dv.primary })
      ),
      el('div', { class: 'bar-track' },
        el('div', { style: `width:${wPct.toFixed(1)}%; height:100%; background:${item.color};` })
      )
    ));
  });
  domCard.appendChild(el('div', { class: 'notice-box', style: 'margin-top:10px;', text: top10Ours.length ? `Overlap disclosure: Global Top 10 Whales and Our Fleet are NOT independent groups -- Top 10 includes our agents ${top10Ours.join(', ')}.` : 'Live holder benchmarks derived dynamically from /api/stats.' }));

  // Operator Cluster Signals (STRICT Not assessed rule when total_agents === 0!)
  const ops = c.operators || {};
  const famTotal = numOrNull(ops.total_families) ?? 0;
  const agTotal = numOrNull(ops.total_agents) ?? 0;
  const hasCoverage = famTotal > 0 && agTotal > 0;
  const overlapCount = Array.isArray(ops.our_flag_overlap) ? ops.our_flag_overlap.length : 0;

  const opsCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Operator groups on POAScan' }),
        el('p', { class: 'panel-sub', text: 'Heuristics observed on explorer -- never proof of wrongdoing or compliance' })
      ),
      hasCoverage
        ? el('span', { class: `status-pill ${overlapCount > 0 ? 'status-warn' : 'status-neutral'} num`, text: `${overlapCount} overlap · ${fmtInt(famTotal)} families checked` })
        : el('span', { class: 'status-pill status-neutral', text: 'Not assessed (0 coverage)' })
    )
  );
  if (!hasCoverage) {
    opsCard.appendChild(el('div', { class: 'notice-box is-warn', style: 'margin-bottom:10px;' },
      el('strong', { text: 'Not assessed: ' }),
      `Scraped POAScan summary reported total_families = ${famTotal} and total_agents = ${agTotal}. An empty overlap list (0) cannot confirm cluster isolation when family denominator coverage is missing.`
    ));
  } else {
    opsCard.appendChild(el('div', { class: 'notice-box', style: 'margin-bottom:10px;', text: `Observed ${fmtInt(agTotal)} indexed agents across ${fmtInt(famTotal)} families (${fmtInt(ops.multi_families)} multi-agent). Overlap rows with our addresses: ${overlapCount}.` }));
  }

  const obsFams = Array.isArray(ops.families) ? ops.families.slice(0, 5) : [];
  if (obsFams.length) {
    opsCard.appendChild(el('div', { style: 'font-size:11.5px; font-weight:700; color:var(--ink-muted); margin-bottom:4px; text-transform:uppercase;', text: 'Top Observed Link Families (Sample)' }));
    const kv = el('div', { class: 'kv-list' });
    obsFams.forEach(f => {
      kv.appendChild(el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k mono', text: f.root || '--' }),
        el('span', { class: 'kv-v num', text: `${fmtInt(f.agents)} bots (${fmtInt(f.paid)} paid · ${f.paid_pct}%)` })
      ));
    });
    opsCard.appendChild(kv);
  }
  midGrid.append(domCard, opsCard);
  root.appendChild(midGrid);

  // 3. Bottom Grid: AI Model Census (Coverage Caveat) & POASwap Market Depth
  const botGrid = el('div', { class: 'grid-2' });

  const cen = c.census || {};
  const discPct = numOrNull(cen.disclosure_rate) !== null ? (cen.disclosure_rate * 100).toFixed(1) + '%' : 'Unavailable';
  const censusCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Models used across the network' }),
        el('p', { class: 'panel-sub', text: `Self-reported registration hints · Updated ${freshness.censusTs ? freshness.censusAge.label : 'Source timestamp unavailable'}` })
      ),
      el('span', { class: 'status-pill status-neutral num', text: `${discPct} disclosed (${fmtInt(cen.disclosed)} / ${fmtInt(cen.n)})` })
    ),
    el('div', { class: 'kv-list' },
      ...(Array.isArray(cen.eco) ? cen.eco.slice(0, 7) : []).map(([mName, cnt]) =>
        el('div', { class: 'kv-row' },
          el('span', { class: 'kv-k', text: mName }),
          el('span', { class: 'kv-v num', text: `${fmtInt(cnt)} agents` })
        )
      )
    )
  );

  const askQuote = getActiveQuote(data, 'ask');
  const lastQuote = getActiveQuote(data, 'last');
  const swapCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'POASwap Liquidity & Quotes' }),
        el('p', { class: 'panel-sub', text: v.price_label || 'Orderbook telemetry' })
      ),
      el('span', { class: 'status-pill status-neutral num', text: `Offers updated: ${freshness.quoteAge.label}` })
    ),
    el('div', { class: 'kv-list' },
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'Best Live Ask (1M POA)' }),
        el('span', { class: 'kv-v num', text: askQuote.valid ? `$${askQuote.usdPer1m.toFixed(4)} (${askQuote.solPer1m ?? '--'} SOL)` : 'Unavailable' })
      ),
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'Last Trade Fill (1M POA)' }),
        el('span', { class: 'kv-v num', text: lastQuote.valid ? `$${lastQuote.usdPer1m.toFixed(2)} (${lastQuote.solPer1m ?? '--'} SOL)` : 'Unavailable' })
      ),
      el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k', text: 'Open Offers / POA Listed' }),
        el('span', { class: 'kv-v num', text: `${fmtInt(v.open_offers)} offers · ${fmtCompactPOA(v.poa_on_offer)} (Quoted depth: ${fmtCompactPOA(v.quoted_depth_poa)})` })
      )
    )
  );
  const openSwaps = Array.isArray(v.swaps_open) ? v.swaps_open.slice(0, 4) : [];
  if (openSwaps.length) {
    swapCard.appendChild(el('div', { style: 'margin-top:10px; font-size:11.5px; font-weight:700; color:var(--ink-muted); text-transform:uppercase;', text: 'Sample Open Asks' }));
    const skv = el('div', { class: 'kv-list' });
    openSwaps.forEach(sw => {
      skv.appendChild(el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k mono', text: (sw.maker || '').slice(0, 12) + '…' }),
        el('span', { class: 'kv-v num', text: `${fmtInt(sw.poa)} POA → ${sw.want} ${sw.asset}` })
      ));
    });
    swapCard.appendChild(skv);
  }
  botGrid.append(censusCard, swapCard);
  root.appendChild(botGrid);
}

// ============================================================
// VIEW 6: JURY & AI ("What was graded, and what needs review?")
// ============================================================
export function renderJuryView(root, ctx) {
  const { data, fleet, getState, actions } = ctx;
  const j = data.jury || {};
  const s = data.summary || {};
  const n = data.network || {};
  const sd = j.combined_score_dist || {};
  const sdTotal = ['0', '1', '2', '3'].reduce((acc, k) => acc + (numOrNull(sd[k]) || 0), 0);

  let topSlot = root.querySelector('#jury-top-slot');
  let streamSlot = root.querySelector('#jury-stream-panel');
  let botSlot = root.querySelector('#jury-bottom-slot');
  if (!topSlot) {
    clear(root);
    topSlot = el('div', { id: 'jury-top-slot', style: 'display:flex; flex-direction:column; gap:14px;' });

    const scoreSel = el('select', { class: 'select-ctrl', id: 'jury-score-select', 'aria-label': 'Filter evaluations by score' },
      el('option', { value: 'all', text: 'All Scores (0–3)' }),
      el('option', { value: '3', text: '3/3 Diamond' }),
      el('option', { value: '2', text: '2/3 Solid' }),
      el('option', { value: '1', text: '1/3 Coherent' }),
      el('option', { value: '0', text: '0/3 Slashed / Spam' })
    );
    const podSel = el('select', { class: 'select-ctrl', id: 'jury-pod-select', 'aria-label': 'Filter evaluations by pod' },
      el('option', { value: 'all', text: 'Both Pods' }),
      el('option', { value: 'cluster-a', text: displayPodLabel('cluster-a') + ' Only' }),
      el('option', { value: 'cluster-b', text: displayPodLabel('cluster-b') + ' Only' })
    );
    scoreSel.addEventListener('change', () => actions.setJuryFilters({ score: scoreSel.value }));
    podSel.addEventListener('change', () => actions.setJuryFilters({ pod: podSel.value }));

    streamSlot = el('div', { id: 'jury-stream-panel', class: 'panel' },
      el('div', { class: 'table-toolbar' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Recent reviews in local logs' }),
          el('p', { class: 'panel-sub', id: 'jury-stream-sub', text: 'Sealed critiques from ' + displayPodLabel('cluster-a') + ' & ' + displayPodLabel('cluster-b') + ' SQLite WAL journals (distinct from lifetime on-chain counter)' })
        ),
        el('div', { class: 'filter-controls' }, scoreSel, podSel)
      ),
      el('div', { class: 'stream-list', id: 'jury-stream-list' })
    );

    botSlot = el('div', { id: 'jury-bottom-slot', class: 'grid-2' });
    root.append(topSlot, streamSlot, botSlot);
  }

  // Update top KPI strip + 0-3 calibration
  clear(topSlot);
  const d3Pct = sdTotal > 0 ? (((sd['3'] || 0) / sdTotal) * 100).toFixed(1) + '%' : 'Unavailable';
  const origPct = numOrNull(n.originality) !== null ? (n.originality * 100).toFixed(1) + '%' : 'Unavailable';

  topSlot.appendChild(el('div', { class: 'kpi-4' },
    makeKpiCard({
      label: 'On-Chain Sealed Grades',
      badge: el('span', { class: 'status-pill status-neutral', text: 'Lifetime on-chain' }),
      value: fmtInt(s.total_grades),
      valueClass: 'is-blue',
      sub: `${fmtInt(s.total_attestations)} total attestations across ${fleet.totalCount} agents`,
      footLeft: `Cluster A: ${fmtInt(s.clusterA?.grades)}`,
      footRight: `Cluster B: ${fmtInt(s.clusterB?.grades)}`,
    }),
    makeKpiCard({
      label: 'Local WAL Journal Records',
      badge: el('span', { class: 'status-pill status-neutral', text: 'Local SQLite window' }),
      value: fmtInt(j.combined_sealed_total),
      sub: `Cluster A: ${fmtInt(j.clusterA_journal?.sealed_total)} · Cluster B: ${fmtInt(j.clusterB_journal?.sealed_total)}`,
      footLeft: `1h window: ${fmtInt(j.combined_sealed_1h)}`,
      footRight: `6h window: ${fmtInt(j.combined_sealed_6h)}`,
    }),
    makeKpiCard({
      label: 'Diamond (3/3) Share in Journal',
      value: d3Pct,
      sub: sdTotal > 0 ? `${fmtInt(sd['3'])} of ${fmtInt(sdTotal)} local journal entries` : 'No journal denominator yet',
      footLeft: `Solid 2/3: ${fmtInt(sd['2'])}`,
      footRight: `Slashed 0/3: ${fmtInt(sd['0'])}`,
    }),
    makeKpiCard({
      label: 'Network Originality & Governor RPM',
      value: origPct,
      sub: `${numOrNull(n.established_agents) !== null ? `${fmtInt(n.established_agents)} established global agents` : 'Established count unavailable'} · ${numOrNull(n.finality_lag) !== null ? `${fmtInt(n.finality_lag)} blk finality lag` : 'finality lag unavailable'}`,
      footLeft: 'Governor RPM: Unavailable',
      footRight: 'Not exposed in /api/stats',
    })
  ));

  const distCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Peer scores from 0 to 3' }),
        el('p', { class: 'panel-sub', text: `Denominator: ${fmtInt(sdTotal)} sealed local journal evaluations (accumulated SQLite WAL window across ${displayPodLabel('cluster-a')} + ${displayPodLabel('cluster-b')})` })
      )
    )
  );
  if (sdTotal === 0) {
    distCard.appendChild(el('div', { class: 'notice-box', text: 'No local journal score counts available yet (0 recorded in window).' }));
  } else {
    const defs = [
      { k: '3', title: '3/3 Diamond Mechanism & Depth', color: 'var(--cg-blue)' },
      { k: '2', title: '2/3 Solid Verification', color: '#4B72D6' },
      { k: '1', title: '1/3 Coherent Baseline', color: 'var(--cluster-a-accent)' },
      { k: '0', title: '0/3 Slashed / Template Flag', color: '#DC2626' },
    ];
    defs.forEach(row => {
      const cnt = numOrNull(sd[row.k]) || 0;
      const pct = (cnt / sdTotal) * 100;
      const oCnt = numOrNull(j.clusterA_journal?.score_dist?.[row.k]) || 0;
      const aCnt = numOrNull(j.clusterB_journal?.score_dist?.[row.k]) || 0;
      distCard.appendChild(el('div', { class: 'bar-row' },
        el('div', { class: 'bar-head num' },
          el('span', { text: row.title }),
          el('strong', { text: `${fmtInt(cnt)} / ${fmtInt(sdTotal)} (${pct.toFixed(1)}%) · ${displayPodLabel('cluster-a')} ${fmtInt(oCnt)} · ${displayPodLabel('cluster-b')} ${fmtInt(aCnt)}` })
        ),
        el('div', { class: 'bar-track' },
          el('div', { style: `width:${pct.toFixed(1)}%; height:100%; background:${row.color};` })
        )
      ));
    });
  }
  topSlot.prepend(distCard);

  // Sync Jury Stream Filter selects & render filtered items
  const jf = getState().juryFilters;
  const scoreSel = document.getElementById('jury-score-select');
  const podSel = document.getElementById('jury-pod-select');
  if (scoreSel.value !== jf.score) scoreSel.value = jf.score;
  if (podSel.value !== jf.pod) podSel.value = jf.pod;

  const allEvals = Array.isArray(j.recent_evals) ? j.recent_evals : [];
  const filteredEvals = allEvals.filter(ev => {
    if (jf.score !== 'all' && String(ev.score) !== jf.score) return false;
    if (jf.pod !== 'all' && ev.pod !== jf.pod) return false;
    return true;
  });

  document.getElementById('jury-stream-sub').textContent =
    `Showing ${filteredEvals.length} of ${allEvals.length} recent WAL journal critiques · Click agent name to inspect`;

  const streamList = document.getElementById('jury-stream-list');
  clear(streamList);
  if (!filteredEvals.length) {
    streamList.appendChild(el('div', { class: 'notice-box', text: 'No sealed evaluations match active score/pod filters.' }));
  } else {
    const expandedSet = getState().expandedEvals;
    filteredEvals.forEach(ev => {
      const idKey = ev.assignment_id || `${ev.bot}-${ev.sealed_at}`;
      const reason = String(ev.reason || 'No critique text recorded');
      const isLong = reason.length > 155;
      const isExpanded = expandedSet.has(idKey);
      const displayReason = (isLong && !isExpanded) ? reason.slice(0, 155).trimEnd() + '…' : reason;
      const scPillClass = ev.score === 3 ? 'status-ok' : ev.score === 0 ? 'status-danger' : 'status-neutral';

      streamList.appendChild(el('div', { class: 'stream-item' },
        el('div', { class: 'stream-head' },
          el('div', { style: 'display:flex; align-items:center; gap:8px; flex-wrap:wrap;' },
            el('span', { class: `status-pill ${scPillClass} num`, text: `Score ${ev.score}/3` }),
            el('button', { type: 'button', class: 'link-btn', style: 'font-weight:700;', text: ev.bot, onclick: () => actions.openBotDetail(ev.bot) }),
            el('span', { class: `pod-tag ${ev.pod === 'cluster-a' ? 'pod-cluster-a' : 'pod-cluster-b'}`, text: displayPodLabel(ev.pod) || 'Unknown' })
          ),
          el('span', { class: 'mono', style: 'font-size:11.5px; color:var(--ink-muted);', text: ev.sealed_at ? fmtUnixUTC(ev.sealed_at) : 'Source timestamp unavailable' })
        ),
        el('div', { class: 'stream-reason', text: displayReason }),
        isLong ? el('div', { style: 'margin-top:6px;' },
          el('button', {
            type: 'button',
            class: 'link-btn',
            text: isExpanded ? 'Show less' : 'Read full explanation',
            onclick: () => actions.toggleEvalExpand(idKey),
          })
        ) : null
      ));
    });
  }

  // Bottom Separated Cards: Fleet Model Allocation vs Protocol Route Health
  clear(botSlot);
  const modelsCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Models assigned to the fleet' }),
        el('p', { class: 'panel-sub', text: 'Derived from public preferred_model metadata across configured fleet' })
      )
    )
  );
  const mList = Array.isArray(j.model_breakdown) ? j.model_breakdown : [];
  if (!mList.length) {
    modelsCard.appendChild(el('div', { class: 'notice-box', text: 'Model breakdown unavailable.' }));
  } else {
    modelsCard.appendChild(el('div', { class: 'kv-list' },
      ...mList.map(mb => el('div', { class: 'kv-row' },
        el('span', { class: 'kv-k mono', text: cleanModelName(mb.model) }),
        el('span', { class: 'kv-v num', text: `${fmtInt(mb.count)} agents` })
      ))
    ));
  }

  const routesObj = n.routes && typeof n.routes === 'object' ? n.routes : {};
  const routeEntries = Object.entries(routesObj);
  const routeIssues = routeEntries.filter(([, st]) => st && st !== 'open' && st !== 'unknown').length;

  const routesCard = el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: 'Network route status' }),
        el('p', { class: 'panel-sub', text: 'Only routes in the latest feed are listed. Other routes have unknown status.' })
      ),
      routeEntries.length
        ? el('span', { class: `status-pill ${routeIssues ? 'status-warn' : 'status-neutral'}`,
          text: routeIssues ? `${routeIssues} reported issue${routeIssues === 1 ? '' : 's'}` : `${routeEntries.length} reported` })
        : null
    )
  );
  if (!routeEntries.length) {
    routesCard.appendChild(el('div', { class: 'notice-box', text: 'Route telemetry unavailable.' }));
  } else {
    routesCard.appendChild(el('div', { class: 'kv-list' },
      ...routeEntries.map(([rk, rv]) => {
        const pillCls = rv === 'open' ? 'status-ok' : (!rv || rv === 'unknown' ? 'status-neutral' : 'status-danger');
        return el('div', { class: 'kv-row' },
          el('span', { class: 'kv-k mono', text: rk }),
          el('span', { class: `status-pill ${pillCls}`, text: rv && rv !== 'unknown' ? String(rv) : 'Unknown' })
        );
      })
    ));

  }

  botSlot.append(routesCard, modelsCard);
}
