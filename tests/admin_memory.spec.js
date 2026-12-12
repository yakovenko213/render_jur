// UI-тести довгої пам'яті в адмінці: налаштування, вкладка «Пам'ять» у «Чатах», рядок «Пам'ять» у витратах.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { installStubs } = require('./support');
const SHOTS = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const open = async (page, url = '/admin') => {
  page.__logs = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) page.__logs.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => page.__logs.push('pageerror: ' + e.message));
  await installStubs(page);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.AdminSections && AdminSections.current());
  await page.waitForTimeout(500);
};
const go = async (page, name) => { await page.click(`.side-nav [data-target="${name}"]`); await page.waitForTimeout(450); };
const calls = (page, name) => page.evaluate(n => window.__calls.filter(c => c.name === n), name);

test('налаштування: поля пам\'яті завантажуються й зберігаються', async ({ page }) => {
  await open(page); await go(page, 'settings');
  await page.waitForFunction(() => document.querySelector('#memory-enabled').value === 'true');
  expect(await page.inputValue('#memory-model')).toBe('openai/gpt-4.1-nano');
  expect(await page.inputValue('#memory-max-chars')).toBe('1800');
  expect(await page.inputValue('#memory-retention')).toBe('200');
  await page.selectOption('#memory-enabled', 'false');
  await page.fill('#memory-max-chars', '1500'); await page.fill('#memory-retention', '365');
  await page.selectOption('#ai-provider', 'openrouter'); await page.fill('#openrouter-key', 'sk-or-test');
  await page.click('#save-key'); await page.waitForTimeout(400);
  const saved = (await calls(page, 'saveTelegramAiSettings')).pop().payload;
  expect(saved).toMatchObject({ memoryEnabled: false, memoryModel: 'openai/gpt-4.1-nano', maxMemoryChars: 1500, memoryRetentionDays: 365 });
  await page.screenshot({ path: path.join(SHOTS, 'memory-settings.png') });
  expect(page.__logs).toEqual([]);
});

test('чати: вкладка «Пам\'ять» (лише читання), безпечний рендер, очищення', async ({ page }) => {
  await open(page); await go(page, 'chats');
  await page.click('.cx-item'); await page.waitForSelector('.cx-line');
  expect(await page.locator('#cx-side').isHidden()).toBe(true);
  expect(await (await calls(page, 'getClientMemory')).length).toBe(0); // у списках і при відкритті чату пам'ять не вантажиться
  await page.click('#cx-memory-btn');
  await page.waitForSelector('.cx-mem-case');
  expect((await calls(page, 'getClientMemory')).pop().payload.telegramId).toBe('1');
  const text = await page.innerText('#cx-side-body');
  for (const t of ['Клієнт має трудовий спір', 'Звільнення <b>x</b>', 'Трудове право', 'відкрита', 'Звільнили 5 травня', 'ст. 117 КЗпП', 'Позов до суду', 'Наказ — про звільнення', 'Чи була компенсація?', 'бот', 'клієнт']) expect(text, t).toContain(t);
  // користувацький HTML лишається текстом: жодних img/b у панелі, без виконання
  expect(await page.evaluate(() => document.querySelectorAll('#cx-side-body img, #cx-side-body b').length)).toBe(0);
  expect(await page.evaluate(() => !!window.__xss)).toBe(false);
  expect(await page.locator('#cx-side input, #cx-side textarea').count()).toBe(0); // лише читання
  await page.screenshot({ path: path.join(SHOTS, 'memory-chat-panel.png') });
  // очищення з підтвердженням
  page.once('dialog', d => d.dismiss());
  await page.click('#cx-memory-clear'); await page.waitForTimeout(200);
  expect((await calls(page, 'clearClientMemory')).length).toBe(0);
  page.once('dialog', d => d.accept());
  await page.click('#cx-memory-clear'); await page.waitForTimeout(400);
  const clr = await calls(page, 'clearClientMemory'); expect(clr.length).toBe(1); expect(clr[0].payload.telegramId).toBe('1');
  expect(await page.innerText('#cx-side-body')).toContain('порожня');
  expect(await page.locator('#cx-memory-clear').isHidden()).toBe(true);
  // закриття панелі й перемикання чату ховають пам'ять
  await page.click('#cx-side-close'); expect(await page.locator('#cx-side').isHidden()).toBe(true);
  await page.click('#cx-memory-btn'); await page.waitForSelector('#cx-side-body');
  await page.evaluate(() => document.querySelectorAll('.cx-item')[1].click()); await page.waitForTimeout(500);
  expect(await page.locator('#cx-side').isHidden()).toBe(true);
  expect(page.__logs).toEqual([]);
});

test('чати: вимкнена пам\'ять і порожній стан', async ({ page }) => {
  await open(page); await go(page, 'chats');
  await page.evaluate(() => { window.__memoryStub = { enabled: false, exists: false }; });
  await page.click('.cx-item'); await page.waitForSelector('.cx-line'); await page.click('#cx-memory-btn');
  await page.waitForFunction(() => /порожня/.test(document.querySelector('#cx-side-body').innerText));
  expect(await page.innerText('#cx-side-body')).toContain('вимкнена в «Налаштуваннях ШІ»');
});

test('витрати: окремий рядок «Пам\'ять» за призначенням', async ({ page }) => {
  await open(page); await go(page, 'costs');
  await page.waitForSelector('#costs-purpose-body tr');
  const rows = await page.$$eval('#costs-purpose-body tr', trs => trs.map(tr => [...tr.children].map(td => td.textContent)));
  const mem = rows.find(r => /Пам'ять/.test(r[0]));
  expect(mem[1]).toBe('4'); expect(mem[2]).toMatch(/0,05\s?₴/); expect(mem[3]).toMatch(/0,01\s?₴/);
  expect(rows.some(r => /Відповіді юриста/.test(r[0]))).toBe(true);
  await page.click('#costs-cur-usd'); await page.waitForTimeout(300);
  const mem2 = (await page.$$eval('#costs-purpose-body tr', trs => trs.map(tr => [...tr.children].map(td => td.textContent)))).find(r => /Пам'ять/.test(r[0]));
  expect(mem2[2]).toContain('$0.0012');
  await page.screenshot({ path: path.join(SHOTS, 'memory-costs.png') });
  expect(page.__logs).toEqual([]);
});

test('мобільний 360 px: панель пам\'яті не ламає макет', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } }); const page = await ctx.newPage();
  await open(page);
  await page.click('#menu-toggle'); await page.waitForTimeout(260); await page.click('.side-nav [data-target="chats"]'); await page.waitForTimeout(450);
  await page.click('.cx-item'); await page.waitForSelector('.cx-line'); await page.click('#cx-memory-btn'); await page.waitForSelector('.cx-mem-case');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(await page.evaluate(() => { const b = document.getElementById('cx-side').getBoundingClientRect(); return b.left >= -1 && b.right <= window.innerWidth + 1 })).toBe(true);
  await page.screenshot({ path: path.join(SHOTS, 'memory-mobile.png') });
  await ctx.close();
});
