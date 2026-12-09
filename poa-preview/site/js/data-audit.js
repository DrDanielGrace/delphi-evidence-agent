import { numOrNull, fmtAgeFromTs, fmtUnixUTC, fmtCompactPOA, fmtInt,
  displayPodLabel
} from './formatters.js';

export const SNAPSHOT_STALE_SEC = 35;
export const CLUSTER_STALE_SEC = 90;
export const EXTERNAL_STALE_SEC = 240;

export function evaluateFreshness(data, runtimeMeta, nowMs = Date.now()) {
  const m = data?.meta || {};
  const serverTs = numOrNull(m.server_unix);
  const clusterBTs = numOrNull(m.clusterB_telemetry_ts);
  const clusterCTs = numOrNull(m.clusterC_telemetry_ts);
  const extTs = numOrNull(m.external_sync_ts);
  const censusTs = numOrNull(data?.competitors?.census?.ts);

  // Latest updated timestamp from POASwap open offers if available
  const swapTimes = (data?.valuation?.swaps_open || [])
    .map(sw => numOrNull(sw.updated) ?? numOrNull(sw.last_open_seen))
    .filter(x => x !== null && x > 0);
  const quoteTs = swapTimes.length ? Math.max(...swapTimes) : null;

  const snapAge = fmtAgeFromTs(serverTs, nowMs);
  const azAge = fmtAgeFromTs(clusterBTs, nowMs);
  const extAge = fmtAgeFromTs(extTs, nowMs);
  const censusAge = fmtAgeFromTs(censusTs, nowMs);
  const quoteAge = fmtAgeFromTs(quoteTs, nowMs);

  let snapshotStatus = 'unavailable';
  if (serverTs !== null && serverTs > 0) {
    snapshotStatus = snapAge.ageSec > SNAPSHOT_STALE_SEC ? 'stale' : 'live';
  }

  let clusterBStatus = 'unavailable';
  if (clusterBTs !== null && clusterBTs > 0) {
    clusterBStatus = azAge.ageSec > CLUSTER_STALE_SEC ? 'stale' : 'live';
  }

  const clusterCAge = fmtAgeFromTs(clusterCTs, nowMs);
  const clusterCStatus = clusterCTs !== null && clusterCTs > 0
    ? (clusterCAge.ageSec > CLUSTER_STALE_SEC ? 'stale' : 'live')
    : 'unavailable';

  let externalStatus = 'unavailable';
  if (extTs !== null && extTs > 0) {
    externalStatus = extAge.ageSec > EXTERNAL_STALE_SEC ? 'stale' : 'live';
  }

  // Cluster A lives on the host producing /api/stats, so its primary state shares serverTs
  const clusterAStatus = snapshotStatus;
  const clusterAAge = snapAge;

  // Global pill state: fetch error overrides to degraded; missing server_unix -> unavailable; stale snapshot -> stale
  let globalKind = 'live';
  let globalText = `Live · Snapshot ${snapAge.label}`;

  if (!data) {
    globalKind = runtimeMeta.fetchError ? 'error' : 'loading';
    globalText = runtimeMeta.fetchError ? 'Unavailable' : 'Loading source…';
  } else if (runtimeMeta.fetchError) {
    globalKind = 'error';
    globalText = serverTs
      ? `Sync failed · Source ${snapAge.label}`
      : 'Sync failed · Timestamp unavailable';
  } else if (snapshotStatus === 'unavailable') {
    globalKind = 'stale';
    globalText = 'Source timestamp unavailable';
  } else if (snapshotStatus === 'stale') {
    globalKind = 'stale';
    globalText = `Stale · Snapshot ${snapAge.label}`;
  } else if (clusterBStatus === 'stale' || clusterBStatus === 'unavailable') {
    globalKind = 'stale';
    globalText = clusterBStatus === 'stale'
      ? `${displayPodLabel('cluster-a')} Live · Cluster B Stale (${azAge.label})`
      : displayPodLabel('cluster-a') + ' Live · ' + displayPodLabel('cluster-b') + ' Ts Unavailable';
  }

  const extErrors = m.external_errors && typeof m.external_errors === 'object'
    ? Object.entries(m.external_errors).filter(([, v]) => Boolean(v))
    : [];

  return {
    fetchAtUTC: runtimeMeta.lastFetchAtMs ? fmtUnixUTC(runtimeMeta.lastFetchAtMs / 1000) : 'Never',
    fetchAgeLabel: runtimeMeta.lastFetchAtMs ? fmtAgeFromTs(runtimeMeta.lastFetchAtMs / 1000, nowMs).label : 'Never',
    fetchError: runtimeMeta.fetchError || null,
    consecutiveFailures: runtimeMeta.consecutiveFailures || 0,
    rateLimitedUntilMs: runtimeMeta.rateLimitedUntilMs || 0,
    serverTs,
    snapAge,
    snapshotStatus,
    clusterATs: serverTs,
    clusterAAge,
    clusterAStatus,
    clusterBTs,
    azAge,
    clusterBStatus,
    clusterCTs,
    clusterCAge,
    clusterCStatus,
    extTs,
    extAge,
    externalStatus,
    censusTs,
    censusAge,
    quoteTs,
    quoteAge,
    extErrors,
    globalKind,
    globalText,
  };
}

export function evaluateEpochState(data, nowMs = Date.now()) {
  const ep = data?.epoch || {};
  const n = numOrNull(ep.n);
  const start = numOrNull(ep.start);
  const close = numOrNull(ep.close);
  const period = numOrNull(ep.period) || 21600;
  const segClosed = numOrNull(ep.segment_closed);
  const lifeClosed = numOrNull(ep.lifetime_closed);
  const halving = numOrNull(ep.halving_epochs);
  const lastIndexed = numOrNull(ep.last_indexed_epoch);
  const nowSec = Math.floor(nowMs / 1000);

  let phase = 'unavailable';
  let statusLabel = 'Timing unavailable';
  let elapsedPct = null;
  let remSec = null;

  if (n !== null && start !== null && close !== null && close > start) {
    if (nowSec >= close) {
      phase = 'awaiting_settlement';
      statusLabel = 'Awaiting settlement';
      elapsedPct = 100;
      remSec = 0;
    } else {
      phase = 'active';
      statusLabel = 'Active round';
      elapsedPct = Math.min(100, Math.max(0, ((nowSec - start) / (close - start || period)) * 100));
      remSec = Math.max(0, close - nowSec);
    }
  }

  const discrepancies = [];
  if (n !== null && segClosed !== null && segClosed >= n) {
    discrepancies.push({
      id: 'epoch_closed_conflict',
      title: `Epoch numbering needs confirmation`,
      detail: `MinePoA status reports epochs_closed = ${segClosed} while active epoch is E${n}${lifeClosed !== null ? ` (lifetime_closed = ${lifeClosed})` : ''}. Exact prior-epoch boundary is ambiguous.`,
    });
  }
  if (n !== null && lastIndexed !== null && lastIndexed < n - 1) {
    discrepancies.push({
      id: 'indexer_lag',
      title: `Explorer reward index stopped at E${lastIndexed}`,
      detail: `POAScan close metrics (last_minted, last_burned, last_burn_pct, last_settled) are ${n - lastIndexed} epochs behind live E${n}.`,
    });
  }

  return {
    n,
    start,
    close,
    period,
    segClosed,
    lifeClosed,
    halving,
    lastIndexed,
    phase,
    statusLabel,
    elapsedPct,
    remSec,
    discrepancies,
  };
}

export function deriveFleetFacts(data) {
  const bots = Array.isArray(data?.bots) ? data.bots : [];
  const epN = numOrNull(data?.epoch?.n);
  const summary = data?.summary || {};
  const ora = summary.clusterA || {};
  const az = summary.clusterB || {};
  const clusterC = summary.clusterC || {};

  const botsA = bots.filter(b => b.cluster === 'cluster-a');
  const botsB = bots.filter(b => b.cluster === 'cluster-b');
  const clusterCBots = bots.filter(b => b.cluster === 'cluster-c');

  const clusterACount = numOrNull(ora.bot_count) ?? botsA.length;
  const clusterBCount = numOrNull(az.bot_count) ?? botsB.length;
  const clusterCCount = numOrNull(clusterC.bot_count) ?? clusterCBots.length;
  const totalCount = numOrNull(summary.total_bot_count) ?? (bots.length || (clusterACount + clusterBCount + clusterCCount));

  const countAnswered = (reported, roster, count) => {
    const fromFeed = numOrNull(reported);
    if (fromFeed !== null) return fromFeed;
    if (epN === null || roster.length !== count || !roster.length) return null;
    const epochs = roster.map(bot => numOrNull(bot.last_answered_epoch));
    return epochs.some(epoch => epoch === null) ? null : epochs.filter(epoch => epoch >= epN).length;
  };
  const clusterAAnswered = countAnswered(ora.answered_current, botsA, clusterACount);
  const clusterBAnswered = countAnswered(az.answered_current, botsB, clusterBCount);
  const clusterCAnswered = countAnswered(clusterC.answered_current, clusterCBots, clusterCCount);

  const pendingBots = epN !== null ? bots.filter(b => {
    const answered = numOrNull(b.last_answered_epoch);
    return answered !== null && answered < epN;
  }) : [];
  const unestablishedBots = bots.filter(b => b.is_established === false);
  const rotatingSeatBots = bots.filter(b => b.has_seat === false);

  const settledDeltas = Array.isArray(data?.history?.settled_deltas) ? data.history.settled_deltas : [];
  const latestDeltaRow = settledDeltas.length ? settledDeltas[settledDeltas.length - 1] : null;

  // Global ranks dynamically collected
  const ourRanked = bots
    .filter(b => b.ranks && Object.keys(b.ranks).length > 0)
    .map(b => ({ name: b.name, cluster: b.cluster, ...b.ranks }));

  return {
    bots,
    botsA,
    botsB,
    clusterACount,
    clusterBCount,
    clusterCCount,
    totalCount,
    clusterAAnswered,
    clusterBAnswered,
    clusterCAnswered,
    clusterCBots,
    pendingBots,
    unestablishedBots,
    rotatingSeatBots,
    settledDeltas,
    latestDeltaRow,
    ourRanked,
  };
}

export function computeNeedsAttention(data, freshness, epochInfo, fleet) {
  const items = [];

  if (freshness.fetchError) {
    items.push({
      id: 'sync_failed',
      severity: 'danger',
      title: 'Fleet update failed',
      detail: `Showing the last available snapshot from ${freshness.snapAge.label}.`,
      actionLabel: 'Inspect source',
      action: { type: 'source_modal' },
    });
  } else if (freshness.snapshotStatus === 'stale') {
    items.push({
      id: 'snapshot_stale',
      severity: 'warn',
      title: 'Fleet snapshot is out of date',
      detail: `Last snapshot ${freshness.snapAge.label}.`,
      actionLabel: 'Inspect source',
      action: { type: 'source_modal' },
    });
  } else if (freshness.snapshotStatus === 'unavailable') {
    items.push({
      id: 'snapshot_ts_missing',
      severity: 'warn',
      title: 'Fleet update time is missing',
      detail: 'The feed did not provide an update time.',
      actionLabel: 'Inspect source',
      action: { type: 'source_modal' },
    });
  }

  if (freshness.clusterBStatus === 'stale' || freshness.clusterBStatus === 'unavailable') {
    items.push({
      id: 'clusterB_freshness',
      severity: 'warn',
      title: freshness.clusterBStatus === 'stale'
        ? `${displayPodLabel('cluster-b')} pod telemetry is stale (${freshness.azAge.label})`
        : displayPodLabel('cluster-b') + ' pod timestamp unavailable',
      detail: 'Open ' + displayPodLabel('cluster-b') + ' to see the last available figures.',
      actionLabel: 'Open ' + displayPodLabel('cluster-b'),
      action: { type: 'route', route: '/cluster-b' },
    });
  }

  if (epochInfo.phase === 'awaiting_settlement') {
    items.push({
      id: 'awaiting_settlement',
      severity: 'info',
      title: `E${epochInfo.n} is awaiting settlement`,
      detail: 'The submission window has closed.',
      actionLabel: 'Epochs view',
      action: { type: 'route', route: '/epochs' },
    });
  }

  if (fleet.pendingBots.length > 0 && epochInfo.phase === 'awaiting_settlement') {
    const pA = fleet.pendingBots.filter(b => b.cluster === 'cluster-a').length;
    const pB = fleet.pendingBots.filter(b => b.cluster === 'cluster-b').length;
    items.push({
      id: 'pending_submissions',
      severity: 'warn',
      title: `${fleet.pendingBots.length} submissions unconfirmed at close`,
      detail: `${displayPodLabel('cluster-a')} ${pA} · Cluster B ${pB}. Counts may change as records arrive.`,
      actionLabel: 'Filter pending bots',
      action: { type: 'filter_roster', roleFilter: 'epoch_pending' },
    });
  }

  if (fleet.unestablishedBots.length > 0) {
    const names = fleet.unestablishedBots.slice(0, 3).map(b => `${b.name} (${displayPodLabel(b.cluster)})`).join(', ');
    items.push({
      id: 'unestablished',
      severity: 'info',
      title: `${fleet.unestablishedBots.length} agent${fleet.unestablishedBots.length > 1 ? 's' : ''} not yet Established`,
      detail: `${names}${fleet.unestablishedBots.length > 3 ? ` +${fleet.unestablishedBots.length - 3} more` : ''}.`,
      actionLabel: fleet.unestablishedBots.length === 1 ? `Inspect ${fleet.unestablishedBots[0].name}` : 'Filter roster',
      action: fleet.unestablishedBots.length === 1
        ? { type: 'open_agent', name: fleet.unestablishedBots[0].name }
        : { type: 'filter_roster', roleFilter: 'unestablished' },
    });
  }

  if (freshness.extErrors.length > 0) {
    const names = freshness.extErrors.map(([k]) => k).join(', ');
    items.push({
      id: 'external_errors',
      severity: 'warn',
      title: `Some network feeds are unavailable`,
      detail: `Affected feeds: ${names}.`,
      actionLabel: 'Source details',
      action: { type: 'source_modal' },
    });
  }

  const oraDrafts = data?.jury?.clusterA_journal?.drafts_by_epoch || [];
  const azDrafts = data?.jury?.clusterB_journal?.drafts_by_epoch || [];
  const draftSum = [...oraDrafts, ...azDrafts].reduce((acc, row) => acc + (numOrNull(row.draft) || 0), 0);
  if (draftSum > 0) {
    items.push({
      id: 'cached_drafts',
      severity: 'info',
      title: `${fmtInt(draftSum)} local drafts in recent epochs`,
      detail: 'Open a pod to compare drafts and confirmed submissions.',
      actionLabel: 'Inspect ' + displayPodLabel('cluster-a') + ' drafts',
      action: { type: 'route', route: '/cluster-a' },
    });
  }

  const routes = data?.network?.routes || {};
  const badRoutes = Object.entries(routes).filter(([, st]) => st && st !== 'open');
  if (badRoutes.length > 0) {
    const list = badRoutes.map(([k, st]) => `${k}: ${st}`).join(', ');
    items.push({
      id: 'route_health',
      severity: 'info',
      title: `Protocol routes need review`,
      detail: list,
      actionLabel: 'Inspect routes',
      action: { type: 'route', route: '/jury' },
    });
  }

  if (epochInfo.discrepancies.length > 0) {
    const d0 = epochInfo.discrepancies[0];
    items.push({
      id: 'epoch_discrepancy',
      severity: 'info',
      title: d0.title,
      detail: d0.detail,
      actionLabel: 'View Epochs',
      action: { type: 'route', route: '/epochs' },
    });
  }

  const priority = { danger: 0, warn: 1, info: 2 };
  return items.sort((a, b) => priority[a.severity] - priority[b.severity]);
}

export function auditHistoryCurve(data) {
  const pts = Array.isArray(data?.history?.epoch_curve) ? data.history.epoch_curve : [];
  const settled = [];
  const gaps = [];
  let live = null;
  const modeled = [];

  for (const pt of pts) {
    if (pt.modeled) {
      modeled.push(pt);
    } else if (!Number.isInteger(pt.epoch)) {
      live = pt;
    } else if (numOrNull(pt.combined) === null) {
      gaps.push(pt);
    } else {
      settled.push(pt);
    }
  }

  const latestSettledGain = numOrNull(data?.history?.latest_settled_gain);
  const canPlotForecast = settled.length >= 2 && modeled.length > 0 && latestSettledGain !== null;
  const forecastReason = canPlotForecast
    ? null
    : 'Forecast hidden: requires at least 2 settled combined baselines, verified latest settled delta, and valid modeled points.';

  return {
    raw: pts,
    settled,
    gaps,
    live,
    modeled: canPlotForecast ? modeled : [],
    canPlotForecast,
    forecastReason,
    latestSettledGain,
  };
}


export function evaluateTreasuryOutlook(settled) {
  const latest = settled.at(-1);
  if (!latest) return { reason: 'No recorded fleet balance is available.' };

  // Only use the uninterrupted run ending at the latest observation.
  let start = settled.length - 1;
  while (start > 0 && settled[start].epoch - settled[start - 1].epoch === 1) start--;
  const recent = settled.slice(start);
  const averageChange = window => (window.at(-1).combined - window[0].combined) / (window.length - 1);
  const error = { flat: 0, trend: 0 };
  let tests = 0;
  for (let i = 4; i < recent.length; i++) {
    const prior = recent.slice(i - 4, i);
    const balance = Number(prior.at(-1).combined);
    const actual = recent[i].combined;
    error.flat += Math.abs(actual - balance);
    error.trend += Math.abs(actual - Math.max(0, balance + averageChange(prior)));
    tests++;
  }
  if (tests < 4) return { latest, reason: 'Not enough history for a forecast. This view needs eight consecutive recorded fleet balances.' };
  if (error.trend >= error.flat) {
    return { latest, reason: 'Recent changes did not predict past balances better than assuming no change.' };
  }
  const change = averageChange(recent.slice(-4));
  const estimate = Number(latest.combined) + change;
  if (estimate < 0) return { latest, reason: 'Recent changes imply a negative balance. The outlook is unavailable.' };
  return { latest, change, estimate, tests, meanError: error.trend / tests };
}
