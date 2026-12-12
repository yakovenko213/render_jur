const { chromium } = require('@playwright/test');
const { installStubs } = require('./support');
(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await ctx.newPage(); page.setDefaultTimeout(5000);
  await installStubs(page);
  await page.goto('http://127.0.0.1:4173/admin', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.AdminSections && AdminSections.current()); await page.waitForTimeout(600);
  for (const n of ['payments', 'costs', 'qanalytics', 'telegram', 'chats', 'settings']) {
    await page.evaluate(n => AdminSections.show(n), n); await page.waitForTimeout(400);
    const r = await page.evaluate(() => { const W = window.innerWidth; const bad = [...document.querySelectorAll('main#content *')].filter(e => { if (e.closest('[hidden]')) return false; const b = e.getBoundingClientRect(); return b.width > 0 && b.right > W + 1 && !e.closest('.stats-table-wrap') }).slice(0, 4).map(e => e.tagName + '#' + e.id + '.' + String(e.className).slice(0, 40) + ' r=' + Math.round(e.getBoundingClientRect().right)); return { sw: document.documentElement.scrollWidth, bad } });
    console.log(n, JSON.stringify(r));
  }
  await browser.close();
})();
