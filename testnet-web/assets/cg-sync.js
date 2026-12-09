/* CGSync: VPS-safe static-feed auto-sync poller.
   If-None-Match / If-Modified-Since conditional GETs, visibility pause,
   exponential backoff, clickable Live/Pause pill. */
window.CGSync = (function () {
  "use strict";

  function relAge(ts) {
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 5) return "just now";
    if (s < 60) return s + "s ago";
    var m = Math.round(s / 60);
    if (m < 60) return m + "m ago";
    var h = Math.round(m / 60);
    return h + "h ago";
  }

  function createPoller(opts) {
    opts = opts || {};
    var urls = opts.urls || {};
    var single = typeof urls === "string";
    var intervalMs = opts.intervalMs || 30000;
    var pillEl = opts.pillEl || document.getElementById("syncPill");
    var labelEl = opts.labelEl || null;
    var onData = opts.onData || function () {};
    var onError = opts.onError || function () {};

    var cond = {}; /* url -> { etag, lastModified } */
    var data = {}; /* key/url -> last JSON */
    var timer = null;
    var tickTimer = null;
    var fails = 0;
    var manualPaused = false;
    var lastSync = 0;
    var nextDue = 0;
    var inFlight = false;

    function currentInterval() {
      if (fails === 0) return intervalMs;
      var ms = intervalMs * Math.pow(2, Math.min(fails, 3));
      return Math.min(ms, 300000);
    }

    function setPill(state, text) {
      if (!pillEl) return;
      pillEl.classList.remove("is-live", "is-paused", "is-degraded");
      pillEl.classList.add(state);
      pillEl.setAttribute("aria-pressed", state === "is-paused" ? "true" : "false");
      var lbl = labelEl || pillEl;
      lbl.textContent = text;
    }

    function renderPill() {
      if (manualPaused) {
        setPill("is-paused", "Paused · click to resume");
        return;
      }
      if (fails > 0) {
        var left = Math.max(0, Math.ceil((nextDue - Date.now()) / 1000));
        setPill("is-degraded", "Degraded · retry in " + left + "s");
        return;
      }
      if (lastSync) {
        setPill("is-live", "Live · synced " + relAge(lastSync));
      } else {
        setPill("is-live", "Live · syncing…");
      }
    }

    function schedule(ms) {
      clearTimeout(timer);
      nextDue = Date.now() + ms;
      timer = setTimeout(poll, ms);
    }

    function fetchOne(url, key) {
      var c = cond[url] || {};
      var headers = {};
      if (c.etag) headers["If-None-Match"] = c.etag;
      if (c.lastModified) headers["If-Modified-Since"] = c.lastModified;
      return fetch(url, { cache: "no-cache", headers: headers }).then(function (res) {
        if (res.status === 304) {
          return { key: key, data: data[key], fresh: true };
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        cond[url] = { etag: res.headers.get("ETag"), lastModified: res.headers.get("Last-Modified") };
        return res.json().then(function (j) {
          data[key] = j;
          return { key: key, data: j, fresh: false };
        });
      });
    }

    function poll() {
      if (inFlight) return Promise.resolve();
      if (manualPaused || document.visibilityState === "hidden") {
        schedule(intervalMs);
        return Promise.resolve();
      }
      inFlight = true;
      var pairs = single ? [["data", urls]] : Object.keys(urls).map(function (k) { return [k, urls[k]]; });
      return Promise.all(pairs.map(function (p) { return fetchOne(p[1], p[0]); }))
        .then(function (results) {
          fails = 0;
          lastSync = Date.now();
          results.forEach(function (r) { onData(r.key, r.data, r.fresh); });
          renderPill();
          schedule(intervalMs);
        })
        .catch(function (err) {
          fails++;
          onError(err);
          renderPill();
          schedule(currentInterval());
        })
        .finally(function () { inFlight = false; });
    }

    function refreshNow() {
      clearTimeout(timer);
      return poll();
    }
    function pause() {
      manualPaused = true;
      renderPill();
    }
    function resume() {
      manualPaused = false;
      refreshNow();
    }
    function isPaused() { return manualPaused; }
    function setIntervalMs(ms) {
      intervalMs = Math.max(2000, ms | 0);
      if (!manualPaused) schedule(currentInterval());
    }

    if (pillEl) {
      pillEl.classList.add("cg-pill-sync");
      pillEl.setAttribute("role", "button");
      pillEl.setAttribute("tabindex", "0");
      pillEl.setAttribute("aria-pressed", "false");
      pillEl.addEventListener("click", function () {
        if (manualPaused) resume(); else pause();
      });
      pillEl.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pillEl.click(); }
      });
    }

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && !manualPaused && Date.now() >= nextDue - 250) {
        refreshNow();
      }
    });

    tickTimer = setInterval(renderPill, 1000);
    renderPill();
    schedule(0);

    return { refreshNow: refreshNow, pause: pause, resume: resume, isPaused: isPaused, setIntervalMs: setIntervalMs, relAge: relAge };
  }

  return { createPoller: createPoller, relAge: relAge };
})();
