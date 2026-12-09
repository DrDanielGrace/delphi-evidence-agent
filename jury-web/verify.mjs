/* Live verification for jury.creativegrace.tech Luxury console. */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = process.env.JURY_BASE || 'https://jury.creativegrace.tech';
const SHOTS = process.env.JURY_SHOTS || '/tmp/cg-jury-live';
mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name + (extra ? ` :: ${extra}` : '')); console.log(`  FAIL  ${name} ${extra}`); }
}

const BANNED_RX = /(contabo|oracle|azure|aws|—|delve|unlock|seamless|cutting-edge|empower|revolutionize|tapestry|next-gen|faucet sniper|voucher spender|\b170\b|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b)/i;

async function collectErrors(page) {
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', (e) => errs.push(String(e)));
  return errs;
}

async function bodyText(page) {
  return page.evaluate(() => document.body.innerText);
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ ignoreHTTPSErrors: true });

/* ---------- viewport x theme sweep on / ---------- */
for (const w of [375, 768, 1440, 1728]) {
  for (const theme of ['dark', 'light']) {
    const page = await ctx.newPage();
    await page.setViewportSize({ width: w, height: 900 });
    const errs = await collectErrors(page);
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.evaluate((th) => {
      try { localStorage.setItem('cg-theme', th); } catch (e) {}
      let c = 'cg-theme=' + th + '; Path=/; Max-Age=31536000; SameSite=Lax';
      if (/creativegrace\.tech$/.test(location.hostname)) c += '; Domain=.creativegrace.tech; Secure';
      document.cookie = c;
    }, theme);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(600);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`[/] ${w}px ${theme}: no console/page errors`, errs.length === 0, errs.join(' | ').slice(0, 300));
    check(`[/] ${w}px ${theme}: no horizontal overflow`, overflow <= 0, `overflow=${overflow}`);
    const themeAttr = await page.evaluate(() => document.documentElement.dataset.theme || '');
    check(`[/] ${w}px ${theme}: theme applied`, String(themeAttr).includes(theme), `got=${themeAttr}`);
    const text = await bodyText(page);
    check(`[/] ${w}px ${theme}: zero banned tokens in DOM`, !BANNED_RX.test(text), (text.match(BANNED_RX) || [''])[0]);
    await page.close();
  }
}

/* ---------- desktop rail + screenshots ---------- */
{
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const errs = await collectErrors(page);
  const setTheme = async (th) => page.evaluate((t) => {
    try { localStorage.setItem('cg-theme', t); } catch (e) {}
    let c = 'cg-theme=' + t + '; Path=/; Max-Age=31536000; SameSite=Lax';
    if (/creativegrace\.tech$/.test(location.hostname)) c += '; Domain=.creativegrace.tech; Secure';
    document.cookie = c;
    document.documentElement.dataset.theme = t;
  }, th);
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await setTheme('dark');
  await page.waitForTimeout(700);

  // topbar hidden on desktop
  const tbDisp = await page.evaluate(() => getComputedStyle(document.getElementById('cgTopbar')).display);
  check('topbar hidden at 1440px', tbDisp === 'none', `display=${tbDisp}`);

  await page.screenshot({ path: `${SHOTS}/overview-1440-dark.png`, fullPage: true });
  check('shot overview-1440-dark', true);

  await setTheme('light');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/overview-1440-light.png`, fullPage: true });
  check('shot overview-1440-light', true);
  await setTheme('dark');
  await page.waitForTimeout(400);

  // collapse rail
  const toggle = page.locator('#cgRailCollapse').first();
  await toggle.click();
  await page.waitForTimeout(450);
  const railW = await page.evaluate(() => document.querySelector('.cg-rail')?.getBoundingClientRect().width || 0);
  check('rail collapses to 72px', Math.abs(railW - 72) < 3, `w=${railW}`);
  const tilesOk = await page.evaluate(() => {
    const links = [...document.querySelectorAll('a.cg-nav')];
    return links.length >= 4 && links.every((a) => {
      const r = a.getBoundingClientRect();
      return Math.abs(r.width - 40) < 4;
    });
  });
  check('collapsed rail 40x40 nav tiles', tilesOk);
  const xScroll = await page.evaluate(() => document.querySelector('.cg-rail')?.scrollWidth - document.querySelector('.cg-rail')?.clientWidth);
  check('collapsed rail no x-scrollbar', !xScroll || xScroll <= 0, `x=${xScroll}`);

  // hover tooltip unclipped
  const navLink = page.locator('a.cg-nav').nth(1);
  await navLink.hover();
  await page.waitForTimeout(350);
  const tipOk = await page.evaluate(() => {
    const tip = document.querySelector('.cg-float-tip.on, .cg-float-tip.visible, .cg-float-tip[style*="opacity"]');
    if (!tip) return false;
    const r = tip.getBoundingClientRect();
    return r.left >= 70 && r.width > 10;
  });
  check('collapsed rail tooltip unclipped', tipOk);
  await page.screenshot({ path: `${SHOTS}/rail-collapsed-1440.png` });
  check('shot rail-collapsed-1440', true);

  // health pill aria-pressed toggle
  const pill = page.locator('#healthPill');
  const pressed0 = await pill.getAttribute('aria-pressed');
  await pill.click();
  await page.waitForTimeout(200);
  const pressed1 = await pill.getAttribute('aria-pressed');
  check('health pill aria-pressed toggles', pressed0 !== pressed1, `${pressed0} -> ${pressed1}`);
  await pill.click();
  await page.waitForTimeout(300);

  check('desktop: no console/page errors so far', errs.length === 0, errs.join(' | ').slice(0, 300));
  await page.close();
}

/* ---------- mobile drawer ---------- */
for (const w of [375, 768]) {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: w, height: 800 });
  const errs = await collectErrors(page);
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.evaluate(() => {
    try { localStorage.setItem('cg-theme', 'dark'); } catch (e) {}
    let c = 'cg-theme=dark; Path=/; Max-Age=31536000; SameSite=Lax';
    if (/creativegrace\.tech$/.test(location.hostname)) c += '; Domain=.creativegrace.tech; Secure';
    document.cookie = c;
    document.documentElement.dataset.theme = 'dark';
  });
  await page.waitForTimeout(500);
  const tbFlex = await page.evaluate(() => {
    const el = document.getElementById('cgTopbar');
    const s = getComputedStyle(el);
    return s.display === 'flex' && el.children.length > 0;
  });
  check(`topbar flex bar visible at ${w}px`, tbFlex);
  const burger = page.locator('#cgMenuBtn').first();
  await burger.click();
  await page.waitForTimeout(400);
  const drawerOpen = await page.evaluate(() => {
    const scrim = document.querySelector('#cgScrim');
    return !!(scrim && scrim.classList.contains('is-open'));
  });
  check(`drawer opens at ${w}px`, drawerOpen);
  const linkCount = await page.evaluate(() => document.querySelectorAll('a.cg-nav').length);
  check(`drawer nav links present (${w}px)`, linkCount >= 4, `links=${linkCount}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const drawerClosed = await page.evaluate(() => {
    const scrim = document.querySelector('#cgScrim');
    return !(scrim && scrim.classList.contains('is-open'));
  });
  check(`drawer closes on Escape (${w}px)`, drawerClosed);
  check(`drawer: no console errors (${w}px)`, errs.length === 0, errs.join(' | ').slice(0, 200));
  if (w === 375) { await page.screenshot({ path: `${SHOTS}/overview-375-dark.png`, fullPage: true }); check('shot overview-375-dark', true); }
  await page.close();
}

/* ---------- E2E playground: passing + flagged ---------- */
{
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1440, height: 1100 });
  const errs = await collectErrors(page);
  await page.goto(BASE + '/#playground', { waitUntil: 'load' });
  await page.waitForTimeout(600);

  // Passing sample
  await page.locator('#chipPass').click();
  await page.waitForTimeout(200);
  const draftVal = await page.locator('#pgDraft').inputValue();
  check('passing sample fills draft', draftVal.length > 50, `len=${draftVal.length}`);
  const byteTxt = await page.locator('#pgBytes').textContent();
  check('byte counter updates', /\/ 4,000 bytes/.test(byteTxt), byteTxt);

  await page.locator('#runBtn').click();
  await page.waitForSelector('#resultPanel:not([hidden])', { timeout: 70000 }).catch(() => null);
  const passPills = await page.evaluate(() => document.querySelectorAll('#stagePills .jr-pill-pass').length);
  check('E2E passing sample: 3 PASS pills', passPills === 3, `got=${passPills}`);
  const rawLen = await page.evaluate(() => (document.getElementById('rawJson')?.textContent || '').length);
  check('E2E passing: raw JSON populated', rawLen > 100, `len=${rawLen}`);
  const keyBanner = await page.evaluate(() => !document.getElementById('keyBanner').hidden);
  check('E2E passing: key banner shown after auto-register', keyBanner);
  await page.screenshot({ path: `${SHOTS}/playground-pass-1440-dark.png`, fullPage: true });
  check('shot playground-pass-1440-dark', true);

  // Flagged sample
  await page.locator('#chipFlag').click();
  await page.waitForTimeout(200);
  await page.locator('#runBtn').click();
  await page.waitForFunction(() => {
    const el = document.getElementById('rawJson');
    return el && /"id"/.test(el.textContent) === false ? false : document.querySelectorAll('#stagePills .jr-pill-flag').length > 0;
  }, { timeout: 70000 }).catch(() => null);
  await page.waitForTimeout(800);
  const flagPills = await page.evaluate(() => document.querySelectorAll('#stagePills .jr-pill-flag').length);
  check('E2E flagged sample: FLAG pills render', flagPills >= 1, `got=${flagPills}`);
  const feedbackTxt = await page.evaluate(() => document.getElementById('stageDetails')?.innerText || '');
  check('E2E flagged: plain-English feedback present', feedbackTxt.length > 30, `len=${feedbackTxt.length}`);
  await page.screenshot({ path: `${SHOTS}/playground-flag-1440-dark.png`, fullPage: true });
  check('shot playground-flag-1440-dark', true);

  // Copy cURL
  const curlBtn = page.locator('#copyCurl');
  await curlBtn.click();
  await page.waitForTimeout(400);
  const curlLabel = await curlBtn.textContent();
  check('Copy cURL -> Copied feedback', /copied/i.test(curlLabel), curlLabel);

  // theme persistence
  await page.evaluate(() => {
    try { localStorage.setItem('cg-theme', 'light'); } catch (e) {}
    let c = 'cg-theme=light; Path=/; Max-Age=31536000; SameSite=Lax';
    if (/creativegrace\.tech$/.test(location.hostname)) c += '; Domain=.creativegrace.tech; Secure';
    document.cookie = c;
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(400);
  const kept = await page.evaluate(() => document.documentElement.dataset.theme);
  check('theme persists across reload', kept === 'light', `got=${kept}`);

  check('E2E: no console/page errors', errs.length === 0, errs.join(' | ').slice(0, 300));
  await page.close();
}

await browser.close();
console.log(`\n===== ${pass} passed, ${fail} failed =====`);
if (failures.length) { console.log('Failures:'); failures.forEach((f) => console.log('  - ' + f)); }
process.exit(fail ? 1 : 0);
