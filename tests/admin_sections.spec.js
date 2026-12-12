// Автотест перемикання розділів admin.html (Playwright + Edge). Без реального Firebase: SDK, Chart.js і мережа підмінені в tests/support.js.
// Запуск:  cd tests && npm install && npx playwright test        (сервер піднімається автоматично з serve.js)
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { installStubs } = require('./support');
const { validate } = require('./html_check');

const SHOTS = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
const NAMES = ['payments', 'costs', 'qanalytics', 'telegram', 'chats', 'settings'];

const open = async (page, url = '/admin', opts) => {
  page.__logs = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) page.__logs.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => page.__logs.push('pageerror: ' + e.message));
  await installStubs(page, opts);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.side-nav [data-target]');
  await page.waitForFunction(() => window.AdminSections && AdminSections.current());
  await page.waitForTimeout(500);
};
// Computed style, а не клас: які розділи реально відображаються.
const visibleSections = page => page.evaluate(() => [...document.querySelectorAll('main#content > section[data-section]')]
  .filter(s => getComputedStyle(s).display !== 'none' && s.offsetHeight > 0).map(s => s.dataset.section));
const click = async (page, name, mobile) => {
  if (mobile) { await page.click('#menu-toggle'); await page.waitForTimeout(260); }
  await page.click(`.side-nav [data-target="${name}"]`);
};

test('a) після завантаження видимий рівно один розділ, решта display:none', async ({ page }) => {
  await open(page);
  expect(await visibleSections(page)).toEqual(['payments']);
  const hidden = await page.evaluate(() => [...document.querySelectorAll('main#content > section[data-section]')].filter(s => s.dataset.section !== 'payments').map(s => getComputedStyle(s).display));
  expect(hidden.length).toBeGreaterThanOrEqual(10);
  expect(hidden.every(d => d === 'none')).toBe(true);
  expect(await page.evaluate(() => document.querySelectorAll('main#content > section[data-section]:not([hidden])').length)).toBe(1);
});

test('b) кожен пункт меню: видимий лише його розділ, aria-current, без чужого вмісту', async ({ page }) => {
  await open(page);
  for (const n of NAMES) {
    await click(page, n);
    await page.waitForTimeout(250);
    expect(await visibleSections(page), n).toEqual([n]);
    expect(await page.locator('.side-nav [aria-current="page"]').count()).toBe(1);
    expect(await page.getAttribute(`.side-nav [data-target="${n}"]`, 'aria-current')).toBe('page');
    // у видимому розділі немає елементів інших розділів
    expect(await page.evaluate(n => { const s = document.querySelector(`[data-section="${n}"]`); return [...document.querySelectorAll('main#content > section[data-section]')].filter(o => o !== s && (s.contains(o))).length }, n)).toBe(0);
    // фокус на заголовку розділу
    expect(await page.evaluate(() => document.activeElement && document.activeElement.tagName)).toBe('H1');
    expect(await page.evaluate(n => document.querySelector(`[data-section="${n}"]`).contains(document.activeElement), n)).toBe(true);
    await page.screenshot({ path: path.join(SHOTS, `section-${n}.png`) });
  }
});

test('c) швидкі послідовні кліки по всіх пунктах 3 рази поспіль', async ({ page }) => {
  await open(page);
  for (let round = 0; round < 3; round++) {
    for (const n of [...NAMES, ...NAMES.slice().reverse()]) {
      await page.click(`.side-nav [data-target="${n}"]`, { delay: 0 }); // без очікування між кліками
      const v = await visibleSections(page);
      expect(v.length, `${n}: ${v}`).toBe(1);
    }
  }
  await page.waitForTimeout(600);
  const last = NAMES[0];
  expect(await visibleSections(page)).toEqual([last]);
  // A -> B -> A у кожній парі, включно з аналітикою
  for (const a of NAMES) for (const b of NAMES) { if (a === b) continue; await page.click(`.side-nav [data-target="${a}"]`); await page.click(`.side-nav [data-target="${b}"]`); expect(await visibleSections(page), `${a}->${b}`).toEqual([b]); }
});

test('d) hash: відкриття з #name, невідомий hash, кнопка «Назад»', async ({ page }) => {
  await open(page, '/admin#costs');
  expect(await visibleSections(page)).toEqual(['costs']);
  const p2 = await page.context().newPage();
  await open(p2, '/admin#qanalytics');
  expect(await visibleSections(p2)).toEqual(['qanalytics']);
  const p3 = await page.context().newPage();
  await open(p3, '/admin#no-such-section');
  expect(await visibleSections(p3)).toEqual(['payments']);
  expect(await p3.evaluate(() => location.hash)).toBe('#payments');
  // Назад / Вперед
  await click(page, 'telegram'); await click(page, 'chats'); await click(page, 'settings');
  expect(await page.evaluate(() => location.hash)).toBe('#settings');
  await page.goBack(); await page.waitForTimeout(200);
  expect(await visibleSections(page)).toEqual(['chats']);
  await page.goBack(); await page.waitForTimeout(200);
  expect(await visibleSections(page)).toEqual(['telegram']);
  await page.goForward(); await page.waitForTimeout(200);
  expect(await visibleSections(page)).toEqual(['chats']);
  // невідомий hash у поточній сторінці
  await page.evaluate(() => { location.hash = '#bogus'; }); await page.waitForTimeout(200);
  expect(await visibleSections(page)).toEqual(['payments']);
});

test('e) перезавантаження повертає останній розділ', async ({ page }) => {
  await open(page);
  await click(page, 'telegram'); await page.waitForTimeout(200);
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.AdminSections && AdminSections.current());
  expect(await visibleSections(page)).toEqual(['telegram']);
  // без hash — з sessionStorage
  await page.goto('/admin', { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.AdminSections && AdminSections.current());
  expect(await visibleSections(page)).toEqual(['telegram']);
  expect(await page.evaluate(() => sessionStorage.getItem('admin.section'))).toBe('telegram');
});

test('f) немає помилок і попереджень у консолі', async ({ page }) => {
  await open(page);
  for (const n of NAMES) { await click(page, n); await page.waitForTimeout(350); }
  await page.waitForTimeout(500);
  // Після вилучення favicon-404 і з заглушками мережі нових повідомлень не очікується; відомі: відсутні (реальний Firebase/авторизація підмінені).
  expect(page.__logs).toEqual([]);
});

test('g) немає дублікатів id; баланс тегів валідний; розділи — прямі нащадки #content', async ({ page }) => {
  const errs = await validate(path.join(__dirname, '..', 'admin.html'));
  expect(errs).toEqual([]);
  await open(page);
  const dups = await page.evaluate(() => { const seen = {}; document.querySelectorAll('[id]').forEach(e => { seen[e.id] = (seen[e.id] || 0) + 1 }); return Object.entries(seen).filter(([, n]) => n > 1).map(([k]) => k) });
  expect(dups).toEqual([]);
  const structure = await page.evaluate(() => ({
    direct: [...document.querySelectorAll('main#content > section[data-section]')].map(s => s.dataset.section),
    all: document.querySelectorAll('[data-section]').length,
    nested: [...document.querySelectorAll('[data-section]')].filter(s => s.parentElement.id !== 'content').length
  }));
  expect(structure.nested).toBe(0);
  expect(structure.direct.length).toBe(structure.all);
  expect(structure.direct).toEqual(expect.arrayContaining(NAMES.concat(['dashboard', 'creation', 'generation', 'statistics', 'archive'])));
});

test('h) графіки Chart.js відображаються після перемикання', async ({ page }) => {
  await open(page);
  await click(page, 'costs');
  await page.waitForFunction(() => window.Chart && Chart.getChart(document.querySelector('#costs-chart')));
  await click(page, 'qanalytics');
  await page.waitForFunction(() => window.Chart && Object.keys(Chart.instances).length >= 2, null, { timeout: 8000 });
  await page.waitForTimeout(600);
  const dims = async () => page.evaluate(() => Object.values(Chart.instances).filter(c => c.canvas.offsetParent !== null).map(c => ({ id: c.canvas.id, w: Math.round(c.canvas.getBoundingClientRect().width), h: Math.round(c.canvas.getBoundingClientRect().height) })));
  const d1 = await dims(); expect(d1.length).toBeGreaterThan(0);
  for (const d of d1) { expect(d.w, d.id).toBeGreaterThan(100); expect(d.h, d.id).toBeGreaterThan(60); }
  // виходимо й повертаємось: полотна не порожні й не зсунуті
  await click(page, 'settings'); await click(page, 'costs'); await page.waitForTimeout(500);
  const d2 = await dims(); expect(d2.some(d => d.id === 'costs-chart' && d.w > 100 && d.h > 60)).toBe(true);
  await click(page, 'qanalytics'); await page.waitForTimeout(600);
  const d3 = await dims(); expect(d3.length).toBeGreaterThan(0); d3.forEach(d => { expect(d.w).toBeGreaterThan(100); });
  const painted = await page.evaluate(() => { const c = document.querySelector('#costs-chart'); return !!Chart.getChart(c) });
  expect(painted).toBe(true);
});

test('i) опитування прихованих розділів не працюють', async ({ page }) => {
  await open(page);
  await click(page, 'chats'); await page.waitForTimeout(500);
  await page.evaluate(() => document.querySelector('.cx-item')?.click());
  await page.waitForTimeout(500);
  const active = await page.evaluate(() => [...window.__timers.values()].filter(t => t.ms === 5000 || t.ms === 15000).length);
  expect(active).toBeGreaterThan(0); // поки розділ видимий, опитування заплановане
  await click(page, 'settings');
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => [...window.__timers.values()].filter(t => t.ms === 5000 || t.ms === 15000).length)).toBe(0);
  const before = await page.evaluate(() => window.__calls.filter(c => ['listChats', 'getChatMessages'].includes(c.name)).length);
  await page.waitForTimeout(16500); // довше за інтервал списку (15 с)
  const after = await page.evaluate(() => window.__calls.filter(c => ['listChats', 'getChatMessages'].includes(c.name)).length);
  expect(after).toBe(before);
  // повернення відновлює
  await click(page, 'chats'); await page.waitForTimeout(400);
  expect(await page.evaluate(() => [...window.__timers.values()].filter(t => t.ms === 5000 || t.ms === 15000).length)).toBeGreaterThan(0);
});

test('j) ширина 360 px: меню та перемикання працюють', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await ctx.newPage();
  await open(page);
  expect(await page.locator('#menu-toggle').isVisible()).toBe(true);
  for (const n of NAMES) {
    await click(page, n, true);
    await page.waitForTimeout(350);
    expect(await visibleSections(page), n).toEqual([n]);
    expect(await page.evaluate(() => !document.getElementById('sidebar').classList.contains('open'))).toBe(true); // меню закривається
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({ path: path.join(SHOTS, `mobile-${n}.png`) });
  }
  expect(page.__logs).toEqual([]);
  await ctx.close();
});

test('k) регресія: Аналітика питань → будь-який інший розділ закривається', async ({ page }) => {
  await open(page);
  await click(page, 'qanalytics'); await page.waitForTimeout(700);
  for (const n of NAMES.filter(x => x !== 'qanalytics')) {
    await click(page, n); await page.waitForTimeout(250);
    expect(await visibleSections(page), n).toEqual([n]);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-section="qanalytics"]')).display)).toBe('none');
    await click(page, 'qanalytics'); await page.waitForTimeout(250);
  }
});
