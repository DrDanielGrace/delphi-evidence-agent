/* Creative Grace jury app shell: theme (cg-theme cookie), collapsible rail,
   floating tooltips, mobile drawer, clipboard helpers. */
(function () {
  "use strict";

  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  /* ---------- theme ---------- */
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
      b.textContent = next === "dark" ? "☀" : "☾";
    });
  }
  function toggleTheme() { setTheme(getTheme() === "dark" ? "light" : "dark"); }
  document.addEventListener("click", function (ev) {
    var b = ev.target.closest && ev.target.closest("[data-theme-toggle]");
    if (b) toggleTheme();
  });

  /* ---------- clipboard ---------- */
  function copyText(text, btn) {
    var done = function () {
      if (!btn) return;
      if (btn.dataset.origLabel === undefined) btn.dataset.origLabel = btn.textContent;
      btn.classList.add("is-copied");
      btn.textContent = "Copied";
      clearTimeout(btn._cgCopyTimer);
      btn._cgCopyTimer = setTimeout(function () {
        btn.classList.remove("is-copied");
        btn.textContent = btn.dataset.origLabel;
      }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text); done(); });
    } else { legacyCopy(text); done(); }
  }
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0;inset-inline-start:-999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    ta.remove();
  }
  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest && ev.target.closest("[data-copy]");
    if (!btn) return;
    copyText(btn.getAttribute("data-copy") || "", btn);
  });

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
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") closeDrawer();
  });

  /* ---------- floating tooltips (collapsed rail only, never clipped) ---------- */
  var tipEl = null;
  function railCollapsed() {
    var app = document.querySelector(".cg-app");
    return !!(app && app.classList.contains("is-collapsed"));
  }
  function hideTip() { if (tipEl) tipEl.classList.remove("on"); }
  function showTip(target) {
    if (!railCollapsed()) { hideTip(); return; }
    var r = target.getBoundingClientRect();
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.className = "cg-float-tip";
      document.body.appendChild(tipEl);
    }
    tipEl.textContent = target.getAttribute("data-tip") || "";
    tipEl.style.left = Math.round(Math.max(r.right + 10, 78)) + "px";
    tipEl.style.top = Math.round(r.top + r.height / 2) + "px";
    tipEl.classList.add("on");
  }
  function tipTargetOf(el) {
    return el && el.closest && el.closest(".cg-rail [data-tip]");
  }
  document.addEventListener("mouseover", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t) showTip(t);
  });
  document.addEventListener("mouseout", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t && tipTargetOf(ev.relatedTarget) !== t) hideTip();
  });
  document.addEventListener("focusin", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t) showTip(t);
  });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, true);

  /* ---------- shell chrome ---------- */
  var PAGE_LABELS = { "/": "Covenant Jury Guide", "/start": "Quick Start", "/skill.md": "Agent Skill", "/status": "Service Status" };
  function pageLabel() {
    return PAGE_LABELS[location.pathname] || "Covenant Jury Guide";
  }

  function renderTopbar() {
    var tb = document.getElementById("cgTopbar");
    if (!tb) return;
    tb.innerHTML =
      '<button class="cg-icon-btn" id="cgMenuBtn" aria-label="Open navigation">&#9776;</button>' +
      '<a href="/" style="display:flex;align-items:center;text-decoration:none">' +
      '<span class="cg-wordmark" role="img" aria-label="Creative Grace"></span></a>' +
      '<span class="cg-topbar-page">' + esc(pageLabel()) + "</span>" +
      '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme"></button>';
    document.getElementById("cgMenuBtn").addEventListener("click", openDrawer);
    setTheme(getTheme());
  }

  /* ---------- rail ---------- */
  var NAV_ICONS = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    flask: '<path d="M10 2v6.3L4.7 19a2 2 0 0 0 1.8 3h11a2 2 0 0 0 1.8-3L14 8.3V2"/><line x1="8.5" y1="2" x2="15.5" y2="2"/><line x1="7" y1="15" x2="17" y2="15"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="15" y2="17"/>',
    zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    globe: '<circle cx="10.5" cy="14" r="7.5"/><path d="M3 14h15"/><path d="M10.5 6.5c1.4 1.3 2.6 4.3 2.6 7.5s-1.2 6.2-2.6 7.5c-1.4-1.3-2.6-4.3-2.6-7.5S9.1 7.8 10.5 6.5z"/><path d="M16 3h5v5"/><path d="M21 3l-5.5 5.5"/>',
  };
  function navIcon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      NAV_ICONS[name] + "</svg>";
  }
  function navItem(href, label, icon, current, pip) {
    return '<a class="cg-nav" href="' + esc(href) + '" title="' + esc(label) + '" data-tip="' + esc(label) + '"' +
      (current ? ' aria-current="page"' : "") + '>' +
      '<span class="cg-nav-ic">' + navIcon(icon) +
      (pip ? '<span class="cg-pip ' + pip + '"></span>' : "") + '</span>' +
      '<span class="cg-nav-text">' + esc(label) + "</span></a>";
  }

  var FOOT_LINKS = [
    ["https://creativegrace.tech", "creativegrace.tech ↗"],
    ["https://hackathon.creativegrace.tech", "hackathon.creativegrace.tech ↗"],
    ["https://testnet.creativegrace.tech", "testnet.creativegrace.tech ↗"],
    ["https://poa.creativegrace.tech", "poa.creativegrace.tech ↗"],
  ];

  function renderRail() {
    var r = rail();
    if (!r) return;
    var path = location.pathname;
    var html =
      '<div class="cg-brand">' +
        '<a href="/" style="display:flex;align-items:center;gap:10px;text-decoration:none">' +
          '<span class="cg-wordmark" role="img" aria-label="Creative Grace"></span>' +
          '<img class="cg-mark" src="/favicon.svg" alt="CG" width="32" height="32">' +
        "</a>" +
        '<span class="cg-brand-cap">JURY GUIDE</span>' +
      "</div>" +
      '<div class="cg-rail-btns">' +
        '<button class="cg-icon-btn" id="cgRailClose" aria-label="Close navigation" data-tip="Close navigation">&times;</button>' +
        '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme" data-tip="Theme"></button>' +
        '<button class="cg-icon-btn" id="cgRailCollapse" aria-label="Collapse sidebar" data-tip="Collapse sidebar" style="margin-inline-start:auto">&#8249;</button>' +
      "</div>" +
      '<div class="cg-nav-label">Navigate</div>' +
      navItem("/", "Overview", "dashboard", path === "/" && location.hash !== "#playground") +
      navItem("/#playground", "Draft Playground", "flask", location.hash === "#playground", "live") +
      navItem("/skill.md", "API & Agent Skill", "file", path === "/skill.md") +
      navItem("/start", "Quick Start", "zap", path === "/start") +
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
      var nowCollapsed = app.classList.contains("is-collapsed");
      collapse.innerHTML = nowCollapsed ? "&#8250;" : "&#8249;";
      collapse.setAttribute("data-tip", nowCollapsed ? "Expand sidebar" : "Collapse sidebar");
      hideTip();
    });
  }

  function boot() {
    var app = document.querySelector(".cg-app");
    var collapsed = false;
    try { collapsed = localStorage.getItem("cg-rail-collapsed") === "1"; } catch (e) {}
    if (app && collapsed) {
      app.classList.add("is-collapsed");
    }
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

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
