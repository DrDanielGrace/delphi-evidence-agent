// Offline tests for the PUBLIC dashboard (testnet-web/flop/index.html) — the
// ACTUAL functions are extracted verbatim from the shipped HTML and executed
// in node/vm with stub data. No browser, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync(new URL("../flop/index.html", import.meta.url), "utf8");

function extractFn(src, name) {
    const marker = `function ${name}(`;
    const start = src.indexOf(marker);
    if (start < 0) throw new Error(`function ${name} not found in page source`);
    const braceStart = src.indexOf("{", start);
    let depth = 0, i = braceStart;
    for (; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") { depth--; if (depth === 0) break; }
    }
    return src.slice(start, i + 1);
}

function extractVar(src, decl) {
    const start = src.indexOf(decl);
    if (start < 0) throw new Error(`var ${decl} not found`);
    const end = src.indexOf(";", start);
    return src.slice(start, end + 1);
}

function buildCtx() {
    // element stub absorbing the alert writes — textContent/hidden observable
    const alertEl = { textContent: "", hidden: true };
    const ctx = {
        alertEl,
        document: {},
        console,
        Date,
        Number,
        isFinite,
    };
    vm.createContext(ctx);
    const pieces = [
        extractVar(html, "var FLEET_STALE_MS"),
        extractVar(html, "var state"),
        // $ returns the observable alert element for #fleetAlert, null otherwise
        "var $ = function (s) { return s === '#fleetAlert' ? alertEl : null; };",
        extractVar(html, "var zoneFilter"),
        "var zoneOf = () => \"Zone A\";",
        extractFn(html, "agents_"),
        extractFn(html, "isFleetFresh"),
        extractFn(html, "isReady"),
        extractFn(html, "statusOf"),
        extractFn(html, "renderAlert"),
        extractFn(html, "filtered"),
    ];
    vm.runInContext(pieces.join("\n"), ctx);
    return ctx;
}

function agent(overrides = {}) {
    return {
        id: "bot1", online: true, spend_ready: true, pending_count: 0,
        deferred_count: 0, reader_degraded: false, recovery_waiting: false,
        credit_watch_since: null, last_credit_at: null, address: "5abc", flop: 1, vch: 0,
        ...overrides,
    };
}

function freshFleet(agents) {
    return { updated_at: new Date().toISOString(), agents };
}

const opts = {};

test("fixture: fresh with reader outage + waiting + no credit >1h shows all three counts", opts, () => {
    const ctx = buildCtx();
    const nowSec = Date.now() / 1000;
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([
        agent({ id: "b1", reader_degraded: true }),
        agent({ id: "b2", recovery_waiting: true }),
        agent({ id: "b3", credit_watch_since: nowSec - 3700 }),
    ]))}`, ctx);
    vm.runInContext("renderAlert()", ctx);
    const txt = ctx.alertEl.textContent;
    assert.equal(ctx.alertEl.hidden, false);
    assert.ok(txt.includes("1 online wallet with history unavailable"), txt);
    assert.ok(txt.includes("1 wallet with a missed or deferred recovery opportunity"), txt);
    assert.ok(txt.includes("1 wallet with 1h+ of continuous fresh measurements and no voucher credits"), txt);
});

test("fixture: fresh deferred+ready — veto lifted, status is not hidden", opts, () => {
    const ctx = buildCtx();
    const a = agent({ pending_count: 2, deferred_count: 2, reader_degraded: false, spend_ready: true });
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([a]))}`, ctx);
    assert.equal(vm.runInContext("isReady(state.fleet.agents[0])", ctx), true,
        "fully-deferred + backend-ready + clean reader must lift the pending veto");
    assert.equal(vm.runInContext("statusOf(state.fleet.agents[0])", ctx), "Spend-Ready \u00b7 2 deferred");
    assert.equal(vm.runInContext('stFilter = "ready"; filtered().length', ctx), 1,
        "the ready filter must match on isReady, not the composite display string");
});

test("fixture: deferred but NOT backend ready stays not-ready", opts, () => {
    const ctx = buildCtx();
    const a = agent({ pending_count: 1, deferred_count: 1, spend_ready: false });
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([a]))}`, ctx);
    assert.equal(vm.runInContext("isReady(state.fleet.agents[0])", ctx), false);
});

test("fixture: mixed pending shows counts without hiding status", opts, () => {
    const ctx = buildCtx();
    const a = agent({ pending_count: 3, deferred_count: 1, spend_ready: false });
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([a]))}`, ctx);
    const st = vm.runInContext("statusOf(state.fleet.agents[0])", ctx);
    assert.ok(st.startsWith("Pending (3"), st);
    assert.ok(st.includes("1 deferred"), st);
    assert.equal(vm.runInContext("isReady(state.fleet.agents[0])", ctx), false);
});

test("fixture: fully deferred status reads Deferred", opts, () => {
    const ctx = buildCtx();
    const a = agent({ pending_count: 2, deferred_count: 2, spend_ready: false });
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([a]))}`, ctx);
    assert.equal(vm.runInContext("statusOf(state.fleet.agents[0])", ctx), "Deferred (2)");
});

test("fixture: reader degraded keeps veto even with full deferral", opts, () => {
    const ctx = buildCtx();
    const a = agent({ pending_count: 1, deferred_count: 1, reader_degraded: true });
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([a]))}`, ctx);
    assert.equal(vm.runInContext("isReady(state.fleet.agents[0])", ctx), false);
});

test("fixture: stale feed — no alarms from cached data and nothing ready", opts, () => {
    const ctx = buildCtx();
    const nowSec = Date.now() / 1000;
    const stale = { updated_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        agents: [agent({ reader_degraded: true, recovery_waiting: true, credit_watch_since: nowSec - 7200 })] };
    vm.runInContext(`state.fleet = ${JSON.stringify(stale)}`, ctx);
    vm.runInContext("renderAlert()", ctx);
    assert.equal(ctx.alertEl.hidden, true, "alert must suppress on stale data");
    assert.equal(ctx.alertEl.textContent, "");
    assert.equal(vm.runInContext("isReady(state.fleet.agents[0])", ctx), false);
    assert.equal(vm.runInContext("statusOf(state.fleet.agents[0])", ctx), "Stale");
});

test("fixture: healthy fleet — alert hidden", opts, () => {
    const ctx = buildCtx();
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([agent()]))}`, ctx);
    vm.runInContext("renderAlert()", ctx);
    assert.equal(ctx.alertEl.hidden, true);
});

test("future credit-watch clock never counts as outage", opts, () => {
    const ctx = buildCtx();
    const future = Date.now() / 1000 + 5000;
    vm.runInContext(`state.fleet = ${JSON.stringify(freshFleet([agent({ credit_watch_since: future })]))}`, ctx);
    vm.runInContext("renderAlert()", ctx);
    assert.equal(ctx.alertEl.hidden, true, "corrupt future clock must not alarm");
});
