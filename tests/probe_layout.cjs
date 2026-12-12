const { chromium } = require('@playwright/test');
const { installStubs } = require('./support');
(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  for (const w of [1400, 360]) {
    const page = await browser.newPage({ viewport: { width: w, height: 900 } });
    page.setDefaultTimeout(8000);
    await installStubs(page);
    await page.goto('http://127.0.0.1:4173/admin');
    await page.waitForSelector('.nav-item'); await page.waitForTimeout(600);
    for (const n of ['payments', 'costs', 'qanalytics', 'telegram', 'chats', 'settings']) {
      if (w < 900) { await page.click('#menu-toggle'); await page.waitForTimeout(300); }
      await page.click(`.nav-item[href="#${n}"]`); await page.waitForTimeout(500);
      const r = await page.evaluate(id => { const e = document.getElementById(id), h = e.querySelector('h1'), cs = getComputedStyle(e), m = document.querySelector('main').getBoundingClientRect(); const b = e.getBoundingClientRect(); return { sec: [Math.round(b.left), Math.round(b.width)], h1Left: Math.round(h.getBoundingClientRect().left), pad: cs.padding, margin: cs.margin, main: [Math.round(m.left), Math.round(m.width)], parent: e.parentElement.tagName, scrollW: document.documentElement.scrollWidth } }, n);
      console.log(w, n, JSON.stringify(r));
    }
    await page.close();
  }
  await browser.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
