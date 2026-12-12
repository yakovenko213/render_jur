const { chromium } = require('@playwright/test');
const { installStubs } = require('./support');
(async () => {
  const browser = await chromium.launch({ channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(5000);
  const msgs = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) msgs.push(m.type() + ': ' + m.text().slice(0, 250)); });
  page.on('pageerror', e => msgs.push('pageerror: ' + e.message.slice(0, 250)));
  await installStubs(page);
  await page.goto('http://127.0.0.1:4173/admin', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.side-nav .nav-item', { timeout: 8000 });
  await page.waitForTimeout(1000);
  const vis = () => page.evaluate(() => [...document.querySelectorAll('main > section')].filter(s => getComputedStyle(s).display !== 'none').map(s => s.id));
  console.log('initial', JSON.stringify(await vis()), await page.evaluate(() => location.hash));
  const names = await page.evaluate(() => AdminSections.names());
  const bad = [];
  for (const a of names) for (const b of names) {
    if (a === b) continue;
    await page.evaluate(n => AdminSections.show(n), a);
    await page.evaluate(n => document.querySelector(`.side-nav [data-target="${n}"]`).click(), b);
    await page.waitForTimeout(60);
    const v = await vis();
    if (v.length !== 1 || v[0] !== 'sec-' + b) bad.push(`${a}->${b}: ${JSON.stringify(v)}`);
  }
  console.log('names', names.join(','), 'bad', bad.length); bad.slice(0, 10).forEach(x => console.log(' ', x));
  console.log('console', msgs.length); msgs.slice(0, 10).forEach(x => console.log(' ', x));
  await browser.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
