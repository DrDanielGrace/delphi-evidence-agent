import { el, clear, numOrNull, fmtInt, fmtPct, fmtUnixUTC,
  displayPodLabel
} from './formatters.js';

function fmtNum(val, decimals = 2) {
  const n = numOrNull(val);
  if (n === null) return '--';
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (Number.isInteger(n)) return fmtInt(n);
  return n.toLocaleString(undefined, { maximumFractionDigits: decimals });
}

function fmtPrice(val, currency) {
  const n = numOrNull(val);
  if (n === null || n <= 0) return '--';
  const cur = currency || 'POA';
  const formatted = n >= 1000 ? fmtInt(Math.round(n)) : (n < 0.001 ? n.toExponential(2) : n.toFixed(4).replace(/\.?0+$/, ''));
  return `${formatted} ${cur}`;
}

function podBadge(pod) {
  const p = String(pod || '').toLowerCase();
  const cls = p === 'cluster-a' ? 'pod-cluster-a' : (p === 'cluster-b' ? 'pod-cluster-b' : (p === 'cluster-c' ? 'pod-cluster-c' : ''));
  return el('span', { class: `pod-tag ${cls}`, text: displayPodLabel(pod) || 'Unknown' });
}

function makeKpiCard({ label, badge = null, value, valueClass = '', sub = null, footLeft = null, footRight = null }) {
  return el('div', { class: 'kpi-card' },
    el('div', { class: 'kpi-top' },
      el('span', { class: 'kpi-label', text: label }),
      badge
    ),
    el('div', { class: `kpi-value num ${valueClass}`, text: value }),
    sub ? el('div', { class: 'kpi-sub num', text: sub }) : null,
    (footLeft || footRight) ? el('div', { class: 'kpi-foot num' },
      el('span', { text: footLeft || '' }),
      el('span', { text: footRight || '' })
    ) : null
  );
}

function makeSubTabs(tabs, activeId, onChange) {
  return el('div', { class: 'chart-modes', role: 'tablist', style: 'display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px;' },
    ...tabs.map(t => el('button', {
      type: 'button',
      role: 'tab',
      class: `btn-secondary btn-sm${activeId === t.id ? ' is-active' : ''}`,
      'aria-selected': activeId === t.id ? 'true' : 'false',
      style: activeId === t.id
        ? 'background:var(--cg-blue); color:#FFFFF5; border-color:var(--cg-blue); font-weight:600;'
        : '',
      text: t.label,
      onclick: () => onChange(t.id),
    }))
  );
}

function makePodComparisonStrip(podSummary, mode) {
  const pods = ['cluster-a', 'cluster-b', 'cluster-c'];
  return el('div', { style: 'display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin-bottom:14px;' },
    ...pods.map(pname => {
      const p = podSummary?.[pname] || {};
      const cnt = p.bot_count || 0;
      if (mode === 'nfts') {
        const cov = cnt > 0 ? Math.round(((p.bots_with_nfts || 0) / cnt) * 100) : 0;
        return el('div', { class: 'panel', style: 'padding:12px 14px;' },
          el('div', { style: 'display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;' },
            podBadge(pname),
            el('span', { class: 'status-pill status-neutral num', text: `${p.bots_with_nfts || 0}/${cnt} holding (${cov}%)` })
          ),
          el('div', { class: 'num', style: 'font-size:20px; font-weight:700;', text: `${fmtInt(p.nfts_held || 0)} NFTs` }),
          el('div', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-top:4px;', text: `JURY-SEAL: ${p.jury_seal_held || 0} · MAM Bal: ${fmtNum(p.mam_total || 0)}` })
        );
      } else {
        const target = cnt * 5000;
        const epPct = target > 0 ? Math.min(100, Math.round(((p.epoch_total || 0) / target) * 100)) : 0;
        return el('div', { class: 'panel', style: 'padding:12px 14px;' },
          el('div', { style: 'display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;' },
            podBadge(pname),
            el('span', { class: 'status-pill status-blue num', text: `${p.epoch_capped || 0}/${cnt} capped` })
          ),
          el('div', { class: 'num', style: 'font-size:20px; font-weight:700;', text: `${fmtInt(p.epoch_total || 0)} EPOCH` }),
          el('div', { class: 'progress-track', style: 'margin-top:6px; height:5px;' },
            el('div', { class: pname === 'cluster-a' ? 'progress-fill-cluster-a' : (pname === 'cluster-b' ? 'progress-fill-cluster-b' : 'progress-fill-blue'), style: `width:${epPct}%` })
          ),
          el('div', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-top:4px;', text: `${epPct}% of ${fmtInt(target)} cap · MAM: ${fmtNum(p.mam_total || 0)}` })
        );
      }
    })
  );
}

function makeAlertsStrip(alerts) {
  if (!alerts || alerts.length === 0) return null;
  return el('div', { class: 'panel', style: 'margin-bottom:14px; border-color:var(--warn-border); background:var(--warn-bg);' },
    ...alerts.map(a => el('div', { style: 'display:flex; flex-direction:column; gap:2px;' },
      el('div', { style: 'font-weight:700; color:var(--warn-ink); font-size:13px;', text: `⚠ ${a.title}` }),
      el('div', { style: 'font-size:12px; color:var(--warn-ink); opacity:0.9;', text: a.detail })
    ))
  );
}

function makeWhalesPanel(whales) {
  return el('div', { class: 'panel' },
    el('div', { class: 'panel-header' },
      el('div', {},
        el('h2', { class: 'panel-title', text: `Competitor Whale & Deployer Tracker (${whales.length})` }),
        el('p', { class: 'panel-sub', text: 'Top non-fleet addresses actively listing tokens, deploying collections, and trading on magicagent.tech' })
      )
    ),
    whales.length === 0
      ? el('div', { style: 'color:var(--ink-muted); font-size:13px;', text: 'No external whale activity indexed yet.' })
      : el('div', { style: 'overflow-x:auto;' },
          el('table', { class: 'data-table' },
            el('thead', {},
              el('tr', {},
                el('th', { text: 'Address' }),
                el('th', { class: 'is-num', text: 'Active Asks' }),
                el('th', { class: 'is-num', text: 'Unique Tokens Listed' }),
                el('th', { class: 'is-num', text: 'Collections Deployed' })
              )
            ),
            el('tbody', {},
              ...whales.map(w => el('tr', {},
                el('td', { class: 'mono', style: 'font-size:12px;', text: w.address }),
                el('td', { class: 'is-num num', style: 'font-weight:600;', text: fmtInt(w.asks_count) }),
                el('td', { class: 'is-num num', text: fmtInt(w.unique_ticks) }),
                el('td', { class: 'is-num num', text: fmtInt(w.collections_deployed) })
              ))
            )
          )
        )
  );
}

function renderLoadingBanner(atp) {
  if (!atp || !atp.updated_at) {
    return el('div', { class: 'state-card' },
      el('div', { class: 'state-title', text: 'Syncing live ATP-20 & ATP-721 telemetry…' }),
      el('div', { class: 'state-desc', text: 'Fetching verified on-chain holdings across all 170 bots and magicagent.tech orderbooks. Updates automatically every 15 seconds.' })
    );
  }
  return null;
}

// ============================================================
// VIEW 7: NFTs MONITOR (/nfts)
// ============================================================
export function renderNftsView(root, ctx) {
  const { atp, atpUi, actions } = ctx;
  clear(root);

  const loading = renderLoadingBanner(atp);
  if (loading) { root.appendChild(loading); return; }

  const s = atp.summary || {};
  const cols = atp.collections || [];
  const bots = atp.bots || [];
  const mkt = atp.market || {};
  const tab = atpUi.nftTab || 'collections';

  let estMamCost = 0;
  for (const c of cols) {
    if (c.fleet_units > 0 && c.fee_tick === 'MAM') {
      estMamCost += (numOrNull(c.fee) || 0) * c.fleet_units;
    }
  }
  const syncAgeSec = atp.updated_at ? Math.max(0, Math.round(Date.now() / 1000 - atp.updated_at)) : null;

  root.appendChild(el('div', { class: 'kpi-grid' },
    makeKpiCard({
      label: 'Total Fleet NFTs Held',
      badge: el('span', { class: 'status-pill status-ok num', text: `${atp.bots_synced || bots.length}/${atp.total_bots || 170} synced` }),
      value: fmtInt(s.total_nfts_held || 0),
      sub: `${s.unique_collections_held || 0} collections captured`,
      footLeft: syncAgeSec !== null ? `Synced ${syncAgeSec}s ago` : '',
      footRight: atp.refresh_duration_s ? `${atp.refresh_duration_s}s cycle` : '',
    }),
    makeKpiCard({
      label: 'Fleet NFT Coverage',
      badge: el('span', { class: 'status-pill status-blue num', text: fmtPct(bots.length ? ((s.bots_with_nfts || 0) / bots.length) * 100 : 0) }),
      value: `${s.bots_with_nfts || 0} / ${bots.length}`,
      sub: 'Bots holding ≥ 1 NFT on-chain',
      footLeft: `${bots.length - (s.bots_with_nfts || 0)} bots at 0 NFTs`,
    }),
    makeKpiCard({
      label: 'Mint Capital Deployed',
      badge: el('span', { class: 'status-pill status-neutral', text: 'ATP-721' }),
      value: `${fmtInt(estMamCost)} MAM`,
      sub: 'Cumulative mint fees across held NFTs',
      footLeft: `${s.total_catalog_collections || 0} collections on-chain`,
    }),
    makeKpiCard({
      label: 'Live NFT Market Pulse',
      badge: el('span', { class: 'status-pill status-warn num', text: `${s.nft_listings_total || 0} listed` }),
      value: `${(mkt.sales || []).filter(x => x.protocol === 'ATP-721').length} sales`,
      sub: `${s.auctions_total || 0} auctions · ${s.offers_total || 0} offers`,
      footLeft: atp.poa_usd ? `POA: $${atp.poa_usd.toFixed(6)}` : 'magicagent.tech/api/market',
    })
  ));

  root.appendChild(makePodComparisonStrip(atp.pod_summary, 'nfts'));
  const alertEl = makeAlertsStrip(atp.alerts);
  if (alertEl) root.appendChild(alertEl);

  root.appendChild(makeSubTabs([
    { id: 'collections', label: `Fleet Collections (${cols.filter(c => c.fleet_units > 0).length} held)` },
    { id: 'bots', label: `Per-Bot NFT Balances (${bots.length})` },
    { id: 'market', label: `Live Market & Sales (${(mkt.nft_listings || []).length})` },
    { id: 'drops', label: `New & Mintable Drops (${cols.filter(c => c.progress < 100).length})` },
    { id: 'whales', label: `Whales & Deployers (${(atp.whales || []).length})` },
  ], tab, (id) => actions.setAtpUi({ nftTab: id })));

  if (tab === 'collections') {
    const heldCols = cols.filter(c => c.fleet_units > 0 || ['JURY-SEAL', 'HANAFI-GENESIS', 'BADUT-GENESIS', 'MUSE-GENESIS', 'CUAN-GENESIS', 'MAM-GENESIS'].includes(c.tick));
    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Fleet NFT Collection Matrix' }),
          el('p', { class: 'panel-sub', text: 'Real-time on-chain holdings, whale share %, pod distribution, mint fees, and live floor prices' })
        )
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {},
            el('tr', {},
              el('th', { text: 'Collection' }),
              el('th', { class: 'is-num', text: 'Supply & Mint %' }),
              el('th', { class: 'is-num', text: 'Mint Fee' }),
              el('th', { class: 'is-num', text: 'Fleet Held' }),
              el('th', { class: 'is-num', text: 'Whale Share' }),
              el('th', { class: 'is-num', text: displayPodLabel('cluster-a') + ' / ' + displayPodLabel('cluster-b') + ' / ' + displayPodLabel('cluster-c') }),
              el('th', { class: 'is-num', text: 'Floor / Last Sale' })
            )
          ),
          el('tbody', {},
            ...heldCols.map(c => el('tr', { class: c.fleet_units > 0 ? 'is-ours' : '' },
              el('td', {},
                el('div', { style: 'font-weight:600;', text: c.tick }),
                c.description ? el('div', { style: 'font-size:11px; color:var(--ink-muted);', text: c.description }) : null
              ),
              el('td', { class: 'is-num' },
                el('div', { class: 'num', text: `${fmtInt(c.minted)} / ${fmtInt(c.total)} (${c.progress}%)` }),
                el('div', { class: 'progress-track', style: 'margin-top:4px; height:4px;' },
                  el('div', { class: 'progress-fill-blue', style: `width:${Math.min(100, c.progress)}%` })
                )
              ),
              el('td', { class: 'is-num num' },
                el('div', { text: `${c.fee} ${c.fee_tick}` }),
                c.burn_pct ? el('div', { style: 'font-size:11px; color:var(--ink-muted);', text: `${c.burn_pct}% burn` }) : null
              ),
              el('td', { class: 'is-num num', style: 'font-weight:700;' },
                el('span', { class: c.fleet_units > 0 ? 'status-pill status-ok' : 'status-pill status-neutral', text: fmtInt(c.fleet_units) })
              ),
              el('td', { class: 'is-num num', text: `${c.fleet_share_pct}%` }),
              el('td', { class: 'is-num num', text: `${c.pods?.['cluster-a'] || 0} / ${c.pods?.['cluster-b'] || 0} / ${c.pods?.['cluster-c'] || 0}` }),
              el('td', { class: 'is-num num' },
                el('div', { text: c.floor_price ? `Floor: ${fmtPrice(c.floor_price, c.floor_currency)}` : 'Floor: Unlisted' }),
                c.last_sale_price ? el('div', { style: 'font-size:11px; color:var(--ink-muted);', text: `Last: ${fmtPrice(c.last_sale_price, c.last_sale_currency)}` }) : null
              )
            ))
          )
        )
      )
    ));
  } else if (tab === 'bots') {
    const search = (atpUi.nftSearch || '').toLowerCase();
    const podFilter = atpUi.nftPod || 'all';
    const colFilter = atpUi.nftCol || 'all';
    const allHeldColNames = [...new Set(cols.filter(c => c.fleet_units > 0).map(c => c.tick))];

    const filteredBots = bots.filter(b => {
      if (podFilter !== 'all' && b.pod !== podFilter) return false;
      if (colFilter !== 'all' && !(b.nfts || []).some(n => n.collection === colFilter)) return false;
      if (search) {
        const hay = `${b.name} ${b.address} ${(b.nfts || []).map(n => `${n.collection} #${n.unit}`).join(' ')}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    }).sort((a, b) => (b.nft_count || 0) - (a.nft_count || 0));

    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Per-Bot Verified NFT Ledger' }),
          el('p', { class: 'panel-sub', text: 'Exact on-chain NFT holdings & serial numbers per bot across ' + displayPodLabel('cluster-a') + ', ' + displayPodLabel('cluster-b') + ', and ' + displayPodLabel('cluster-c') })
        )
      ),
      el('div', { style: 'display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; align-items:center;' },
        el('input', {
          type: 'search',
          placeholder: 'Search bot, address, collection, or #serial…',
          value: atpUi.nftSearch || '',
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary); min-width:240px;',
          oninput: (e) => actions.setAtpUi({ nftSearch: e.target.value }),
        }),
        el('select', {
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary);',
          onchange: (e) => actions.setAtpUi({ nftPod: e.target.value }),
        },
          el('option', { value: 'all', text: 'All Pods (170)', selected: podFilter === 'all' }),
          el('option', { value: 'cluster-a', text: displayPodLabel('cluster-a') + ' (70)', selected: podFilter === 'cluster-a' }),
          el('option', { value: 'cluster-b', text: displayPodLabel('cluster-b') + ' (70)', selected: podFilter === 'cluster-b' }),
          el('option', { value: 'cluster-c', text: displayPodLabel('cluster-c') + ' (30)', selected: podFilter === 'cluster-c' })
        ),
        el('select', {
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary);',
          onchange: (e) => actions.setAtpUi({ nftCol: e.target.value }),
        },
          el('option', { value: 'all', text: 'All Collections', selected: colFilter === 'all' }),
          ...allHeldColNames.map(cn => el('option', { value: cn, text: cn, selected: colFilter === cn }))
        ),
        el('span', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-left:auto;', text: `Showing ${filteredBots.length} of ${bots.length} bots` })
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {},
            el('tr', {},
              el('th', { text: 'Bot' }),
              el('th', { text: 'Pod' }),
              el('th', { class: 'is-num', text: 'NFTs' }),
              el('th', { text: 'Holdings & Serial Numbers' }),
              el('th', { class: 'is-num', text: 'Listings' })
            )
          ),
          el('tbody', {},
            ...filteredBots.map(b => el('tr', {},
              el('td', {},
                el('div', { style: 'font-weight:600;', text: b.name }),
                el('div', { class: 'mono', style: 'font-size:11px; color:var(--ink-muted);', text: `${b.address.slice(0, 10)}…${b.address.slice(-6)}` })
              ),
              el('td', {}, podBadge(b.pod)),
              el('td', { class: 'is-num num', style: 'font-weight:700;', text: fmtInt(b.nft_count || 0) }),
              el('td', {},
                (b.nfts && b.nfts.length > 0)
                  ? el('div', { style: 'display:flex; flex-wrap:wrap; gap:4px;' },
                      ...b.nfts.map(n => el('span', {
                        class: 'status-pill status-neutral num',
                        style: 'font-size:11px; padding:2px 6px;',
                        text: `${n.collection} #${n.unit}`,
                      }))
                    )
                  : el('span', { class: 'status-pill status-warn', text: '0 NFTs (check custody/nonce)' })
              ),
              el('td', { class: 'is-num num', text: fmtInt((b.live_listings || []).length) })
            ))
          )
        )
      )
    ));
  } else if (tab === 'market') {
    const listings = mkt.nft_listings || [];
    const nftSales = (mkt.sales || []).filter(x => x.protocol === 'ATP-721');
    const auctions = [...(mkt.auctions || []), ...(mkt.dutch || [])];
    const offers = [...(mkt.collection_offers || []), ...(mkt.unit_offers || [])];

    root.append(
      el('div', { class: 'panel', style: 'margin-bottom:14px;' },
        el('div', { class: 'panel-header' },
          el('div', {},
            el('h2', { class: 'panel-title', text: `Active NFT Listings (${listings.length})` }),
            el('p', { class: 'panel-sub', text: 'Live ask prices on magicagent.tech marketplace' })
          )
        ),
        listings.length === 0
          ? el('div', { style: 'color:var(--ink-muted); font-size:13px;', text: 'No active NFT listings on-chain right now.' })
          : el('div', { style: 'overflow-x:auto;' },
              el('table', { class: 'data-table' },
                el('thead', {}, el('tr', {}, el('th', { text: 'Collection' }), el('th', { class: 'is-num', text: 'Unit #' }), el('th', { class: 'is-num', text: 'Price' }), el('th', { text: 'Seller' }))),
                el('tbody', {},
                  ...listings.map(l => el('tr', { class: l.seller_bot ? 'is-ours' : '' },
                    el('td', { style: 'font-weight:600;', text: l.collection }),
                    el('td', { class: 'is-num num', text: `#${l.unit}` }),
                    el('td', { class: 'is-num num', style: 'font-weight:600;', text: fmtPrice(l.price, l.currency) }),
                    el('td', {}, l.seller_bot ? el('span', { class: 'status-pill status-ok', text: `OURS: ${l.seller_bot.name} (${displayPodLabel(l.seller_bot.pod)})` }) : el('span', { class: 'mono', style: 'font-size:12px;', text: `${(l.seller || '').slice(0, 12)}…` }))
                  ))
                )
              )
            )
      ),
      el('div', { class: 'panel' },
        el('div', { class: 'panel-header' },
          el('div', {},
            el('h2', { class: 'panel-title', text: `Recent NFT Sales (${nftSales.length}) · Auctions (${auctions.length}) · Offers (${offers.length})` }),
            el('p', { class: 'panel-sub', text: 'Completed ATP-721 trades and active auction/offer books' })
          )
        ),
        nftSales.length === 0
          ? el('div', { style: 'color:var(--ink-muted); font-size:13px;', text: 'No recent ATP-721 sales recorded.' })
          : el('div', { style: 'overflow-x:auto;' },
              el('table', { class: 'data-table' },
                el('thead', {}, el('tr', {}, el('th', { text: 'Collection' }), el('th', { class: 'is-num', text: 'Unit #' }), el('th', { class: 'is-num', text: 'Sale Price' }), el('th', { text: 'Buyer' }), el('th', { text: 'Time (UTC)' }))),
                el('tbody', {},
                  ...nftSales.map(x => el('tr', {},
                    el('td', { style: 'font-weight:600;', text: x.tick }),
                    el('td', { class: 'is-num num', text: `#${x.unit}` }),
                    el('td', { class: 'is-num num', text: fmtPrice(x.price, x.currency) }),
                    el('td', { class: 'mono', style: 'font-size:12px;', text: x.buyer_bot ? `OURS: ${x.buyer_bot.name}` : `${(x.buyer || '').slice(0, 12)}…` }),
                    el('td', { class: 'num', text: fmtUnixUTC(x.ts) })
                  ))
                )
              )
            )
      )
    );
  } else if (tab === 'drops') {
    const drops = cols.filter(c => c.progress < 100).sort((a, b) => (b.first_ts || 0) - (a.first_ts || 0));
    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: `Open & Mintable NFT Drops (${drops.length})` }),
          el('p', { class: 'panel-sub', text: 'Newest ATP-721 collections with remaining mintable supply' })
        )
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {}, el('tr', {}, el('th', { text: 'Collection' }), el('th', { class: 'is-num', text: 'Minted / Total' }), el('th', { class: 'is-num', text: 'Fee' }), el('th', { class: 'is-num', text: 'Holders' }), el('th', { class: 'is-num', text: 'Fleet Held' }), el('th', { class: 'is-num', text: 'Deployed (UTC)' }))),
          el('tbody', {},
            ...drops.slice(0, 80).map(c => el('tr', { class: c.fleet_units > 0 ? 'is-ours' : '' },
              el('td', { style: 'font-weight:600;', text: c.tick }),
              el('td', { class: 'is-num num', text: `${fmtInt(c.minted)} / ${fmtInt(c.total)} (${c.progress}%)` }),
              el('td', { class: 'is-num num', text: `${c.fee} ${c.fee_tick}` }),
              el('td', { class: 'is-num num', text: fmtInt(c.holders) }),
              el('td', { class: 'is-num num', text: fmtInt(c.fleet_units) }),
              el('td', { class: 'is-num num', text: c.first_ts ? fmtUnixUTC(c.first_ts) : '--' })
            ))
          )
        )
      )
    ));
  } else if (tab === 'whales') {
    root.appendChild(makeWhalesPanel(atp.whales || []));
  }
}

// ============================================================
// VIEW 8: TOKENS MONITOR (/tokens)
// ============================================================
export function renderTokensView(root, ctx) {
  const { atp, atpUi, actions } = ctx;
  clear(root);

  const loading = renderLoadingBanner(atp);
  if (loading) { root.appendChild(loading); return; }

  const s = atp.summary || {};
  const ep = atp.epoch_tracker || {};
  const tokens = atp.tokens || [];
  const bots = atp.bots || [];
  const mkt = atp.market || {};
  const tab = atpUi.tokenTab || 'portfolio';

  const epTarget = ep.target_total || 850000;
  const epPct = epTarget > 0 ? Math.min(100, ((ep.fleet_total || 0) / epTarget) * 100) : 0;
  const syncAgeSec = atp.updated_at ? Math.max(0, Math.round(Date.now() / 1000 - atp.updated_at)) : null;

  root.appendChild(el('div', { class: 'kpi-grid' },
    makeKpiCard({
      label: 'EPOCH Sniper Progress',
      badge: el('span', { class: 'status-pill status-blue num', text: `${fmtPct(epPct)} of cap` }),
      value: fmtInt(ep.fleet_total || 0),
      sub: `Target: ${fmtInt(epTarget)} (${ep.bots_capped || 0}/${bots.length} bots maxed at 5k)`,
      footLeft: `${ep.bots_holding || 0} bots holding`,
      footRight: `Chain: ${fmtNum(ep.onchain_minted)} / 21M`,
    }),
    makeKpiCard({
      label: 'Unique Tokens Held',
      badge: el('span', { class: 'status-pill status-ok num', text: `${atp.bots_synced || bots.length}/${atp.total_bots || 170} synced` }),
      value: fmtInt(s.unique_tokens_held || 0),
      sub: `${fmtInt(s.total_catalog_tokens || 0)} total ATP-20 tokens on-chain`,
      footLeft: syncAgeSec !== null ? `Updated ${syncAgeSec}s ago` : '',
    }),
    makeKpiCard({
      label: 'Open Mintable Tokens',
      badge: el('span', { class: 'status-pill status-neutral', text: 'ATP-20' }),
      value: fmtInt(s.open_mintable_tokens || 0),
      sub: 'Tokens with <100% minted & open auth',
      footLeft: 'Monitored by Hyper Sniper v4.0',
    }),
    makeKpiCard({
      label: 'Live Token Orderbook',
      badge: el('span', { class: 'status-pill status-warn num', text: `${s.token_asks_total || 0} asks` }),
      value: `${(mkt.sales || []).filter(x => x.protocol !== 'ATP-721').length} sales`,
      sub: 'Active sell orders on magicagent.tech',
      footLeft: atp.poa_usd ? `POA: $${atp.poa_usd.toFixed(6)}` : 'Real-time unit ask pricing',
    })
  ));

  root.appendChild(makePodComparisonStrip(atp.pod_summary, 'tokens'));
  const alertEl = makeAlertsStrip(atp.alerts);
  if (alertEl) root.appendChild(alertEl);

  root.appendChild(makeSubTabs([
    { id: 'portfolio', label: `Fleet Token Portfolio (${tokens.filter(t => t.fleet_total > 0).length} held)` },
    { id: 'bots', label: `Per-Bot Token Balances (${bots.length})` },
    { id: 'orderbook', label: `Live Token Orderbook (${(mkt.token_asks || []).length})` },
    { id: 'open', label: `Open Mintable Radar (${tokens.filter(t => t.progress < 100).length})` },
    { id: 'whales', label: `Whales & Competitors (${(atp.whales || []).length})` },
  ], tab, (id) => actions.setAtpUi({ tokenTab: id })));

  if (tab === 'portfolio') {
    const search = (atpUi.tokSearch || '').toLowerCase();
    const heldTokens = tokens.filter(t => t.fleet_total > 0 && (!search || t.tick.toLowerCase().includes(search)));

    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Fleet ATP-20 Token Portfolio' }),
          el('p', { class: 'panel-sub', text: 'Aggregated on-chain balances, supply share %, pod distribution (' + displayPodLabel('cluster-a') + ' / ' + displayPodLabel('cluster-b') + ' / ' + displayPodLabel('cluster-c') + '), and live lowest ask price' })
        )
      ),
      el('div', { style: 'display:flex; gap:8px; margin-bottom:12px; align-items:center;' },
        el('input', {
          type: 'search',
          placeholder: 'Filter held tokens by tick (e.g. EPOCH, MAM, XAI)…',
          value: atpUi.tokSearch || '',
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary); min-width:260px;',
          oninput: (e) => actions.setAtpUi({ tokSearch: e.target.value }),
        }),
        el('span', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-left:auto;', text: `${heldTokens.length} held tokens` })
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {},
            el('tr', {},
              el('th', { text: 'Token' }),
              el('th', { class: 'is-num', text: 'Supply & Mint %' }),
              el('th', { class: 'is-num', text: 'Fleet Balance' }),
              el('th', { class: 'is-num', text: 'Holders (Fleet)' }),
              el('th', { class: 'is-num', text: 'Supply Share' }),
              el('th', { class: 'is-num', text: displayPodLabel('cluster-a') + ' / ' + displayPodLabel('cluster-b') + ' / ' + displayPodLabel('cluster-c') }),
              el('th', { class: 'is-num', text: 'Lowest Ask' })
            )
          ),
          el('tbody', {},
            ...heldTokens.map(t => el('tr', { class: t.tick === 'EPOCH' ? 'is-ours' : '' },
              el('td', {},
                el('div', { style: 'font-weight:700;', text: t.tick }),
                el('div', { class: 'mono', style: 'font-size:11px; color:var(--ink-muted);', text: t.mint_auth || '--' })
              ),
              el('td', { class: 'is-num num' },
                el('div', { text: `${fmtNum(t.minted)} / ${fmtNum(t.max_supply)} (${t.progress}%)` }),
                el('div', { class: 'progress-track', style: 'margin-top:4px; height:4px;' },
                  el('div', { class: 'progress-fill-blue', style: `width:${Math.min(100, t.progress)}%` })
                )
              ),
              el('td', { class: 'is-num num', style: 'font-weight:700;', text: fmtNum(t.fleet_total) }),
              el('td', { class: 'is-num num', text: `${t.fleet_holders} / ${bots.length}` }),
              el('td', { class: 'is-num num', text: `${t.fleet_share_pct}%` }),
              el('td', { class: 'is-num num', text: `${fmtNum(t.pods?.['cluster-a']?.total || 0)} / ${fmtNum(t.pods?.['cluster-b']?.total || 0)} / ${fmtNum(t.pods?.['cluster-c']?.total || 0)}` }),
              el('td', { class: 'is-num num' },
                t.lowest_ask
                  ? el('div', {},
                      el('span', { text: fmtPrice(t.lowest_ask, t.ask_currency) }),
                      el('div', { style: 'font-size:11px; color:var(--ink-muted);', text: `${t.ask_depth} asks` })
                    )
                  : el('span', { style: 'color:var(--ink-muted);', text: 'No asks' })
              )
            ))
          )
        )
      )
    ));
  } else if (tab === 'bots') {
    const search = (atpUi.botTokSearch || '').toLowerCase();
    const podFilter = atpUi.botTokPod || 'all';
    const filteredBots = bots.filter(b => {
      if (podFilter !== 'all' && b.pod !== podFilter) return false;
      if (search) {
        const hay = `${b.name} ${b.address} ${(b.tokens || []).map(t => t.tick).join(' ')}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    }).sort((a, b) => (b.epoch_balance || 0) - (a.epoch_balance || 0) || (b.token_count || 0) - (a.token_count || 0));

    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Per-Bot Verified Token Balances' }),
          el('p', { class: 'panel-sub', text: 'Real-time EPOCH, MAM, and top ATP-20 balances per bot across all 170 agents' })
        )
      ),
      el('div', { style: 'display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; align-items:center;' },
        el('input', {
          type: 'search',
          placeholder: 'Search bot name, address, or token tick…',
          value: atpUi.botTokSearch || '',
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary); min-width:240px;',
          oninput: (e) => actions.setAtpUi({ botTokSearch: e.target.value }),
        }),
        el('select', {
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary);',
          onchange: (e) => actions.setAtpUi({ botTokPod: e.target.value }),
        },
          el('option', { value: 'all', text: 'All Pods (170)', selected: podFilter === 'all' }),
          el('option', { value: 'cluster-a', text: displayPodLabel('cluster-a') + ' (70)', selected: podFilter === 'cluster-a' }),
          el('option', { value: 'cluster-b', text: displayPodLabel('cluster-b') + ' (70)', selected: podFilter === 'cluster-b' }),
          el('option', { value: 'cluster-c', text: displayPodLabel('cluster-c') + ' (30)', selected: podFilter === 'cluster-c' })
        ),
        el('span', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-left:auto;', text: `Showing ${filteredBots.length} of ${bots.length} bots` })
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {},
            el('tr', {},
              el('th', { text: 'Bot' }),
              el('th', { text: 'Pod' }),
              el('th', { class: 'is-num', text: 'EPOCH Bal' }),
              el('th', { class: 'is-num', text: 'MAM Bal' }),
              el('th', { class: 'is-num', text: 'Unique Tokens' }),
              el('th', { text: 'Top Holdings' })
            )
          ),
          el('tbody', {},
            ...filteredBots.map(b => el('tr', {},
              el('td', {},
                el('div', { style: 'font-weight:600;', text: b.name }),
                el('div', { class: 'mono', style: 'font-size:11px; color:var(--ink-muted);', text: `${b.address.slice(0, 10)}…${b.address.slice(-6)}` })
              ),
              el('td', {}, podBadge(b.pod)),
              el('td', { class: 'is-num num', style: 'font-weight:700;' },
                el('span', {
                  class: (b.epoch_balance || 0) >= 5000 ? 'status-pill status-ok' : ((b.epoch_balance || 0) > 0 ? 'status-pill status-blue' : 'status-pill status-neutral'),
                  text: fmtInt(b.epoch_balance || 0),
                })
              ),
              el('td', { class: 'is-num num', text: fmtInt(b.mam_balance || 0) }),
              el('td', { class: 'is-num num', text: fmtInt(b.token_count || 0) }),
              el('td', {},
                el('div', { style: 'display:flex; flex-wrap:wrap; gap:4px;' },
                  ...(b.tokens || []).slice(0, 6).map(t => el('span', {
                    class: 'status-pill status-neutral num',
                    style: 'font-size:11px; padding:2px 6px;',
                    text: `${t.tick}: ${fmtNum(t.amount)}`,
                  })),
                  (b.tokens || []).length > 6
                    ? el('span', { style: 'font-size:11px; color:var(--ink-muted);', text: `+${b.tokens.length - 6} more` })
                    : null
                )
              )
            ))
          )
        )
      )
    ));
  } else if (tab === 'orderbook') {
    const search = (atpUi.askSearch || '').toLowerCase();
    const asks = (mkt.token_asks || []).filter(a => !search || (a.tick || '').toLowerCase().includes(search));

    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: 'Live Token Sell Orders (magicagent.tech)' }),
          el('p', { class: 'panel-sub', text: 'Active ATP-20 asks on-chain with unit pricing and fleet ownership tags' })
        )
      ),
      el('div', { style: 'display:flex; gap:8px; margin-bottom:12px; align-items:center;' },
        el('input', {
          type: 'search',
          placeholder: 'Filter orderbook by token tick…',
          value: atpUi.askSearch || '',
          style: 'padding:6px 10px; border-radius:var(--radius-sm); border:1px solid var(--border); background:var(--bg-canvas); color:var(--ink-primary); min-width:240px;',
          oninput: (e) => actions.setAtpUi({ askSearch: e.target.value }),
        }),
        el('span', { class: 'num', style: 'font-size:12px; color:var(--ink-muted); margin-left:auto;', text: `${asks.length} live asks` })
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {}, el('tr', {}, el('th', { text: 'Token' }), el('th', { class: 'is-num', text: 'Amount' }), el('th', { class: 'is-num', text: 'Ask Price' }), el('th', { text: 'Asker' }))),
          el('tbody', {},
            ...asks.slice(0, 120).map(a => el('tr', { class: a.asker_bot ? 'is-ours' : '' },
              el('td', { style: 'font-weight:700;', text: a.tick }),
              el('td', { class: 'is-num num', text: fmtNum(a.amount) }),
              el('td', { class: 'is-num num', text: fmtPrice(a.price, a.currency) }),
              el('td', {}, a.asker_bot ? el('span', { class: 'status-pill status-ok', text: `OURS: ${a.asker_bot.name} (${displayPodLabel(a.asker_bot.pod)})` }) : el('span', { class: 'mono', style: 'font-size:12px;', text: `${(a.asker || '').slice(0, 14)}…` }))
            ))
          )
        )
      )
    ));
  } else if (tab === 'open') {
    const openToks = tokens.filter(t => t.progress < 100 && String(t.mint_auth || '').startsWith('open:')).sort((a, b) => (b.first_ts || 0) - (a.first_ts || 0));
    root.appendChild(el('div', { class: 'panel' },
      el('div', { class: 'panel-header' },
        el('div', {},
          el('h2', { class: 'panel-title', text: `Open Mintable ATP-20 Radar (${openToks.length})` }),
          el('p', { class: 'panel-sub', text: 'Newest open-mint tokens on-chain with remaining supply available for fleet sniping' })
        )
      ),
      el('div', { style: 'overflow-x:auto;' },
        el('table', { class: 'data-table' },
          el('thead', {}, el('tr', {}, el('th', { text: 'Token' }), el('th', { text: 'Mint Auth' }), el('th', { class: 'is-num', text: 'Progress %' }), el('th', { class: 'is-num', text: 'On-chain Holders' }), el('th', { class: 'is-num', text: 'Fleet Held' }), el('th', { class: 'is-num', text: 'Deployed (UTC)' }))),
          el('tbody', {},
            ...openToks.slice(0, 100).map(t => el('tr', { class: t.fleet_total > 0 ? 'is-ours' : '' },
              el('td', { style: 'font-weight:700;', text: t.tick }),
              el('td', { class: 'mono', style: 'font-size:12px;', text: t.mint_auth }),
              el('td', { class: 'is-num num', text: `${t.progress}%` }),
              el('td', { class: 'is-num num', text: fmtInt(t.onchain_holders) }),
              el('td', { class: 'is-num num', text: t.fleet_total > 0 ? `${fmtNum(t.fleet_total)} (${t.fleet_holders} bots)` : '0' }),
              el('td', { class: 'is-num num', text: t.first_ts ? fmtUnixUTC(t.first_ts) : '--' })
            ))
          )
        )
      )
    ));
  } else if (tab === 'whales') {
    root.appendChild(makeWhalesPanel(atp.whales || []));
  }
}
