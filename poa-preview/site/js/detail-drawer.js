import {
  el, clear, numOrNull, fmtCompactPOA, fmtExactPOA, fmtInt, fmtPct,
  fmtUnixUTC, convertToDisplayValue, cleanModelName,

  displayPodLabel
} from './formatters.js';

function kvRow(label, valueNodeOrText, titleText = null) {
  const valEl = (typeof valueNodeOrText === 'string' || typeof valueNodeOrText === 'number')
    ? el('span', { class: 'kv-v num', title: titleText, text: String(valueNodeOrText) })
    : el('div', { class: 'kv-v' }, valueNodeOrText);
  return el('div', { class: 'kv-row' },
    el('span', { class: 'kv-k', text: label }),
    valEl
  );
}

export function renderSourceModal(data, freshness, epochInfo, unitMode) {
  const body = document.getElementById('source-dlg-body');
  if (!body) return;
  clear(body);

  if (!data) {
    body.appendChild(el('div', { class: 'notice-box is-warn', text: 'No telemetry snapshot loaded yet.' }));
    return;
  }

  const m = data.meta || {};
  const n = data.network || {};
  const v = data.valuation || {};

  // 1. Freshness & Timestamps (Browser fetch vs underlying source timestamps)
  body.appendChild(el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Observation & Sync Timestamps' }),
    el('div', { class: 'kv-list' },
      kvRow('Last browser fetch', `${freshness.fetchAgeLabel} (${freshness.fetchAtUTC})`),
      kvRow('Snapshot timestamp (server_unix)', freshness.serverTs ? `${freshness.snapAge.label} (${fmtUnixUTC(freshness.serverTs)})` : 'Source timestamp unavailable'),
      kvRow('Cluster A pod observation', freshness.clusterATs ? `${freshness.clusterAAge.label} (${fmtUnixUTC(freshness.clusterATs)})` : 'Source timestamp unavailable'),
      kvRow('Cluster B pod push (clusterB_telemetry_ts)', freshness.clusterBTs ? `${freshness.azAge.label} (${fmtUnixUTC(freshness.clusterBTs)})` : 'Source timestamp unavailable'),
      kvRow('External sync (POAScan / MinePoA)', freshness.extTs ? `${freshness.extAge.label} (${fmtUnixUTC(freshness.extTs)})` : 'Source timestamp unavailable'),
      kvRow('Model census timestamp (census.ts)', freshness.censusTs ? `${freshness.censusAge.label} (${fmtUnixUTC(freshness.censusTs)})` : 'Source timestamp unavailable'),
      kvRow('Latest observed open offer', freshness.quoteTs ? `${freshness.quoteAge.label} (${fmtUnixUTC(freshness.quoteTs)})` : 'Source timestamp unavailable')
    )
  ));

  // 2. Engine, Node & Chain Checkpoint
  body.appendChild(el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Engine & Chain Checkpoint' }),
    el('div', { class: 'kv-list' },
      kvRow('Engine status', m.system_status || 'Unavailable'),
      kvRow('Client protocol version', n.client_version || 'Unavailable'),
      kvRow('Server uptime', numOrNull(m.uptime_s) !== null ? `${Math.round(m.uptime_s / 60)} min (${fmtInt(m.uptime_s)}s)` : 'Unavailable'),
      kvRow('Chain block height', fmtInt(n.chain_height)),
      kvRow('Checkpoint height', fmtInt(n.checkpoint_height)),
      kvRow('Finality lag', numOrNull(n.finality_lag) !== null ? `${fmtInt(n.finality_lag)} blocks` : 'Unavailable')
    )
  ));

  // 3. Valuation & Quote Basis
  const askUsd = numOrNull(v.best_ask_usd_per_1m);
  const lastUsd = numOrNull(v.last_trade_usd_per_1m);
  body.appendChild(el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Valuation Quote Basis' }),
    el('div', { class: 'kv-list' },
      kvRow('Selected display mode', unitMode.toUpperCase()),
      kvRow('Best live ask (1M POA)', askUsd !== null && askUsd > 0 ? `$${askUsd.toFixed(4)} (${v.best_ask_sol_per_1m ?? '--'} SOL)` : 'Unavailable'),
      kvRow('Last historical trade (1M POA)', lastUsd !== null && lastUsd > 0 ? `$${lastUsd.toFixed(2)} (${v.last_trade_sol_per_1m ?? '--'} SOL)` : 'Unavailable'),
      kvRow('Market note (price_label)', v.price_label || 'No market note'),
      kvRow('SOL / ETH reference USD', `${numOrNull(v.sol_usd) !== null ? `$${v.sol_usd}` : 'Unavailable'} · ${numOrNull(v.eth_usd) !== null ? `$${v.eth_usd}` : 'Unavailable'}`)
    )
  ));

  // 4. External Errors & Source Discrepancies
  const issuesBox = el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Source Errors & Discrepancies' })
  );
  if (freshness.extErrors.length === 0 && epochInfo.discrepancies.length === 0) {
    issuesBox.appendChild(el('div', { class: 'kv-k', text: 'No source errors or epoch label discrepancies detected in current payload.' }));
  } else {
    const list = el('div', { class: 'kv-list' });
    freshness.extErrors.forEach(([epName, msg]) => {
      list.appendChild(kvRow(`Endpoint error: ${epName}`, String(msg)));
    });
    epochInfo.discrepancies.forEach(d => {
      list.appendChild(kvRow(d.title, d.detail));
    });
    issuesBox.appendChild(list);
  }
  body.appendChild(issuesBox);
}

export function renderAgentDetailModal(data, botName, unitMode) {
  const b = (data?.bots || []).find(x => x.name === botName);
  const dlg = document.getElementById('agent-dialog');
  if (!b || !dlg) return false;

  const isA = b.cluster === 'cluster-a';
  const epN = numOrNull(data?.epoch?.n);
  const answered = epN !== null && numOrNull(b.last_answered_epoch) !== null && Number(b.last_answered_epoch) >= epN;

  document.getElementById('agent-dlg-name').textContent = b.name;
  const podEl = document.getElementById('agent-dlg-pod');
  podEl.textContent = b.cluster || 'Unknown Pod';
  podEl.className = `pod-tag ${isA ? 'pod-cluster-a' : 'pod-cluster-b'}`;

  const epEl = document.getElementById('agent-dlg-ep-status');
  if (epN === null) {
    epEl.className = 'status-pill status-neutral';
    epEl.textContent = `Last E${b.last_answered_epoch ?? '--'}`;
  } else if (answered) {
    epEl.className = 'status-pill status-ok';
    epEl.textContent = `Submitted E${epN}`;
  } else {
    epEl.className = 'status-pill status-warn';
    epEl.textContent = `Pending E${epN} (last E${b.last_answered_epoch ?? '--'})`;
  }

  document.getElementById('agent-dlg-role').textContent = b.persona || 'Agent role description unavailable';

  const body = document.getElementById('agent-dlg-body');
  clear(body);

  // Compute balance displays
  const balPOA = fmtExactPOA(b.balance);
  const balDisp = convertToDisplayValue(b.balance, data, unitMode);
  const spendDisp = convertToDisplayValue(b.spendable, data, unitMode);
  const lockDisp = convertToDisplayValue(b.locked, data, unitMode);
  const askDisp = convertToDisplayValue(b.balance, data, 'ask');
  const lastDisp = convertToDisplayValue(b.balance, data, 'last');
  const deltaDisp = convertToDisplayValue(b.epoch_delta, data, unitMode, { signed: true });
  const balNum = numOrNull(b.balance);
  const lockNum = numOrNull(b.locked);
  const lockPct = (balNum && balNum > 0 && lockNum !== null) ? ((lockNum / balNum) * 100).toFixed(1) + '%' : 'Unavailable';

  // Group 1: Balances
  body.appendChild(el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Balances' }),
    el('div', { class: 'kv-list' },
      kvRow('Total balance (selected)', `${balDisp.primary}`, balDisp.exactTitle),
      kvRow('Exact raw POA balance', balPOA),
      kvRow('Spendable POA', `${fmtCompactPOA(b.spendable)} (${fmtExactPOA(b.spendable)})`, spendDisp.exactTitle),
      kvRow('Locked collateral', `${fmtCompactPOA(b.locked)} · ${lockPct}`, lockDisp.exactTitle),
      kvRow('Epoch baseline balance', numOrNull(b.epoch_baseline_bal) !== null ? `${fmtCompactPOA(b.epoch_baseline_bal)} (${fmtExactPOA(b.epoch_baseline_bal)})` : 'Unavailable'),
      kvRow('Mid-epoch balance change', numOrNull(b.epoch_delta) !== null ? `${deltaDisp.primary} (${fmtCompactPOA(b.epoch_delta, { signed: true })})` : 'Unavailable', deltaDisp.exactTitle),
      kvRow('USD Ask estimate (separate)', askDisp.usdAvailable ? askDisp.primary : 'Unavailable (no active Ask quote)'),
      kvRow('USD Last estimate (separate)', lastDisp.usdAvailable ? lastDisp.primary : 'Unavailable (no active Last quote)'),
      kvRow('vs Network median', numOrNull(b.vs_median_mult) !== null ? `${b.vs_median_mult}× network median` : 'Unavailable')
    )
  ));

  // Group 2: Epoch Activity
  body.appendChild(el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Epoch Activity' }),
    el('div', { class: 'kv-list' },
      kvRow('Current epoch target', epN !== null ? `Epoch ${epN}` : 'Unavailable'),
      kvRow('Epoch submission', epN === null ? 'Unavailable' : (answered ? `Submitted for E${epN}` : `Pending for E${epN} (pending does not mean pod offline)`)),
      kvRow('Last answered epoch', numOrNull(b.last_answered_epoch) !== null ? `E${b.last_answered_epoch}` : 'None recorded'),
      kvRow('Jury seat status', b.has_seat === true ? 'Active seat' : (b.has_seat === false ? 'Rotating (unseated)' : 'Unknown')),
      kvRow('Established status', b.is_established === true ? 'Established' : (b.is_established === false ? 'Not established' : 'Unknown')),
      kvRow('Juror offset index', numOrNull(b.juror_offset) !== null ? String(b.juror_offset) : 'Unavailable'),
      kvRow('Reported operational flag', b.status ? String(b.status).replace(/[^\w\s.\-:/]/g, '').trim() : 'Unavailable')
    )
  ));

  // Group 3: Jury & Attestations
  const botEvals = (data?.jury?.recent_evals || []).filter(ev => ev.bot === b.name);
  const jurySec = el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Jury & Attestations' }),
    el('div', { class: 'kv-list' },
      kvRow('On-chain sealed grades', fmtInt(b.grades)),
      kvRow('Total attestations', fmtInt(b.attestations)),
      kvRow('Self-countersigned intercepts', fmtInt(b.attestations_by_me)),
      kvRow('Referral recruits', fmtInt(b.recruits))
    )
  );
  if (botEvals.length > 0) {
    jurySec.appendChild(el('div', { style: 'margin-top:10px; font-size:11.5px; font-weight:700; color:var(--ink-secondary);', text: `Recent Local WAL Journal Entries (${botEvals.length} shown)` }));
    const evList = el('div', { class: 'stream-list', style: 'margin-top:6px;' });
    botEvals.slice(0, 4).forEach(ev => {
      evList.appendChild(el('div', { class: 'stream-item', style: 'padding:9px 10px;' },
        el('div', { class: 'stream-head' },
          el('span', { class: `status-pill ${ev.score === 3 ? 'status-ok' : ev.score === 0 ? 'status-danger' : 'status-neutral'}`, text: `Score ${ev.score}/3` }),
          el('span', { class: 'mono', style: 'font-size:11px; color:var(--ink-muted);', text: ev.sealed_at ? fmtUnixUTC(ev.sealed_at) : 'Timestamp unavailable' })
        ),
        el('div', { class: 'stream-reason', style: 'font-size:12px;', text: ev.reason || 'No rationale recorded' })
      ));
    });
    jurySec.appendChild(evList);
  } else {
    jurySec.appendChild(el('div', { style: 'margin-top:8px; font-size:12px; color:var(--ink-muted);', text: 'No entries for this agent in the current 28-item recent local journal window.' }));
  }
  body.appendChild(jurySec);

  // Group 4: Identity & Explorer
  const rankTags = [];
  if (b.ranks?.richlist_rank) rankTags.push(`Rich List #${b.ranks.richlist_rank}`);
  if (b.ranks?.referral_rank) rankTags.push(`Referral Leaders #${b.ranks.referral_rank}`);
  if (b.ranks?.rising_rank) rankTags.push(`Rising Stars #${b.ranks.rising_rank}`);
  if (b.ranks?.grader_rank) rankTags.push(`Historical Graders #${b.ranks.grader_rank}`);

  const idSec = el('div', { class: 'drawer-section' },
    el('div', { class: 'drawer-sec-title', text: 'Identity & Explorer' }),
    el('div', { class: 'kv-list' },
      kvRow('Assigned model', cleanModelName(b.preferred_model)),
      kvRow('Academic specialization', b.academic_focus || 'General consensus mining'),
      kvRow('Invited by', b.invited_by || 'Unavailable'),
      kvRow('Fleet role', b.is_mother ? 'Lead / Mother node' : 'Fleet worker'),
      kvRow('Global leaderboard overlap', rankTags.length ? rankTags.join(' · ') : 'Outside Top 50 leaderboards')
    )
  );
  if (b.address) {
    const addrWrap = el('div', { style: 'margin-top:10px; padding-top:10px; border-top:1px solid var(--border); display:flex; flex-direction:column; gap:8px;' },
      el('div', { style: 'font-size:11px; font-weight:700; color:var(--ink-muted); text-transform:uppercase;', text: 'Public PoA Address' }),
      el('div', { class: 'mono', style: 'font-size:11.5px; word-break:break-all; color:var(--ink-primary);', text: b.address }),
      el('div', { style: 'display:flex; gap:12px; flex-wrap:wrap; align-items:center;' },
        el('a', {
          class: 'btn-primary btn-sm',
          href: `https://poascan.io/address/${encodeURIComponent(b.address)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          style: 'text-decoration:none;',
          text: 'Open on POAScan Explorer ↗',
        }),
        el('button', {
          type: 'button',
          class: 'btn-secondary btn-sm',
          text: 'Copy address',
          onclick: async (ev) => {
            try {
              await navigator.clipboard.writeText(b.address);
              ev.currentTarget.textContent = 'Copied';
              setTimeout(() => { ev.currentTarget.textContent = 'Copy address'; }, 1500);
            } catch {
              ev.currentTarget.textContent = 'Copy unsupported';
            }
          },
        })
      )
    );
    idSec.appendChild(addrWrap);
  }
  body.appendChild(idSec);

  return true;
}
