// UI-тест розділу «Чати»: admin.html з мок-бекендом, headless Edge через CDP (Node 24: глобальний WebSocket).
const fs = require('fs'), cp = require('child_process'), path = require('path'), os = require('os');
const TMP = path.join(os.tmpdir(), 'kilo');
const html = fs.readFileSync('D:/render-jur/admin.html', 'utf8');
const mStart = html.indexOf('<script type="module">'), mEnd = html.indexOf('</script>', mStart) + 9;
const mock = fs.readFileSync(path.join(__dirname, 'ui_mock.js'), 'utf8');
fs.writeFileSync(path.join(TMP, 'ui_test.html'), html.slice(0, mStart) + '<script>' + mock + '</script>' + html.slice(mEnd));

const PORT = 9333;
const edge = cp.spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(TMP, 'edge-profile')}`, '--no-first-run', '--disable-gpu', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, id = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('JS: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
const logs = [];
let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => { if (cond) { passed++; console.log('PASS ', name); } else { failed++; console.log('FAIL ', name, extra); } };
const waitFor = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(expr).catch(() => false)) return true; await sleep(100); } return false; };

(async () => {
  let targets;
  for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.length) break; } catch { } await sleep(200); }
  const page = targets.find(t => t.type === 'page');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  ws.addEventListener('message', m => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); } else if (d.method === 'Runtime.exceptionThrown') logs.push('EXC ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text) + ' @' + d.params.exceptionDetails.url + ':' + d.params.exceptionDetails.lineNumber + ':' + d.params.exceptionDetails.columnNumber); else if (d.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(d.params.type) && process.env.VERBOSE) console.log('console.' + d.params.type, d.params.args.map(a => a.value || a.description).join(' ').slice(0, 300)); });
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: 'file:///' + path.join(TMP, 'ui_test.html').replace(/\\/g, '/') });
  await waitFor('document.readyState==="complete"&&!!window.__mock');
  await sleep(800);

  // --- відкриття розділу ---
  await ev(`document.querySelector('.nav-item[href="#chats"]').click()`);
  ok('розділ «Чати» відкривається (nav + видимість)', await waitFor(`document.querySelector('#chats').classList.contains('visible')&&document.querySelectorAll('.cx-item').length>0`) && await ev(`document.querySelector('main').classList.contains('chats-mode')`));
  ok('інші розділи сховані', await ev(`getComputedStyle(document.querySelector('#payments')).display==='none'`));
  ok('список відсортований, 3 чати, бейдж непрочитаних, «Оператор», «заблокував бота»', await ev(`(()=>{const it=[...document.querySelectorAll('.cx-item')];return it.length===3&&it[0].querySelector('.cx-badge')?.textContent==='3'&&/Оператор/.test(it[1].textContent)&&/заблокував бота/.test(it[2].textContent)&&it[0].textContent.includes('@u1')})()`));
  ok('аватар з ініціалами', await ev(`document.querySelector('.cx-item .cx-avatar').textContent==='ІТ'`));

  // --- відкриття чату з розмаїттям повідомлень ---
  await ev(`document.querySelector('.cx-item[data-id="1"]').click()`);
  ok('чат відкрито, шапка: ім\'я, @username, телефон, залишок', await waitFor(`document.querySelectorAll('.cx-line').length>0`) && await ev(`(()=>{const n=document.querySelector('#cx-h-name').textContent,s=document.querySelector('#cx-h-sub').textContent,b=document.querySelector('#cx-h-balance').textContent;return n==='Іван Тест'&&s.includes('@u1')&&s.includes('+380501112233')&&/Залишок: 3 запитання/.test(b)})()`));
  ok('unread обнулено у списку', await ev(`!document.querySelector('.cx-item[data-id="1"] .cx-badge')`));
  ok('прокручено до кінця', await ev(`(()=>{const b=document.querySelector('#cx-msgs');return b.scrollHeight-b.scrollTop-b.clientHeight<5})()`));
  if (process.env.SHOT) { const shot = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(TMP, 'chats_desktop.png'), Buffer.from(shot.data, 'base64')); }
  ok('g) XSS: <img onerror>/<script> показано текстом, жодного небезпечного елемента', await ev(`(()=>{const m=[...document.querySelectorAll('.cx-line.in .cx-text')].find(e=>e.textContent.includes('onerror'));return !!m&&!m.querySelector('img,script')&&!window.__xss&&m.textContent.includes('<script>alert(2)</script>')})()`));
  ok('Telegram-HTML ШІ: <b>, посилання https клікабельне, javascript: без href, &lt;script&gt; як текст', await ev(`(()=>{const t=[...document.querySelectorAll('.cx-bubble.s-ai .cx-text')][0];const a=[...t.querySelectorAll('a')];return !!t.querySelector('b')&&a.length===2&&a[0].href==='https://zakon.rada.gov.ua/x'&&a[0].rel.includes('noopener')&&!a[1].hasAttribute('href')&&t.textContent.includes('<script>')&&!t.querySelector('script')})()`));
  ok('звичайний текст: URL клікабельний', await ev(`!![...document.querySelectorAll('.cx-line.in .cx-text a')].find(a=>a.href==='https://example.com/p?q=1')`));
  ok('підписи: ШІ / Бот / Адмін: email', await ev(`(()=>{const w=[...document.querySelectorAll('.cx-who')].map(e=>e.textContent);return w.includes('ШІ')&&w.includes('Бот')&&w.includes('Адмін: admin@cab-jurista.local')})()`));
  ok('кольори бульбашок різні (ШІ / Бот / Адмін)', await ev(`(()=>{const c=s=>getComputedStyle(document.querySelector('.cx-bubble.'+s)).backgroundColor;return new Set([c('s-ai'),c('s-bot_system'),c('s-admin')]).size===3})()`));
  ok('користувач зліва, бот/адмін справа', await ev(`document.querySelector('.cx-line.in .cx-bubble').getBoundingClientRect().left<document.querySelector('.cx-line.out .cx-bubble').getBoundingClientRect().left&&document.querySelector('.cx-line.out .cx-bubble').getBoundingClientRect().right>document.querySelector('#cx-msgs').getBoundingClientRect().right-60`));
  ok('інлайн-кнопки як неактивні мітки + клавіатура', await ev(`(()=>{const b=[...document.querySelectorAll('.cx-btn')].map(e=>e.textContent);return b.includes('✅ Прийняти умови')&&b.includes('📱 Поділитися телефоном')&&document.querySelector('.cx-btn').tagName==='SPAN'})()`));
  ok('картка контакту, подія по центру, «Натиснуто»', await ev(`!!document.querySelector('.cx-card')&&document.querySelector('.cx-card').textContent.includes('+380501112233')&&!!document.querySelector('.cx-event')&&/Оплата отримана/.test(document.querySelector('.cx-event').textContent)&&!![...document.querySelectorAll('.cx-press')].find(e=>e.textContent==='Натиснуто: Прийняти умови')`));
  ok('f) видалено ботом / змінено', await ev(`!!document.querySelector('.cx-bubble.deleted .cx-flag')&&/видалено ботом/.test(document.querySelector('.cx-flag').textContent)&&/змінено/.test(document.querySelector('#cx-msgs').innerText)`));
  ok('розділювачі дат і час у кожному повідомленні', await ev(`document.querySelectorAll('.cx-day').length>=2&&[...document.querySelectorAll('.cx-bubble .cx-meta')].every(m=>/\\d{2}:\\d{2}/.test(m.textContent))`));
  ok('фото клієнта: завантажується через getChatMedia і показується як blob-зображення', await waitFor(`!!document.querySelector('.cx-media[data-mid="ph2"] img')`, 4000) && await ev(`(()=>{const i=document.querySelector('.cx-media[data-mid="ph2"] img');return i.src.startsWith('blob:')&&__calls.filter(c=>c[0]==='getChatMedia'&&c[1].messageId==='ph2'&&c[1].telegramId==='1').length===1`+'})()'));
  ok('фото: завелике → повідомлення, старе без файлу → «недоступне»', await waitFor(`/завелике для перегляду/.test(document.querySelector('#cx-msgs').innerText)`, 4000) && await ev(`/Зображення недоступне/.test(document.querySelector('#cx-msgs').innerText)`));
  await ev(`document.querySelector('.cx-media[data-mid="ph2"] img').click()`);
  ok('клік по фото відкриває перегляд на весь екран; Esc закриває', await ev(`!!document.querySelector('.cx-lightbox img')&&document.querySelector('.cx-lightbox img').src.startsWith('blob:')`) && await ev(`(document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})),!document.querySelector('.cx-lightbox'))`));
  await sleep(6000);
  ok('повторні опитування не завантажують фото вдруге (кеш)', await ev(`__calls.filter(c=>c[0]==='getChatMedia'&&c[1].messageId==='ph2').length===1`));
  ok('фото: мітка + підпис', await ev(`/📷 Фото/.test(document.body.innerText)&&/підпис до фото/.test(document.body.innerText)`));
  // час у Києві: зафіксоване повідомлення 2026-11-20T10:30:00Z → 12:30 (EET)
  ok('час у поясі Київ', await ev(`(()=>{const l=document.querySelector('.cx-line[data-id="tz1"] .cx-meta');return !!l&&l.textContent.includes('12:30')})()`));

  // --- прокрутка вгору підвантажує раніші (чат 3 з 120 повідомленнями) ---
  await ev(`document.querySelector('.cx-item[data-id="3"]').click()`);
  await waitFor(`document.querySelectorAll('#cx-msgs .cx-line').length===50`);
  ok('h) відкрито останні 50', await ev(`document.querySelectorAll('#cx-msgs .cx-line').length===50&&document.querySelector('#cx-msgs .cx-line:last-of-type .cx-text')?.textContent==='msg 119'`));
  await ev(`(()=>{const b=document.querySelector('#cx-msgs');window.__topId=b.querySelector('.cx-line').dataset.id;b.scrollTop=0;b.dispatchEvent(new Event('scroll'))})()`);
  ok('h) прокрутка вгору підвантажила ще 50', await waitFor(`document.querySelectorAll('#cx-msgs .cx-line').length===100`));
  ok('h) позиція прокрутки збережена (видно колишній верхній елемент)', await ev(`(()=>{const b=document.querySelector('#cx-msgs');const el=b.querySelector('[data-id="'+window.__topId+'"]');const r=el.getBoundingClientRect(),br=b.getBoundingClientRect();return r.top>=br.top-5&&r.top<br.top+br.height&&b.scrollTop>0})()`));
  await ev(`(()=>{const b=document.querySelector('#cx-msgs');b.scrollTop=0;b.dispatchEvent(new Event('scroll'))})()`);
  ok('h) останнє підвантаження до 120 без дублів', await waitFor(`document.querySelectorAll('#cx-msgs .cx-line').length===120&&new Set([...document.querySelectorAll('#cx-msgs .cx-line')].map(e=>e.dataset.id)).size===120`));

  // --- опитування ---
  await ev(`document.querySelector('.cx-item[data-id="1"]').click()`);
  await waitFor(`document.querySelectorAll('#cx-msgs .cx-line').length>5`);
  const before = await ev(`document.querySelectorAll('#cx-msgs .cx-line').length`);
  const callsBefore = await ev(`__calls.filter(c=>c[0]==='getChatMessages'&&c[1].since!=null).length`);
  await ev(`__mock.pushIncoming('1','Нове повідомлення з опитування')`);
  ok('b) нове повідомлення з\'являється після опитування (≤5 с)', await waitFor(`document.body.innerText.includes('Нове повідомлення з опитування')`, 7000));
  await sleep(11000);
  const after = await ev(`document.querySelectorAll('#cx-msgs .cx-line').length`);
  ok('h) повторні опитування не дублюють повідомлення', after === before + 1, `before=${before} after=${after}`);
  const sinceCalls = await ev(`__calls.filter(c=>c[0]==='getChatMessages'&&c[1].since!=null).length`);
  ok('опитування відкритого чату ~кожні 5 с (інкрементально, параметр since)', sinceCalls - callsBefore >= 2 && sinceCalls - callsBefore <= 4, `calls=${sinceCalls - callsBefore}`);
  ok('список чатів оновлюється (15 с) і показує нове', await ev(`__calls.filter(c=>c[0]==='listChats').length>=2`));
  // пауза у неактивній вкладці
  await ev(`Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});document.dispatchEvent(new Event('visibilitychange'))`);
  const c0 = await ev(`__calls.length`); await sleep(6500);
  ok('опитування на паузі, коли вкладка неактивна', (await ev(`__calls.length`)) === c0);
  await ev(`Object.defineProperty(document,'visibilityState',{value:'visible',configurable:true});document.dispatchEvent(new Event('visibilitychange'))`);
  ok('опитування відновлюється при поверненні на вкладку', await waitFor(`__calls.length>${c0}`, 3000));

  // --- надсилання ---
  await ev(`(()=>{const i=document.querySelector('#cx-input');i.value='Привіт\\nз кабінету';i.dispatchEvent(new Event('input'))})()`);
  ok('лічильник символів', await ev(`document.querySelector('#cx-counter').textContent==='17 / 4096'`));
  await ev(`document.querySelector('#cx-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true}))`);
  ok('Shift+Enter не надсилає', await ev(`__calls.filter(c=>c[0]==='sendAdminMessage').length===0`));
  await ev(`__mock.sendDelay=600;document.querySelector('#cx-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  ok('статус «надсилається» одразу після Enter', await waitFor(`/надсилається/.test(document.querySelector('#cx-msgs').innerText)`, 1500));
  ok('c) після відповіді: «доставлено», повідомлення в історії з підписом «Адмін», без дубля', await waitFor(`!/надсилається/.test(document.querySelector('#cx-msgs').innerText)&&[...document.querySelectorAll('.cx-bubble.s-admin')].filter(b=>b.textContent.includes('Привіт')).length===1&&/доставлено/.test(document.querySelector('#cx-msgs').innerText)`, 4000));
  ok('поле очищено; запит містить clientMsgId, telegramId, текст', await ev(`document.querySelector('#cx-input').value===''&&(()=>{const c=__calls.filter(x=>x[0]==='sendAdminMessage')[0][1];return c.telegramId==='1'&&c.text==='Привіт\\nз кабінету'&&/^[A-Za-z0-9_-]{8,64}$/.test(c.clientMsgId)})()`));
  ok('підказка про режим оператора з Так/Ні', await ev(`!document.querySelector('#cx-hint').hidden&&/режим оператора/.test(document.querySelector('#cx-hint').textContent)`));
  await ev(`document.querySelector('#cx-hint-yes').click()`);
  ok('e) «Так» перемикає чат у режим «Оператор»', await waitFor(`document.querySelector('#cx-mode button.active').dataset.mode==='operator'&&__calls.some(c=>c[0]==='setChatMode'&&c[1].mode==='operator')`, 3000));
  await ev(`document.querySelector('#cx-mode button[data-mode="ai"]').click()`);
  ok('перемикач режиму «ШІ» працює', await waitFor(`document.querySelector('#cx-mode button.active').dataset.mode==='ai'`, 3000));
  // помилка → повтор
  await ev(`__mock.sendFail={code:'telegram_error',message:'Не вдалося надіслати повідомлення в Telegram.'};(()=>{const i=document.querySelector('#cx-input');i.value='Спроба 2';i.dispatchEvent(new Event('input'));document.querySelector('#cx-compose').requestSubmit()})()`);
  ok('помилка показана в інтерфейсі, повідомлення не вважається доставленим, є «Повторити»', await waitFor(`/помилка/.test(document.querySelector('#cx-msgs').innerText)&&[...document.querySelectorAll('.cx-meta button')].some(b=>b.textContent==='Повторити')`, 3000));
  await ev(`__mock.sendFail=null;[...document.querySelectorAll('.cx-meta button')].find(b=>b.textContent==='Повторити').click()`);
  ok('повтор успішний', await waitFor(`!/помилка/.test(document.querySelector('#cx-msgs').innerText)&&[...document.querySelectorAll('.cx-bubble.s-admin')].some(b=>b.textContent.includes('Спроба 2'))`, 4000));
  // заблокував бота
  await ev(`__mock.sendFail={code:'bot_blocked',message:'Користувач заблокував бота.'};(()=>{const i=document.querySelector('#cx-input');i.value='Ще';i.dispatchEvent(new Event('input'));document.querySelector('#cx-compose').requestSubmit()})()`);
  ok('d) «Користувач заблокував бота»: статус, поле й кнопка заблоковані', await waitFor(`!document.querySelector('#cx-blocked').hidden&&document.querySelector('#cx-input').disabled&&document.querySelector('#cx-send').disabled`, 3000));
  ok('d) заблоковано: без кнопки «Повторити»', await ev(`![...document.querySelectorAll('.cx-meta button')].some(b=>b.textContent==='Повторити')`));
  ok('позначка у списку «заблокував бота»', await ev(`/заблокував бота/.test(document.querySelector('.cx-item[data-id="1"]').textContent)`));

  // --- пошук і фільтри ---
  await ev(`(()=>{const s=document.querySelector('#cx-search');s.value='@u2';s.dispatchEvent(new Event('input'))})()`);
  ok('пошук передається на сервер (debounce)', await waitFor(`__calls.some(c=>c[0]==='listChats'&&c[1].search==='@u2')`, 2000));
  await ev(`(()=>{const s=document.querySelector('#cx-search');s.value='';s.dispatchEvent(new Event('input'))})()`);
  await ev(`document.querySelector('#cx-filters button[data-filter="unread"]').click()`);
  ok('фільтр «Непрочитані»', await waitFor(`__calls.some(c=>c[0]==='listChats'&&c[1].filter==='unread')&&document.querySelector('#cx-filters button.active').dataset.filter==='unread'`, 2000));
  await ev(`document.querySelector('#cx-filters button[data-filter="operator"]').click()`);
  ok('фільтр «Оператор»', await waitFor(`__calls.some(c=>c[0]==='listChats'&&c[1].filter==='operator')`, 2000));

  // --- перехід в інший розділ зупиняє опитування ---
  await ev(`document.querySelector('.nav-item[href="#costs"]').click()`);
  ok('витрати: картка «Аналіз фото» (сума ₴/$, кількість, середня, дельта)', await waitFor(`[...document.querySelectorAll('.cost-card')].some(c=>/Аналіз фото/.test(c.textContent))`, 5000) && await ev(`(()=>{const c=[...document.querySelectorAll('.cost-card')].find(x=>/Аналіз фото/.test(x.textContent));const t=c.textContent;return /0,50\\s?₴/.test(t)&&/\\$0\\.01/.test(t)&&/2 фото/.test(t)&&/↑/.test(t)})()`));
  ok('витрати: таблиця по моделях має колонки фото й витрата на фото', await ev(`(()=>{const h=[...document.querySelectorAll('#costs-models-head th')].map(x=>x.textContent);const r=[...document.querySelectorAll('#costs-models-body tr')].find(x=>x.textContent.includes('gemini'));return h.some(x=>/Фото/.test(x))&&h.some(x=>/Витрата на фото/.test(x))&&!!r&&/0,50\\s?₴/.test(r.textContent)})()`));
  ok('витрати: таблиця по періодах має колонки фото й витрата на фото', await ev(`(()=>{const h=[...document.querySelectorAll('#costs-series-head th')].map(x=>x.textContent);return h.some(x=>/Фото/.test(x))&&h.some(x=>/Витрата на фото/.test(x))})()`));
  await ev(`document.querySelector('#costs-cur-usd').click()`);
  ok('витрати: перемикач $ змінює суму на фото у картці й таблиці', await ev(`(()=>{const c=[...document.querySelectorAll('.cost-card')].find(x=>/Аналіз фото/.test(x.textContent)).textContent;return /\\$0\\.0061/.test(c)&&/\\$0\\.0121/.test(document.querySelector('#costs-models-body').textContent)})()`));
  await ev(`document.querySelector('#costs-cur-uah').click()`);
  await sleep(700);
  const polls1 = await ev(`__calls.filter(c=>c[0]==='getChatMessages'||c[0]==='listChats').length`);
  await sleep(12000);
  ok('після виходу з розділу опитування зупинено, chats-mode знято', (await ev(`__calls.filter(c=>c[0]==='getChatMessages'||c[0]==='listChats').length`)) === polls1 && await ev(`!document.querySelector('main').classList.contains('chats-mode')&&!document.querySelector('#chats').classList.contains('visible')`));

  // --- мобільний вигляд ---
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: true });
  await ev(`document.querySelector('.nav-item[href="#chats"]').click()`);
  await waitFor(`document.querySelectorAll('.cx-item').length>0`);
  ok('мобільний: видно лише список', await ev(`getComputedStyle(document.querySelector('.cx-list')).display!=='none'&&getComputedStyle(document.querySelector('#cx-conv')).display==='none'`));
  await ev(`document.querySelector('.cx-item[data-id="2"]').click()`);
  await sleep(500);
  ok('мобільний: переписка на весь екран, є «Назад»', await ev(`getComputedStyle(document.querySelector('.cx-list')).display==='none'&&getComputedStyle(document.querySelector('#cx-conv')).display!=='none'&&getComputedStyle(document.querySelector('#cx-back')).display!=='none'`));
  ok('мобільний: немає горизонтального переповнення', await ev(`document.documentElement.scrollWidth<=window.innerWidth+1`));
  await ev(`document.querySelector('#cx-back').click()`);
  ok('мобільний: «Назад» повертає список', await ev(`getComputedStyle(document.querySelector('.cx-list')).display!=='none'`));

  ok('немає необроблених винятків JS', logs.length === 0, logs.join(' | ').slice(0, 300));
  console.log(`\n${passed} passed, ${failed} failed`);
  edge.kill(); process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e.message, '\nPAGE ERRORS:', logs.join('\n')); edge.kill(); process.exit(2); });
