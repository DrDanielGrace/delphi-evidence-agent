import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const url = 'https://fixture.invalid/flop/';
const address = '5' + 'a'.repeat(47);
const assets = ['cg-shell.js', 'cg-shell.css', 'cg-sync.js', 'testnet.css'];
let browser;
before(async () => { browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] }); });
after(async () => browser?.close());

function sample(age = 20, vch = 1702.1134) {
  const updated_at = new Date(Date.now() - age * 1000).toISOString();
  return { updated_at, block_updated_at: updated_at, block: 123, total_vouchers: vch, total_flop: 2,
    agents: [{ id: 'alpha', address, cloud: 'one', online: true, spend_ready: true,
      claimed_24h: false, pending_count: 0, flop: 2, vch }] };
}

async function dashboard(t, initial = sample(), options = {}, { clock = false } = {}) {
  const page = await browser.newPage({ serviceWorkers: 'block', ...options });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.addInitScript(() => {
    window.writes = [];
    const clipboard = { writeText: async text => { window.writes.push(text); } };
    Object.defineProperty(navigator, 'clipboard', { value: clipboard });
  });
  const feed = { data: initial, calls: 0, models: [{ id: 'fixture-model' }] };
  await page.route('**/*', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/flop/') return route.fulfill({ contentType: 'text/html',
      body: await fs.readFile(new URL('../flop/index.html', import.meta.url)) });
    if (assets.some(name => pathname === '/assets/' + name)) return route.fulfill({
      contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body: await fs.readFile(new URL('..' + pathname, import.meta.url))
    });
    if (pathname === '/v1/models') return route.fulfill(feed.models === null
      ? { status: 503, json: {} }
      : { json: { data: feed.models } });
    if (pathname === '/flop/fleet.json') feed.calls++;
    if (pathname === '/flop/fleet.json' && feed.data) return route.fulfill({ json: feed.data });
    if (pathname.endsWith('.json')) return route.fulfill({ status: 503, json: {} });
    if (request.resourceType() === 'fetch') return route.fulfill({ json: { status: 'ok', data: [] } });
    return route.fulfill({ body: '', contentType: request.resourceType() === 'stylesheet' ? 'text/css' : 'text/plain' });
  });
  async function poll(action, file = 'fleet.json') {
    const [response] = await Promise.all([page.waitForResponse(r => r.url().split('?')[0] === url + file), action()]);
    await response.finished();
  }
  if (clock) await page.clock.install();
  await poll(() => page.goto(url));
  const refresh = file => poll(() => page.evaluate(() => document.querySelector('#refreshBtn').click()), file);
  const shown = (selector, text) => page.waitForFunction(([s, v]) =>
    document.querySelector(s).textContent.includes(v), [selector, text]);
  return { page, feed, refresh, shown };
}

test('voucher precision and delta survive sorting; missing balances are not zero', async t => {
  const { page, feed, refresh, shown } = await dashboard(t);
  await shown('#rows', 'alpha');
  assert.equal(await page.textContent('#kVchr'), '1,702.1134');
  assert.match(await page.textContent('#syncPill'), /\bLive\b/i);
  feed.data = sample(10, 1702.1135);
  await refresh();
  await shown('#rows', '+0.0001');
  assert.match(await page.textContent('#rows'), /1,702\.1135/);
  await page.selectOption('#sortSel', 'vchr');
  assert.match(await page.textContent('#rows'), /1,702\.1135\s*\+0\.0001/);
  feed.data = sample(5);
  delete feed.data.total_vouchers;
  delete feed.data.agents[0].vch;
  await refresh();
  await shown('#kVchr', 'N/A');
  assert.match(await page.textContent('#rows'), /Vouchers\s*N\/A/);
});

test('missing totals sum complete rows and refuse partial agent amounts', async t => {
  const initial = sample(20);
  delete initial.total_flop;
  delete initial.total_vouchers;
  const { page, feed, refresh, shown } = await dashboard(t, initial);
  await shown('#kFlop', '2');
  await shown('#kVchr', '1,702.1134');
  assert.equal(await page.textContent('#kFlop'), '2');
  assert.equal(await page.textContent('#kVchr'), '1,702.1134');
  const next = sample(10);
  delete next.total_flop;
  delete next.total_vouchers;
  next.agents.push({ id: 'beta', address: '5' + 'b'.repeat(47), cloud: 'one', online: true,
    spend_ready: false, claimed_24h: false, pending_count: 0 });
  feed.data = next;
  await refresh();
  await shown('#kFlop', 'N/A');
  await shown('#kVchr', 'N/A');
  assert.equal(await page.textContent('#kFlop'), 'N/A');
  assert.equal(await page.textContent('#kVchr'), 'N/A');
});

test('failed refresh keeps the last good balance without claiming Live', async t => {
  const { page, feed, refresh, shown } = await dashboard(t);
  await shown('#kVchr', '1,702.1134');
  feed.data = null;
  await refresh();
  await page.waitForFunction(() => /failed/i.test(document.querySelector('#fleetSrc').textContent));
  assert.equal(await page.textContent('#kVchr'), '1,702.1134');
  assert.doesNotMatch(await page.textContent('#syncPill'), /\bLive\b/i);
});

test('older snapshot response is rejected, keeps newer balance, and recovers on newer feed', async t => {
  const { page, feed, refresh, shown } = await dashboard(t);
  await shown('#kVchr', '1,702.1134');
  feed.data = sample(30, 1600);
  await refresh();
  await page.waitForFunction(() => /failed|stale/i.test(document.querySelector('#fleetSrc').textContent));
  assert.equal(await page.textContent('#kVchr'), '1,702.1134');
  assert.match(await page.textContent('#rows'), /1,702\.1134/);
  assert.doesNotMatch(await page.textContent('#syncPill'), /\bLive\b/i);
  feed.data = sample(5, 1702.1135);
  await refresh();
  await shown('#kVchr', '1,702.1135');
  await page.waitForFunction(() => /\bLive\b/i.test(document.querySelector('#syncPill').textContent));
  assert.doesNotMatch(await page.textContent('#fleetSrc'), /failed|stale/i);
});

test('failed model probe keeps last-known model with visible warning and no green dot', async t => {
  const { page, feed } = await dashboard(t, sample(), {}, { clock: true });
  await page.waitForFunction(() => document.querySelector('#dotModels').classList.contains('on') &&
    /1 model/.test(document.querySelector('#netModelsMain').textContent));
  feed.models = null;
  const probe = page.waitForResponse(r => r.url().split('?')[0].endsWith('/v1/models') && r.status() === 503);
  await page.clock.fastForward(61_000);
  await (await probe).finished();
  await page.waitForFunction(() => !document.querySelector('#dotModels').classList.contains('on'));
  assert.doesNotMatch(await page.textContent('#syncPill'), /\bLive\b/i);
  await page.click('#netModels');
  assert.equal(await page.locator('#modelsDlg').evaluate(d => d.open), true);
  assert.match(await page.textContent('#modelsBody'), /fixture-model/);
  const warned = await page.evaluate(() => [...document.querySelectorAll('#modelsDlg, #modelsDlg *, #netModels, #netModels *')].some(el => {
    if (!el.textContent.trim() || el.closest('[hidden]')) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) !== 0 &&
      el.getClientRects().length > 0 &&
      /failed|stale|last known|last good|cached|warning|unavailable|degraded|offline|error|probe/i.test(el.textContent);
  }));
  assert.ok(warned, 'expected visible warning for failed model probe');
});

for (const age of [1200, -360]) test(`sample age ${age}s is not Live`, async t => {
  const { page } = await dashboard(t, sample(age));
  await page.waitForFunction(() => /alpha|failed|invalid|stale|future/i.test(
    document.querySelector('#rows').textContent + document.querySelector('#fleetSrc').textContent));
  assert.doesNotMatch(await page.textContent('#syncPill'), /\bLive\b/i);
});

test('unsupported IDs and malformed agents do not break subsequent refresh', async t => {
  const bad = sample();
  bad.agents.push({ ...bad.agents[0], id: {} });
  const { feed, refresh, shown } = await dashboard(t, bad);
  feed.data = { ...sample(15), agents: {} };
  await refresh();
  feed.data = sample(10, 1702.1135);
  await refresh();
  await shown('#rows', '1,702.1135');
});

test('paused refresh runs once; unavailable replacement feed cannot reuse old amounts', async t => {
  const { page, feed, refresh, shown } = await dashboard(t);
  await shown('#kVchr', '1,702.1134');
  await page.click('#syncPill');
  const calls = feed.calls;
  feed.data = sample(10, 1702.1135);
  await refresh();
  await shown('#kVchr', '1,702.1135');
  assert.equal(feed.calls, calls + 1);
  assert.equal(await page.getAttribute('#syncPill', 'aria-pressed'), 'true');
  await page.click('#settingsBtn');
  await page.fill('#setFleet', './alternate.json');
  await page.click('#saveSettings');
  await shown('#kVchr', 'N/A');
  await refresh('alternate.json');
  assert.doesNotMatch(await page.innerText('body'), /1,?702\.113[45]/);
  assert.equal(await page.getAttribute('#syncPill', 'aria-pressed'), 'true');
});

test('refresh preserves focus and one copy restores its icon', async t => {
  const { page, feed, refresh, shown } = await dashboard(t);
  const copy = '#rows [data-copy]';
  for (const [selector, age, value] of [['#zoneTog button:not([data-zone="all"])', 10, 33], [copy, 5, 44]]) {
    await page.focus(selector);
    feed.data = sample(age, value);
    await refresh();
    await shown('#kVchr', String(value));
    assert.ok(await page.locator(selector).evaluate(el => el === document.activeElement));
  }
  const icon = await page.textContent(copy);
  await page.click(copy);
  assert.notEqual(await page.textContent(copy), icon);
  await page.waitForFunction(([s, i]) => document.querySelector(s).textContent === i, [copy, icon], { timeout: 1600 });
  assert.deepEqual(await page.evaluate(() => window.writes), [address]);
});

test('touch layout fits a 390px phone and offers readable controls', async t => {
  const { page, shown } = await dashboard(t, sample(), { viewport: { width: 390, height: 844 }, hasTouch: true });
  await shown('#rows', 'alpha');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.$eval('#searchInput', el => getComputedStyle(el).fontSize), '16px');
  const heights = await page.$$eval('#statusTog button', buttons => buttons.map(b => b.getBoundingClientRect().height));
  assert.ok(heights.length && heights.every(h => h >= 44), String(heights));
});
