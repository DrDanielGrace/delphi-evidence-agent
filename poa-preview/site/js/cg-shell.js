/* Creative Grace luxury app shell for PoA Fleet Console.
   Renders the collapsible rail synchronously (end-of-body script) so module
   code can bind a[data-route] navigation immediately. */
(function () {
  "use strict";
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  /* ---------- theme (cg-theme cookie + localStorage) ---------- */
  function getTheme() {
    var t = document.documentElement.dataset.theme;
    if (t === "light" || t === "dark") return t;
    try { t = localStorage.getItem("cg-theme"); } catch (e) {}
    if (t === "light" || t === "dark") return t;
    return "dark";
  }
  function setTheme(next) {
    next = next === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("cg-theme", next); } catch (e) {}
    var cookie = "cg-theme=" + next + "; Path=/; Max-Age=31536000; SameSite=Lax";
    if (/creativegrace\.tech$/.test(location.hostname)) cookie += "; Domain=.creativegrace.tech; Secure";
    document.cookie = cookie;
    document.querySelectorAll("[data-theme-toggle]").forEach(function (b) {
      b.setAttribute("aria-label", next === "dark" ? "Switch to light mode" : "Switch to dark mode");
      var s = b.querySelector("span[aria-hidden]"); if (s) s.textContent = next === "dark" ? "☀" : "☾";
      if (!s) b.textContent = next === "dark" ? "☀" : "☾";
    });
  }
  function toggleTheme() { setTheme(getTheme() === "dark" ? "light" : "dark"); }
  document.addEventListener("click", function (ev) {
    var b = ev.target.closest && ev.target.closest("[data-theme-toggle]");
    if (b) toggleTheme();
  });
  window.__cgSetTheme = setTheme;

  /* ---------- drawer ---------- */
  function rail() { return document.querySelector(".cg-rail"); }
  function scrim() { return document.getElementById("cgScrim"); }
  function openDrawer() {
    var r = rail(); if (!r) return;
    r.classList.add("is-open");
    var s = scrim(); if (s) s.classList.add("is-open");
  }
  function closeDrawer() {
    var r = rail(); if (!r) return;
    r.classList.remove("is-open");
    var s = scrim(); if (s) s.classList.remove("is-open");
  }
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") closeDrawer(); });

  /* ---------- floating tooltips (collapsed rail only) ---------- */
  var tipEl = null;
  function railCollapsed() {
    var app = document.querySelector(".cg-app");
    return !!(app && app.classList.contains("is-collapsed"));
  }
  function hideTip() { if (tipEl) tipEl.classList.remove("on"); }
  function showTip(target) {
    if (!railCollapsed()) { hideTip(); return; }
    var r = target.getBoundingClientRect();
    if (!tipEl) { tipEl = document.createElement("div"); tipEl.className = "cg-float-tip"; document.body.appendChild(tipEl); }
    tipEl.textContent = target.getAttribute("data-tip") || "";
    tipEl.style.left = Math.round(Math.max(r.right + 10, 78)) + "px";
    tipEl.style.top = Math.round(r.top + r.height / 2) + "px";
    tipEl.classList.add("on");
  }
  function tipTargetOf(el) { return el && el.closest && el.closest(".cg-rail [data-tip]"); }
  document.addEventListener("mouseover", function (ev) { var t = tipTargetOf(ev.target); if (t) showTip(t); });
  document.addEventListener("mouseout", function (ev) { var t = tipTargetOf(ev.target); if (t && tipTargetOf(ev.relatedTarget) !== t) hideTip(); });
  document.addEventListener("focusin", function (ev) { var t = tipTargetOf(ev.target); if (t) showTip(t); });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, true);

  /* ---------- topbar (mobile) ---------- */
  function renderTopbar() {
    var tb = document.getElementById("cgTopbar");
    if (!tb) return;
    tb.innerHTML =
      '<button class="cg-icon-btn" id="cgMenuBtn" aria-label="Open navigation">&#9776;</button>' +
      '<a href="/" data-route="/" style="display:flex;align-items:center;text-decoration:none">' +
      '<span class="cg-wordmark" role="img" aria-label="Creative Grace"></span></a>' +
      '<span class="cg-topbar-page">PoA Fleet</span>' +
      '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme"></button>';
    document.getElementById("cgMenuBtn").addEventListener("click", openDrawer);
  }

  /* ---------- rail ---------- */
  var NAV_ICONS = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><line x1="6" y1="6.5" x2="6.01" y2="6.5"/><line x1="6" y1="17.5" x2="6.01" y2="17.5"/>',
    box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" y1="22" x2="12" y2="12"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    chart: '<line x1="4" y1="20" x2="20" y2="20"/><line x1="4" y1="20" x2="4" y2="4"/><polyline points="7 15 11 11 14 13 19 7"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    scale: '<path d="M12 3v18"/><path d="M5 6h14"/><path d="M5 6l-2.5 6a3.5 3.5 0 0 0 7 0z"/><path d="M19 6l-2.5 6a3.5 3.5 0 0 0 7 0z"/>',
    gem: '<path d="M6 3h12l4 6-10 12L2 9z"/><path d="M2 9h20"/><path d="M12 21L8 9l4-6 4 6-4 12"/>',
    coin: '<circle cx="12" cy="12" r="9"/><path d="M12 7v10"/><path d="M15.5 9.5c-.8-1-2-1.5-3.5-1.5-2 0-3.5 1-3.5 2.5 0 3.5 7 1.8 7 5.3 0 1.5-1.5 2.7-3.5 2.7-1.5 0-2.7-.6-3.5-1.6"/>',
    globe: '<circle cx="10.5" cy="14" r="7.5"/><path d="M3 14h15"/><path d="M10.5 6.5c1.4 1.3 2.6 4.3 2.6 7.5s-1.2 6.2-2.6 7.5c-1.4-1.3-2.6-4.3-2.6-7.5S9.1 7.8 10.5 6.5z"/><path d="M16 3h5v5"/><path d="M21 3l-5.5 5.5"/>',
  };
  function navIcon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + NAV_ICONS[name] + "</svg>";
  }
  function navItem(route, label, icon, extras) {
    return '<a class="cg-nav" href="' + esc(route) + '" data-route="' + esc(route) + '" title="' + esc(label) + '" data-tip="' + esc(label) + '">' +
      '<span class="cg-nav-ic">' + navIcon(icon) + (extras && extras.pip ? '<span class="cg-pip ' + extras.pip + '"></span>' : "") + '</span>' +
      '<span class="cg-nav-text">' + esc(label) + "</span>" +
      (extras && extras.countId ? '<span class="cg-nav-count num" id="' + extras.countId + '">--</span>' : "") +
      (extras && extras.badgeId ? '<span class="cg-nav-count num" id="' + extras.badgeId + '" hidden>0</span>' : "") +
      "</a>";
  }

  var FOOT_LINKS = [
    ["https://creativegrace.tech", "creativegrace.tech ↗"],
    ["https://hackathon.creativegrace.tech", "hackathon.creativegrace.tech ↗"],
    ["https://testnet.creativegrace.tech", "testnet.creativegrace.tech ↗"],
    ["https://jury.creativegrace.tech", "jury.creativegrace.tech ↗"],
  ];

  function renderRail() {
    var r = rail();
    if (!r) return;
    var html =
      '<div class="cg-brand">' +
        '<a href="/" data-route="/" style="display:flex;align-items:center;gap:10px;text-decoration:none">' +
          '<span class="cg-wordmark" role="img" aria-label="Creative Grace"></span>' +
          '<img class="cg-mark" src="/favicon.svg" alt="CG" width="32" height="32">' +
        "</a>" +
        '<span class="cg-brand-cap">POA FLEET</span>' +
      "</div>" +
      '<div class="cg-rail-btns">' +
        '<button class="cg-icon-btn" id="cgRailClose" aria-label="Close navigation" data-tip="Close navigation">&times;</button>' +
        '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme" data-tip="Theme"></button>' +
        '<button class="cg-icon-btn" id="cgRailCollapse" aria-label="Collapse sidebar" data-tip="Collapse sidebar" style="margin-inline-start:auto">&#8249;</button>' +
      "</div>" +
      '<nav class="cg-rail-nav">' +
      '<div class="cg-nav-label">Operations</div>' +
      navItem("/", "Overview", "dashboard", { pip: "live", badgeId: "nav-badge-alerts" }) +
      navItem("/cluster-a", "Cluster A", "server", { countId: "cnt-cluster-a" }) +
      navItem("/cluster-b", "Cluster B", "box", { countId: "cnt-cluster-b" }) +
      navItem("/cluster-c", "Cluster C", "layers", { countId: "cnt-cluster-c" }) +
      '<div class="cg-nav-label">Intelligence</div>' +
      navItem("/epochs", "Epochs & Forecasts", "chart", null) +
      navItem("/competitors", "Competitors", "users", null) +
      navItem("/jury", "Jury & AI", "scale", null) +
      navItem("/nfts", "NFTs", "gem", { countId: "cnt-nfts" }) +
      navItem("/tokens", "Tokens", "coin", { countId: "cnt-tokens" }) +
      "</nav>" +
      '<div class="cg-rail-foot">' +
      '<div class="cg-nav-label cg-foot-head">Universe</div>' +
      FOOT_LINKS.map(function (l) {
        return '<a class="cg-foot-link" href="' + l[0] + '" target="_blank" rel="noopener">' + esc(l[1]) + "</a>";
      }).join("") +
      FOOT_LINKS.map(function (l) {
        return '<a class="cg-foot-icon cg-icon-btn" href="' + l[0] + '" target="_blank" rel="noopener" title="' + esc(l[1]) + '" data-tip="' + esc(l[1]) + '" aria-label="' + esc(l[1]) + '">' + navIcon("globe") + "</a>";
      }).join("") +
      "</div>";

    r.innerHTML = html;

    var closeBtn = document.getElementById("cgRailClose");
    if (closeBtn) closeBtn.addEventListener("click", closeDrawer);
    var collapse = document.getElementById("cgRailCollapse");
    if (collapse) collapse.addEventListener("click", function () {
      var app = document.querySelector(".cg-app");
      if (!app) return;
      app.classList.toggle("is-collapsed");
      try { localStorage.setItem("cg-rail-collapsed", app.classList.contains("is-collapsed") ? "1" : "0"); } catch (e) {}
      var c = app.classList.contains("is-collapsed");
      collapse.innerHTML = c ? "&#8250;" : "&#8249;";
      collapse.setAttribute("data-tip", c ? "Expand sidebar" : "Collapse sidebar");
      hideTip();
    });
  }

  function boot() {
    var app = document.querySelector(".cg-app");
    var collapsed = false;
    try { collapsed = localStorage.getItem("cg-rail-collapsed") === "1"; } catch (e) {}
    if (app && collapsed) app.classList.add("is-collapsed");
    renderTopbar();
    renderRail();
    if (app && collapsed) {
      var c = document.getElementById("cgRailCollapse");
      if (c) { c.innerHTML = "&#8250;"; c.setAttribute("data-tip", "Expand sidebar"); }
    }
    var s = scrim();
    if (s) s.addEventListener("click", closeDrawer);
    var rl = rail();
    if (rl) rl.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("a.cg-nav")) closeDrawer();
    });
    setTheme(getTheme());
  }

  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", boot);
})();
