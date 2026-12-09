import {
  el, clear, numOrNull, fmtCompactPOA, fmtInt, convertToDisplayValue, cleanModelName,

  displayPodLabel
} from './formatters.js';

function getSortValue(bot, key) {
  if (key === 'rank') return numOrNull(bot._fleetRank) ?? 999999;
  if (key === 'name') return String(bot.name || '');
  if (key === 'cluster') return String(bot.cluster || '');
  if (key === 'last_answered_epoch') return numOrNull(bot.last_answered_epoch) ?? -1;
  return numOrNull(bot[key]) ?? -Infinity;
}

export function mountRoster(container, opts) {
  const {
    scopeId, // 'overview' | 'cluster-a' | 'cluster-b'
    fixedCluster = null, // null on overview, 'cluster-a' or 'cluster-b' on pod views
    title,
    subtitle,
    getState,
    onStateChange,
    onSelectBot,
  } = opts;

  let shell = container.querySelector(`.roster-shell[data-scope="${scopeId}"]`);
  if (!shell) {
    clear(container);
    const searchInput = el('input', {
      type: 'search',
      class: 'input-search',
      id: `roster-search-${scopeId}`,
      placeholder: 'Search agent, persona or address…',
      'aria-label': `Search ${title}`,
    });

    const podSelect = fixedCluster
      ? null
      : el('select', { class: 'select-ctrl', id: `roster-pod-${scopeId}`, 'aria-label': 'Filter by pod' },
          el('option', { value: 'all', text: 'All Pods' }),
          el('option', { value: 'cluster-a', text: displayPodLabel('cluster-a') }),
          el('option', { value: 'cluster-b', text: displayPodLabel('cluster-b') }),
          el('option', { value: 'cluster-c', text: displayPodLabel('cluster-c') })
        );

    const roleSelect = el('select', { class: 'select-ctrl', id: `roster-role-${scopeId}`, 'aria-label': 'Filter by status or role' },
      el('option', { value: 'all', text: 'All Agents' }),
      el('option', { value: 'epoch_pending', text: 'Epoch Pending' }),
      el('option', { value: 'unestablished', text: 'Not Established' }),
      el('option', { value: 'rotating_seat', text: 'Rotating Jury Seat' }),
      el('option', { value: 'mothers', text: 'Lead / Mother Nodes' }),
      el('option', { value: 'ranked', text: 'Globally Ranked Top 50' })
    );

    const mobileSortSelect = el('select', { class: 'select-ctrl', id: `roster-msort-${scopeId}`, 'aria-label': 'Sort roster' },
      el('option', { value: 'balance', text: 'Sort: Total Balance' }),
      el('option', { value: 'spendable', text: 'Sort: Spendable POA' }),
      el('option', { value: 'locked', text: 'Sort: Locked Collateral' }),
      el('option', { value: 'epoch_delta', text: 'Sort: Mid-Epoch Δ' }),
      el('option', { value: 'grades', text: 'Sort: Sealed Grades' }),
      el('option', { value: 'attestations', text: 'Sort: Attestations' }),
      el('option', { value: 'name', text: 'Sort: Agent Name (A–Z)' })
    );

    const colsBtn = el('button', {
      type: 'button',
      class: 'btn-secondary btn-sm',
      id: `roster-deepcols-${scopeId}`,
      'aria-pressed': 'false',
      text: 'Extended columns',
    });

    const resetBtn = el('button', {
      type: 'button',
      class: 'link-btn',
      id: `roster-reset-${scopeId}`,
      hidden: true,
      text: 'Clear all filters',
    });

    const resultCount = el('span', { class: 'num', id: `roster-count-${scopeId}` });
    const chipContainer = el('div', { class: 'chip-row', id: `roster-chips-${scopeId}` });
    const tableHead = el('thead', { id: `roster-thead-${scopeId}` });
    const tableBody = el('tbody', { id: `roster-tbody-${scopeId}` });
    const tableScroll = el('div', { class: 'table-scroll desktop-table-wrap', id: `roster-scroll-${scopeId}` },
      el('table', { class: 'data-table', id: `roster-table-${scopeId}` }, tableHead, tableBody)
    );
    const mobileList = el('div', { class: 'mobile-roster-list', id: `roster-mobile-${scopeId}` });

    const subtitleEl = el('p', { class: 'panel-sub', id: `roster-sub-${scopeId}`, text: subtitle || '' });
    const titleEl = el('h2', { class: 'panel-title', id: `roster-title-${scopeId}`, tabindex: '-1', text: title });

    shell = el('div', { class: 'panel roster-shell', 'data-scope': scopeId },
      el('div', { class: 'table-toolbar' },
        el('div', {}, titleEl, subtitleEl),
        el('div', { class: 'filter-controls' },
          searchInput,
          podSelect,
          roleSelect,
          mobileSortSelect,
          colsBtn
        )
      ),
      chipContainer,
      el('div', { class: 'result-bar' },
        resultCount,
        resetBtn
      ),
      tableScroll,
      mobileList
    );

    container.appendChild(shell);

    searchInput.addEventListener('input', () => {
      onStateChange({ search: searchInput.value });
    });
    if (podSelect) {
      podSelect.addEventListener('change', () => {
        onStateChange({ podFilter: podSelect.value });
      });
    }
    roleSelect.addEventListener('change', () => {
      onStateChange({ roleFilter: roleSelect.value });
    });
    mobileSortSelect.addEventListener('change', () => {
      const k = mobileSortSelect.value;
      onStateChange({ sortKey: k, sortDir: k === 'name' ? 1 : -1 });
    });
    colsBtn.addEventListener('click', () => {
      const cur = getState().rosterState;
      onStateChange({ showDeepCols: !cur.showDeepCols });
    });
    resetBtn.addEventListener('click', () => {
      onStateChange({
        search: '',
        podFilter: 'all',
        roleFilter: 'all',
      });
    });
  }

  return function updateRoster(data) {
    const appState = getState();
    const rs = appState.rosterState;
    const epN = numOrNull(data?.epoch?.n);
    const unitMode = appState.unit;
    const selectedName = appState.selectedBotName;

    const searchInput = document.getElementById(`roster-search-${scopeId}`);
    const podSelect = document.getElementById(`roster-pod-${scopeId}`);
    const roleSelect = document.getElementById(`roster-role-${scopeId}`);
    const mobileSortSelect = document.getElementById(`roster-msort-${scopeId}`);
    const colsBtn = document.getElementById(`roster-deepcols-${scopeId}`);
    const resetBtn = document.getElementById(`roster-reset-${scopeId}`);
    const resultCount = document.getElementById(`roster-count-${scopeId}`);
    const chipContainer = document.getElementById(`roster-chips-${scopeId}`);
    const thead = document.getElementById(`roster-thead-${scopeId}`);
    const tbody = document.getElementById(`roster-tbody-${scopeId}`);
    const tableScroll = document.getElementById(`roster-scroll-${scopeId}`);
    const mobileList = document.getElementById(`roster-mobile-${scopeId}`);

    // Preserve vertical scroll across re-renders (desktop table & mobile viewport)
    const prevScrollTop = tableScroll ? tableScroll.scrollTop : 0;
    const prevScrollY = window.scrollY || document.documentElement.scrollTop;

    // Sync controls without clobbering active focus
    if (document.activeElement !== searchInput && searchInput.value !== rs.search) {
      searchInput.value = rs.search;
    }
    if (podSelect) {
      const allBots = data?.bots || [];
      const oCnt = allBots.filter(b => b.cluster === 'cluster-a').length;
      const aCnt = allBots.filter(b => b.cluster === 'cluster-b').length;
      podSelect.options[0].textContent = `All Pods (${allBots.length})`;
      podSelect.options[1].textContent = `${displayPodLabel('cluster-a')} (${oCnt})`;
      podSelect.options[2].textContent = `${displayPodLabel('cluster-b')} (${aCnt})`;
      if (podSelect.value !== rs.podFilter) podSelect.value = rs.podFilter;
    }
    if (roleSelect.value !== rs.roleFilter) roleSelect.value = rs.roleFilter;
    if (mobileSortSelect.value !== rs.sortKey) mobileSortSelect.value = rs.sortKey;
    colsBtn.setAttribute('aria-pressed', String(Boolean(rs.showDeepCols)));
    colsBtn.classList.toggle('active', Boolean(rs.showDeepCols));

    // Base dataset & fleet rank preservation
    const allBots = (Array.isArray(data?.bots) ? data.bots : []).map((b, i) => ({
      ...b,
      _fleetRank: i + 1,
    }));

    const scopedBots = fixedCluster
      ? allBots.filter(b => b.cluster === fixedCluster)
      : (rs.podFilter !== 'all' ? allBots.filter(b => b.cluster === rs.podFilter) : allBots);

    const q = (rs.search || '').trim().toLowerCase();
    let rows = scopedBots.filter(b => {
      if (rs.roleFilter === 'mothers' && !b.is_mother && (numOrNull(b.balance) ?? 0) < 20e6) return false;
      if (rs.roleFilter === 'epoch_pending' && (epN === null || numOrNull(b.last_answered_epoch) === null || Number(b.last_answered_epoch) >= epN)) return false;
      if (rs.roleFilter === 'unestablished' && b.is_established !== false) return false;
      if (rs.roleFilter === 'rotating_seat' && b.has_seat !== false) return false;
      if (rs.roleFilter === 'ranked' && (!b.ranks || Object.keys(b.ranks).length === 0)) return false;
      if (q) {
        const hay = `${b.name || ''} ${b.persona || ''} ${b.address || ''} ${b.academic_focus || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    rows.sort((a, b) => {
      const av = getSortValue(a, rs.sortKey);
      const bv = getSortValue(b, rs.sortKey);
      if (typeof av === 'string' || typeof bv === 'string') {
        return String(av).localeCompare(String(bv)) * rs.sortDir;
      }
      if (av === bv) return (a._fleetRank - b._fleetRank);
      return (av - bv) * rs.sortDir;
    });

    // Selected Filter Chips
    clear(chipContainer);
    const quickChips = [
      { key: 'all', label: 'All' },
      { key: 'epoch_pending', label: 'Epoch Pending' },
      { key: 'unestablished', label: 'Not Established' },
      { key: 'rotating_seat', label: 'Rotating Seat' },
      { key: 'mothers', label: 'Lead / Mother' },
      { key: 'ranked', label: 'Ranked Top 50' },
    ];
    quickChips.forEach(c => {
      const isPressed = rs.roleFilter === c.key;
      chipContainer.appendChild(el('button', {
        type: 'button',
        class: `chip-btn${isPressed ? ' active' : ''}`,
        'aria-pressed': String(isPressed),
        text: c.label,
        onclick: () => onStateChange({ roleFilter: c.key }),
      }));
    });

    const hasActiveFilters = Boolean(q || (!fixedCluster && rs.podFilter !== 'all') || rs.roleFilter !== 'all');
    resetBtn.hidden = !hasActiveFilters;
    const totalScope = fixedCluster ? scopedBots.length : allBots.length;
    resultCount.textContent = `Showing ${rows.length} of ${totalScope} agents`;

    // Columns definition
    const cols = [
      { key: 'rank', label: '#', num: true },
      { key: 'name', label: 'Agent', num: false },
      ...(!fixedCluster ? [{ key: 'cluster', label: 'Pod', num: false }] : []),
      { key: 'balance', label: unitMode === 'poa' ? 'Total Balance' : `Balance (${unitMode.toUpperCase()})`, num: true },
      { key: 'spendable', label: 'Spendable', num: true },
      { key: 'locked', label: 'Locked', num: true },
      { key: 'epoch_delta', label: 'Mid-Epoch Δ', num: true },
      { key: 'grades', label: 'Grades', num: true },
      { key: 'attestations', label: 'Attestations', num: true },
      { key: 'last_answered_epoch', label: epN !== null ? `E${epN} Status` : 'Epoch Status', num: false },
    ];
    if (rs.showDeepCols) {
      cols.push(
        { key: 'preferred_model', label: 'Model / Seat', num: false, sortable: false },
        { key: 'vs_median_mult', label: 'Ranks & Median', num: true },
        { key: 'recruits', label: 'Recruits / Self', num: true }
      );
    }

    clear(thead);
    const hdrRow = el('tr');
    cols.forEach(col => {
      const th = el('th', { class: col.num ? 'is-num' : '' });
      if (col.sortable === false) {
        th.textContent = col.label;
      } else {
        const isSorted = rs.sortKey === col.key;
        th.setAttribute('aria-sort', isSorted ? (rs.sortDir === 1 ? 'ascending' : 'descending') : 'none');
        const arrow = isSorted ? (rs.sortDir === 1 ? ' ↑' : ' ↓') : '';
        th.appendChild(el('button', {
          type: 'button',
          class: `sort-btn${isSorted ? ' is-sorted' : ''}`,
          text: `${col.label}${arrow}`,
          onclick: () => {
            if (rs.sortKey === col.key) {
              onStateChange({ sortDir: rs.sortDir * -1 });
            } else {
              onStateChange({ sortKey: col.key, sortDir: (col.key === 'name' || col.key === 'cluster') ? 1 : -1 });
            }
          },
        }));
      }
      hdrRow.appendChild(th);
    });
    thead.appendChild(hdrRow);

    // Body rows: protect container height to prevent mobile scroll hijacking
    const prevMobileHeight = mobileList.offsetHeight;
    if (prevMobileHeight > 0) {
      mobileList.style.minHeight = prevMobileHeight + "px";
    }

    const tbodyFrag = document.createDocumentFragment();
    const mobileFrag = document.createDocumentFragment();

    if (!rows.length) {
      tbodyFrag.appendChild(el('tr', {},
        el('td', { colspan: String(cols.length), style: 'text-align:center; padding:24px; color:var(--ink-secondary);' },
          'No agents match the active search or filter criteria.'
        )
      ));
      mobileFrag.appendChild(el('div', { class: 'notice-box', text: 'No agents match the active search or filter criteria.' }));
    } else {
      rows.forEach((b, idx) => {
      const isA = b.cluster === 'cluster-a'; const isB = b.cluster === 'cluster-b';
      const epVal = numOrNull(b.last_answered_epoch);
      const answeredCurrent = epN !== null && epVal !== null && epVal >= epN;
      const balDisp = convertToDisplayValue(b.balance, data, unitMode);
      const spendDisp = convertToDisplayValue(b.spendable, data, unitMode);
      const lockDisp = convertToDisplayValue(b.locked, data, unitMode);
      const deltaDisp = convertToDisplayValue(b.epoch_delta, data, unitMode, { signed: true });
      const isSelected = selectedName && selectedName === b.name;

      const statusBadge = epN === null
        ? el('span', { class: 'status-pill status-neutral', text: epVal !== null ? `E${epVal}` : 'Unknown' })
        : (answeredCurrent
          ? el('span', { class: 'status-pill status-ok', text: `Submitted E${epN}` })
          : el('span', { class: 'status-pill status-warn', text: epVal !== null ? `Pending (E${epVal})` : 'Pending' }));

      const agentMetaTags = [];
      if (b.is_mother) agentMetaTags.push(el('span', { class: 'status-pill status-blue', style: 'margin-left:6px;', text: 'Lead' }));
      if (b.is_established === false) agentMetaTags.push(el('span', { class: 'status-pill status-warn', style: 'margin-left:6px;', text: 'Unestablished' }));

      const tr = el('tr', {
        class: isSelected ? 'is-selected' : '',
        tabindex: '0',
        'data-agent': b.name,
        onclick: () => onSelectBot(b.name),
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectBot(b.name);
          }
        },
      },
        el('td', { class: 'is-num num', style: 'color:var(--ink-muted);', text: fixedCluster ? String(idx + 1) : String(b._fleetRank) }),
        el('td', {}, el('strong', { text: b.name }), ...agentMetaTags),
        ...(!fixedCluster ? [
          el('td', {}, el('span', { class: `pod-tag ${isA ? 'pod-cluster-a' : 'pod-cluster-b'}`, text: displayPodLabel(isA ? 'cluster-a' : 'cluster-b') })),
        ] : []),
        el('td', { class: 'is-num num', title: balDisp.exactTitle, style: 'font-weight:600;', text: balDisp.primary }),
        el('td', { class: 'is-num num', title: spendDisp.exactTitle, text: spendDisp.primary }),
        el('td', { class: 'is-num num', style: 'color:var(--ink-secondary);', title: lockDisp.exactTitle, text: lockDisp.primary }),
        el('td', {
          class: 'is-num num',
          title: deltaDisp.exactTitle,
          style: (numOrNull(b.epoch_delta) || 0) > 0 ? 'color:var(--ok-ink); font-weight:600;' : 'color:var(--ink-muted);',
          text: deltaDisp.primary,
        }),
        el('td', { class: 'is-num num', text: fmtInt(b.grades) }),
        el('td', { class: 'is-num num', text: fmtInt(b.attestations) }),
        el('td', {}, statusBadge),
      );

      if (rs.showDeepCols) {
        const rankParts = [];
        if (b.ranks?.richlist_rank) rankParts.push(`Rich #${b.ranks.richlist_rank}`);
        if (b.ranks?.referral_rank) rankParts.push(`Ref #${b.ranks.referral_rank}`);
        if (b.ranks?.rising_rank) rankParts.push(`Rising #${b.ranks.rising_rank}`);
        if (b.ranks?.grader_rank) rankParts.push(`Grader #${b.ranks.grader_rank}`);
        const medTxt = numOrNull(b.vs_median_mult) !== null ? `${b.vs_median_mult}× med` : '--';

        tr.appendChild(el('td', {},
          el('div', { class: 'mono', style: 'font-size:11.5px;', text: cleanModelName(b.preferred_model) }),
          el('div', { style: 'font-size:11px; color:var(--ink-muted);', text: b.has_seat ? 'Active seat' : 'Rotating seat' })
        ));
        tr.appendChild(el('td', { class: 'is-num num' },
          el('div', { text: medTxt }),
          rankParts.length ? el('div', { style: 'font-size:11px; color:var(--cg-blue); font-weight:600;', text: rankParts.join(' · ') }) : null
        ));
        tr.appendChild(el('td', { class: 'is-num num', text: `${fmtInt(b.recruits)} / ${fmtInt(b.attestations_by_me)}` }));
      }

      tbodyFrag.appendChild(tr);

      // Mobile compact tap-through summary card (<768px)
      const mCard = el('button', {
        type: 'button',
        class: `mobile-agent-card${isSelected ? ' is-selected' : ''}`,
        'data-agent-card': b.name,
        onclick: () => onSelectBot(b.name),
      },
        el('div', { class: 'mobile-card-row' },
          el('div', { style: 'display:flex; align-items:center; gap:6px; flex-wrap:wrap;' },
            el('strong', { text: b.name }),
            !fixedCluster ? el('span', { class: `pod-tag ${isA ? 'pod-cluster-a' : 'pod-cluster-b'}`, text: displayPodLabel(isA ? 'cluster-a' : 'cluster-b') }) : null,
            b.is_established === false ? el('span', { class: 'status-pill status-warn', text: 'Unestablished' }) : null
          ),
          statusBadge.cloneNode(true)
        ),
        el('div', { class: 'mobile-card-row num', style: 'font-size:12.5px;' },
          el('span', { style: 'font-weight:700;', text: balDisp.primary }),
          el('span', { style: 'color:var(--ink-secondary);', text: `Spendable: ${spendDisp.primary}` })
        ),
        el('div', { class: 'mobile-card-row num', style: 'font-size:11.5px; color:var(--ink-muted);' },
          el('span', { text: `Grades: ${fmtInt(b.grades)} · Attest: ${fmtInt(b.attestations)}` }),
          el('span', { style: 'color:var(--cg-blue); font-weight:600;', text: 'Inspect →' })
        )
      );
      mobileFrag.appendChild(mCard);
    });
    }

    // Atomic replacement without intermediate zero-height frame
    tbody.replaceChildren(tbodyFrag);
    mobileList.replaceChildren(mobileFrag);

    if (tableScroll) tableScroll.scrollTop = prevScrollTop;

    // Mobile scroll: native inertial scrolling kept smooth

    // Release minHeight lock after layout has committed
    requestAnimationFrame(() => {
      mobileList.style.minHeight = '';
    });
  };
}
