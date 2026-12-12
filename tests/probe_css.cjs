const { chromium } = require('@playwright/test');
const { installStubs } = require('./support');
(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await installStubs(page);
  await page.goto(process.env.URL || 'http://127.0.0.1:4173/admin');
  await page.waitForSelector('.nav-item');
  const rows = await page.evaluate(() => {
    const out = [];
    const walk = (rules, media) => { for (const r of rules) {
      if (r.cssRules && r.media) walk(r.cssRules, (media ? media + ' & ' : '') + r.media.mediaText);
      else if (r.selectorText && r.style && r.style.display && /(\.telegram|\.payments|\.settings|\.costs|\.chatsx|\.dashboard|\.archive\b|\.composer|\.generation|\.statistics|-mode|\[hidden\]|\.hidden)/.test(r.selectorText) && !/\.(archive|dashboard|cx|costs|settings)-[a-z]/.test(r.selectorText.split(',')[0])) out.push((media ? '[' + media + '] ' : '') + r.selectorText.slice(0, 150) + ' => display:' + r.style.display + (r.style.getPropertyPriority('display') ? ' !important' : ''));
    } };
    for (const s of document.styleSheets) { try { walk(s.cssRules, '') } catch {} }
    return out;
  });
  rows.forEach(r => console.log(r));
  await browser.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
