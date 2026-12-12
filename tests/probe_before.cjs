// Діагностика ДО змін: матриця «з розділу A у розділ B → які розділи видимі». Запуск: URL=http://127.0.0.1:4173/admin node tests/probe_before.cjs (потрібен tests/serve.js)
const { chromium } = require('@playwright/test');
const { installStubs } = require('./support');
const URL = process.env.URL || 'http://127.0.0.1:4173/admin';
(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(8000);
  const msgs = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) msgs.push(m.type() + ': ' + m.text().slice(0, 200)); });
  page.on('pageerror', e => msgs.push('pageerror: ' + e.message.slice(0, 200)));
  await installStubs(page);
  await page.goto(URL);
  await page.waitForSelector('.nav-item');
  await page.waitForTimeout(800);
  const SECTIONS = await page.evaluate(() => [...document.querySelectorAll('section[id]')].map(s => s.id).filter(id => id !== 'auth-screen'));
  const NAV = await page.evaluate(() => [...document.querySelectorAll('.nav-item')].map(a => a.getAttribute('href').slice(1)));
  console.log('NAV', NAV.join(','), '| SECTIONS', SECTIONS.join(','));
  const visible = () => page.evaluate(ids => ids.filter(id => { const e = document.getElementById(id); if (!e) return false; const cs = getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden' && e.offsetHeight > 0 }), SECTIONS);
  console.log('INITIAL visible:', JSON.stringify(await visible()));
  const bad = [];
  for (const a of NAV) for (const b of NAV) {
    if (a === b) continue;
    await page.click(`.nav-item[href="#${a}"]`); await page.waitForTimeout(120);
    await page.click(`.nav-item[href="#${b}"]`); await page.waitForTimeout(200);
    const v = await visible();
    const extra = v.filter(x => x !== b);
    if (extra.length || !v.includes(b)) bad.push(`${a} -> ${b}: видимі ${JSON.stringify(v)}`);
  }
  console.log('TRANSITIONS WITH PROBLEMS:', bad.length, 'of', NAV.length * (NAV.length - 1));
  bad.forEach(x => console.log('  ' + x));
  console.log('CONSOLE:', msgs.length); msgs.slice(0, 15).forEach(x => console.log('  ' + x));
  await browser.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
