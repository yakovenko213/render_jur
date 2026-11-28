const { onRequest, onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const crypto = require('crypto');
const costsCore = require('./costs_core.cjs');
const DATA_ROOT = 'appData/main'; // спільний корінь даних: usage/підписки/бібліотека
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

// Lazy initialization: admin SDK is initialized on first use, not at module load.
// This avoids "User code failed to load" timeouts during `firebase deploy`.
let _db = null;
const getDb = () => {
  if (!_db) {
    if (!admin.apps.some(app => app.name === '[DEFAULT]')) admin.initializeApp();
    _db = admin.firestore();
  }
  return _db;
};

const telegramToken = defineSecret('TELEGRAM_BOT_TOKEN');
const webhookSecret = defineSecret('TELEGRAM_WEBHOOK_SECRET');
const telegramAiPrompt = fs.readFileSync(path.join(__dirname, 'telegram_ai_prompt.txt'), 'utf8').trim();

// --- System prompt loader for OpenRouter (from files) ---
const PROMPTS_DIR = path.join(__dirname, 'prompts');
const LAWYER_PROMPT_PATH = path.join(PROMPTS_DIR, 'lawyer_system_prompt.md');
const PLACEHOLDER_TEXT = '<<<ВСТАВТЕ ІНСТРУКЦІЮ СЮДИ>>>'; // exact placeholder line

let cachedSystem = { system: null, len: 0, sha: null, ok: false, at: 0 };
const sha256 = buf => require('crypto').createHash('sha256').update(buf).digest('hex');
const loadSystemBlock = () => {
  try {
    const sys = fs.existsSync(LAWYER_PROMPT_PATH) ? fs.readFileSync(LAWYER_PROMPT_PATH, 'utf8') : '';
    const len = (String(sys||'').length)||0;
    // Relax the minimal length: достатньо реальної інструкції >= 1500 символів
    const ok = Boolean(sys && !sys.includes(PLACEHOLDER_TEXT) && len >= 1500);
    const sha = sha256(Buffer.from(sys||''));
    cachedSystem = { system: String(sys||'').trim(), len, sha, ok, at: Date.now() };
  } catch (e) {
    console.error('loadSystemBlock failed:', e.message);
    cachedSystem = { system: null, len: 0, sha: null, ok: false, at: Date.now() };
  }
  return cachedSystem;
};
// Preload once on cold start
loadSystemBlock();

// Format assistant text for Telegram HTML, split into 4096-char chunks
const htmlEscape = s => String(s).replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
const toTelegramHtml = text => {
  let t = String(text||'');
  // Convert **bold** to <b>
  t = t.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  // Convert leading # headings to bold line
  t = t.replace(/^\s*#+\s*(.+)$/gm, '<b>$1</b>');
  // Escape remaining HTML specials
  t = t.split(/(<b>|<\/b>)/).map(part=>part==='<b>'||part==='</b>'?part:htmlEscape(part)).join('');
  // Linkify
  t = t.replace(/\bhttps?:\/\/[^\s<]+/g, url => `<a href="${htmlEscape(url)}">${htmlEscape(url)}</a>`);
  return t;
};
const sendTelegramHtml = async (token, chatId, html, trailer='') => {
  const MAX = 4096;
  const parts = String(html).split(/\n\n+/);
  let buf = '';
  const chunks=[];
  for (const p of parts){
    const add = (buf?buf+'\n\n':'')+p;
    if(add.length>MAX){ if(buf) { chunks.push(buf); buf=p; if(buf.length>MAX){ chunks.push(buf.slice(0,MAX)); buf=buf.slice(MAX); } } else { chunks.push(add.slice(0,MAX)); buf=add.slice(MAX); } }
    else buf=add;
  }
  if(buf) chunks.push(buf);
  if(trailer){
    const last = chunks.pop()||'';
    if((last+'\n\n'+trailer).length<=MAX) chunks.push(last+'\n\n'+trailer); else { chunks.push(last); chunks.push(trailer.slice(0,MAX)); }
  }
  for (const chunk of chunks){
    try{
      await telegramApi('sendMessage', token, { chat_id: chatId, text: chunk, parse_mode: 'HTML' });
    }catch(e){
      const msg=String(e?.message||'');
      if(/parse mode|can't parse entities|parse_entities/i.test(msg)){
        // Fallback: plain text without formatting
        const plain = chunk.replace(/<[^>]+>/g,'');
        await telegramApi('sendMessage', token, { chat_id: chatId, text: plain });
      } else { throw e; }
    }
  }
};

// URL verification after model answer
const ALLOWED_DOMAINS = new Set(['zakon.rada.gov.ua','reyestr.court.gov.ua','supreme.court.gov.ua','ccu.gov.ua','kmu.gov.ua','president.gov.ua','court.gov.ua','tax.gov.ua','minjust.gov.ua','mvs.gov.ua','npu.gov.ua','mod.gov.ua','legalaid.gov.ua']);
const normalizeUrl = (u)=>{ try{ const url=new URL(u); url.hash=''; return url.toString(); }catch{return null} };
const extractUrls = text => { const m = text.match(/https?:\/\/[^\s)\]]+/g) || []; return Array.from(new Set(m)); };
// One-time connectivity measurement to key domains (logs status/time)
let connectivityMeasured=false;
const measureConnectivity = async () => {
  if (connectivityMeasured) return; connectivityMeasured=true;
  const samples=[
    'https://zakon.rada.gov.ua/laws/show/322-08',
    'https://reyestr.court.gov.ua/',
    'https://court.gov.ua/'
  ];
  for (const url of samples) {
    const t0=Date.now();
    try{
      const r = await fetch(url,{method:'HEAD',signal:AbortSignal.timeout(3000)}).catch(()=>null) || await fetch(url,{method:'GET',signal:AbortSignal.timeout(3000)}).catch(()=>null);
      console.log(`Link check: ${url} -> ${r?r.status:'timeout'} in ${Date.now()-t0}ms`);
    }catch(e){ console.log(`Link check: ${url} -> error in ${Date.now()-t0}ms: ${e.message}`); }
  }
};

// Verify links: keep citations without HTTP, allowed unknowns, drop 404/410 or disallowed
const verifyLinks = async (urls, citedSet) => {
  await measureConnectivity();
  const targets = urls.slice(0,5).map(normalizeUrl).filter(Boolean);
  const results = { good:new Set(), unknown:new Set(), removed:new Set() };
  const sigTimeout = 3000;
  const domainAllowed = (u)=>{try{const host=new URL(u).hostname.replace(/^www\./,''); return Array.from(ALLOWED_DOMAINS).some(d=>host===d||host.endsWith('.'+d));}catch{return false}};
  for (const u of targets){
    if (citedSet && citedSet.has(u)) { results.good.add(u); continue; }
    if (!domainAllowed(u)) { results.removed.add(u); continue; }
    try{
      let r = await fetch(u,{method:'HEAD',signal:AbortSignal.timeout(sigTimeout)}).catch(()=>null);
      if(!r || (r.status===405||r.status===501)) r = await fetch(u,{method:'GET',signal:AbortSignal.timeout(sigTimeout)}).catch(()=>null);
      if (r && r.ok) { results.good.add(u); continue; }
      const st = r? r.status : 0;
      if (st===404 || st===410) { results.removed.add(u); continue; }
      // 403/429/5xx/timeout — unknown: keep only for allowed domains
      results.unknown.add(u);
    }catch{ results.unknown.add(u); }
  }
  return results;
};
const monobankToken = defineSecret('MONOBANK_TOKEN');
const monobankWebhookUrl = defineSecret('MONOBANK_WEBHOOK_URL');
const monobankRedirectUrl = defineSecret('MONOBANK_REDIRECT_URL');

const telegramApi = (method, token, body) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
}).then(async response => {
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || 'Telegram API error');
  return result;
});

// Оплата пакета запитань через monobank Acquiring API.
const SUBSCRIPTION_AMOUNT = 24900; // 249 грн у копійках
const SUBSCRIPTION_CURRENCY = 980; // UAH за ISO 4217
const SUBSCRIPTION_DESTINATION = 'Оплата пакета запитань: спілкування з юристом';
const INVOICE_REUSE_MS = 24 * 60 * 60 * 1000; // monobank рахунок живе 24 години
const QUESTION_MAX_LENGTH = 1500; // QUESTION_MAX_CHARS: максимальна довжина одного запитання
// ==== Правила доступу: константи в одному місці (єдине джерело істини) ====
const CREDITS_PER_PACKAGE = 10;   // кількість запитань у пакеті (fallback; пріоритет — plans.credits для тарифу 249 грн)
const PACKAGE_VALIDITY_DAYS = 90; // строк дії пакета після оплати, днів (UTC, timestamptz-аналог через Timestamp)
const ANSWER_TARGET_CHARS = 2500; // цільова довжина відповіді
const ANSWER_MAX_OUTPUT_TOKENS = 1400;
const CONTEXT_PAIRS = 3;          // скільки пар «питання-відповідь» історії передаємо ШІ
const TERMS_VERSION = 1;           // версія умов використання
const PACKAGE_PRICE_UAH = 249;    // тариф, для якого читаємо plans.credits
const questionsWord = n => (n % 10 === 1 && n % 100 !== 11) || ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) ? 'запитання' : 'запитань';

// Меню для активного пакета: кнопки як у «Поділитися телефоном» (ReplyKeyboardMarkup)
const ACTIVE_MENU_KEYBOARD = {
  keyboard: [
    [{ text: 'Мій баланс' }],
    [{ text: 'Докупити пакет' }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

// Визначення наступного кроку взаємодії користувача
const resolveNextStep = async (tgId) => {
  const db = getDb();
  const clientSnap = await db.collection('telegramClients').doc(`tg_${tgId}`).get().catch(()=>null);
  const c = clientSnap?.data() || {};
  const termsOk = Boolean(c.termsAcceptedAt) && Number(c.termsAcceptedVersion||0) === TERMS_VERSION && !c.termsDeclinedAt;
  const phoneOk = Boolean(c.phone) && (!c.phoneOwnerTgId || String(c.phoneOwnerTgId) === String(tgId));
  const access = await getAccessState(String(tgId));
  const next = !termsOk ? 'NEED_TERMS' : !phoneOk ? 'NEED_PHONE' : (access.state === 'ACTIVE' ? 'READY' : 'OFFER_PAYMENT');
  return { next, termsOk, phoneOk, access };
};

// Логування рішення в одному місці
const logDecision = (tgId, clientId, info) => {
  try{
    console.log(JSON.stringify({ kind:'decision', tgId:String(tgId), clientId, termsOk:!!info.termsOk, phoneOk:!!info.phoneOk, accessState:info.access?.state||null, creditsLeft:Number(info.access?.creditsLeftTotal||0), nextStep:info.next }));
  }catch{}
};

// Розсилка кроку користувачу
const routeNextStep = async (info, chatId, from) => {
  logDecision(from.id, `tg_${from.id}`, info);
  const token = telegramToken.value().trim();
  if (info.next === 'NEED_TERMS') {
    const text = 'Перед використанням бота прийміть наші Умови використання. Без прийняття умов сервіс недоступний. Оберіть дію нижче: «Прийняти умови» або «Читати».';
    await telegramApi('sendMessage', token, { chat_id: chatId, text, reply_markup: { inline_keyboard: [[ { text:'📖 Читати', url:'https://t.me/cab_jurista_terms' }, { text:'✅ Прийняти умови', callback_data:`terms_accept_tg_${from.id}` }, { text:'❌ Відмовитися', callback_data:`terms_decline_tg_${from.id}` } ]] } });
    return;
  }
  if (info.next === 'NEED_PHONE') {
    const text = 'Щоб ми могли вас ідентифікувати та безпечно обробляти оплати, надішліть номер телефону. Натисніть «Поділитися телефоном» нижче.';
    await telegramApi('sendMessage', token, { chat_id: chatId, text, reply_markup: { keyboard: [[{ text:'📱 Поділитися телефоном', request_contact:true }]], resize_keyboard:true, one_time_keyboard:true } });
    return;
  }
  if (info.next === 'READY') {
    const left = Number(info.access.creditsLeftTotal||0);
    const exp = info.access.expiresAt ? new Intl.DateTimeFormat('uk-UA',{dateStyle:'long', timeZone:'Europe/Kyiv'}).format(new Date(info.access.expiresAt)) : '—';
    const text = `З поверненням! 👋 У вас залишилось ${left} ${questionsWord(left)}, доступ до ${exp}. Напишіть своє питання.`;
    await telegramApi('sendMessage', token, { chat_id: chatId, text, reply_markup: ACTIVE_MENU_KEYBOARD });
    return;
  }
  // OFFER_PAYMENT
  const price = (SUBSCRIPTION_AMOUNT/100).toFixed(0);
  const text = `Щоб поставити запитання юристу, придбайте пакет: ${CREDITS_PER_PACKAGE} ${questionsWord(CREDITS_PER_PACKAGE)} — ${price} грн.`;
  await telegramApi('sendMessage', token, { chat_id: chatId, text, reply_markup: { inline_keyboard: [[ { text:'Докупити пакет', callback_data:`sub_${from.id}` }, { text:'Детальніше про послугу', callback_data:'more_service' } ]] } });
};

const monobankCreateInvoice = async ({ reference }) => {
  const token = monobankToken.value().trim();
  if (!token) throw new Error('MONOBANK_TOKEN не налаштовано');
  const webhookUrl = monobankWebhookUrl.value().trim();
  const redirectUrl = monobankRedirectUrl.value().trim();
  let response, payload;
  try {
    response = await fetch('https://api.monobank.ua/api/merchant/invoice/create', {
      method: 'POST',
      headers: { 'X-Token': token, 'content-type': 'application/json' },
      body: JSON.stringify({
        amount: SUBSCRIPTION_AMOUNT,
        ccy: SUBSCRIPTION_CURRENCY,
        merchantPaymInfo: { reference, destination: SUBSCRIPTION_DESTINATION },
        ...(webhookUrl ? { webHookUrl: webhookUrl } : {}),
        ...(redirectUrl ? { redirectUrl } : {})
      }),
      signal: AbortSignal.timeout(15000)
    });
    payload = await response.json().catch(() => null);
  } catch (e) {
    throw new Error(`Monobank API недоступний: ${e.message}`);
  }
  if (!response.ok || !payload?.invoiceId || !payload?.pageUrl) {
    const error = new Error(payload?.description || payload?.errCode || `Monobank API повернув помилку (HTTP ${response.status})`);
    error.statusCode = response.status;
    throw error;
  }
  return { invoiceId: String(payload.invoiceId), pageUrl: String(payload.pageUrl) };
};

const monobankGetInvoiceStatus = async invoiceId => {
  const token = monobankToken.value().trim();
  if (!token) throw new Error('MONOBANK_TOKEN не налаштовано');
  let response, payload;
  try {
    response = await fetch(`https://api.monobank.ua/api/merchant/invoice/${encodeURIComponent(invoiceId)}/status`, {
      headers: { 'X-Token': token },
      signal: AbortSignal.timeout(15000)
    });
    payload = await response.json().catch(() => null);
  } catch (e) {
    throw new Error(`Monobank API недоступний: ${e.message}`);
  }
  if (!response.ok || !payload) {
    const error = new Error(payload?.description || payload?.errCode || `Monobank API повернув помилку (HTTP ${response.status})`);
    error.statusCode = response.status;
    throw error;
  }
  return payload;
};

// Скасування попереднього незакритого рахунку: «найкраще зусилля», помилки не критичні.
const monobankCancelInvoice = async invoiceId => {
  try {
    const token = monobankToken.value().trim();
    if (!token) return;
    await fetch('https://api.monobank.ua/api/merchant/invoice/cancel', {
      method: 'POST',
      headers: { 'X-Token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ invoiceId, withdrawalAmount: 0 }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    console.warn(`Monobank cancel ${invoiceId} failed: ${e.message}`);
  }
};

const MONOBANK_STATUS_MAP = { success: 'active', processing: 'processing', fail: 'failed', expired: 'expired' };

// ==== Єдине джерело істини доступу ====
// Кількість запитань у пакеті береться з плану (plans), а не з коду.
const getPlanCredits = async () => {
  try {
    const snap = await getDb().collection('plans').where('priceUah', '==', PACKAGE_PRICE_UAH).limit(1).get();
    if (!snap.empty) {
      const credits = Number(snap.docs[0].data().credits);
      if (Number.isFinite(credits) && credits > 0) return credits;
    }
  } catch (e) { console.warn('plans read failed:', e.message); }
  return CREDITS_PER_PACKAGE;
};

// Єдине джерело істини: агрегація доступу з масиву грантів одного користувача
// input: Array<accessGrant-like>; output: { state, creditsLeftTotal, expiresAt }
// state: ACTIVE (є гранти не відкликані, не прострочені і сума credits_left > 0)
//        EXHAUSTED (є не прострочені гранти, але сума credits_left = 0),
//        EXPIRED (усі гранти прострочені), NONE (грантів не було)
const aggregateAccessFromGrants = (grants, nowMs = Date.now()) => {
  let hasAny = false, hasUnexpired = false, credits = 0, expiresAt = 0;
  for (const d of grants) {
    if (d.revokedAt) continue;
    hasAny = true;
    const exp = d.expiresAt?.toMillis ? d.expiresAt.toMillis() : (typeof d.expiresAt === 'number' ? d.expiresAt : 0);
    const left = Number(d.creditsLeft ?? 0) || 0;
    if (exp > nowMs) {
      hasUnexpired = true;
      if (exp > expiresAt) expiresAt = exp;
      credits += left;
    }
  }
  if (credits < 0) credits = 0; // безпека від від’ємних значень
  const state = !hasAny ? 'NONE' : hasUnexpired ? (credits > 0 ? 'ACTIVE' : 'EXHAUSTED') : 'EXPIRED';
  return { state, creditsLeftTotal: credits, expiresAt: expiresAt || null };
};

// get_access_state(user_id) -> { state, creditsLeftTotal, expiresAt }
const getAccessState = async tgId => {
  const snap = await getDb().collection('accessGrants').where('telegramId', '==', String(tgId)).limit(200).get();
  const grants = snap.docs.map(doc => doc.data());
  return aggregateAccessFromGrants(grants);
};

// Атомарне списання кредиту з пакета, що спливає найраніше (транзакція Firestore = аналог FOR UPDATE SKIP LOCKED).
const spendCredit = async tgId => {
  const db = getDb();
  const nowMs = Date.now();
  return db.runTransaction(async tx => {
    const snap = await tx.get(db.collection('accessGrants').where('telegramId', '==', String(tgId)).where('revokedAt', '==', null));
    const usable = snap.docs
      .map(doc => ({ doc, d: doc.data() }))
      .filter(({ d }) => (d.expiresAt?.toMillis ? d.expiresAt.toMillis() : 0) > nowMs && Number(d.creditsLeft ?? 0) > 0)
      .sort((a, b) => a.d.expiresAt.toMillis() - b.d.expiresAt.toMillis());
    if (!usable.length) return null;
    const { doc, d } = usable[0];
    const creditsLeft = Number(d.creditsLeft) - 1;
    tx.update(doc.ref, { creditsLeft, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    return { id: doc.id, creditsLeft };
  });
};

// Активація оплати в одній транзакції: статус success + paidAt + access_grant.
// Ідемпотентно: payment_id унікальний (ід документа grant_<invoiceId>), повторний webhook дублів не створює.
const activatePayment = async (invoiceId, { source, finalAmount } = {}) => {
  const db = getDb();
  const invoiceRef = db.collection('subscriptions').doc(String(invoiceId));
  const outcome = await db.runTransaction(async tx => {
    const invoiceSnap = await tx.get(invoiceRef);
    if (!invoiceSnap.exists) throw new Error(`Невідомий рахунок ${invoiceId}`);
    const invoice = invoiceSnap.data();
    const grantRef = db.collection('accessGrants').doc(`grant_${invoiceId}`);
    const grantSnap = await tx.get(grantRef);
    if (grantSnap.exists) {
      // Повторний webhook: грант уже є — лише гарантуємо статус active.
      tx.set(invoiceRef, { status: 'active', paidAt: invoice.paidAt || admin.firestore.FieldValue.serverTimestamp(), grantId: grantRef.id, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      return { created: false, invoice, grant: grantSnap.data() };
    }
    const credits = await getPlanCredits();
    const now = admin.firestore.Timestamp.now(); // UTC
    const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + PACKAGE_VALIDITY_DAYS * 86400000);
    const grant = {
      paymentId: String(invoiceId), telegramId: String(invoice.telegramId || ''), clientId: invoice.clientId || null,
      chatId: invoice.chatId ? String(invoice.chatId) : null,
      creditsTotal: credits, creditsLeft: credits, startsAt: now, expiresAt, revokedAt: null,
      amount: invoice.amount || SUBSCRIPTION_AMOUNT, currency: invoice.currency || SUBSCRIPTION_CURRENCY,
      ...(finalAmount ? { finalAmount } : {}),
      createdAt: now, activatedBy: source || 'unknown'
    };
    tx.set(grantRef, grant);
    tx.set(invoiceRef, { status: 'active', paidAt: invoice.paidAt || now, grantId: grantRef.id, updatedAt: now }, { merge: true });
    return { created: true, invoice, grant: { creditsLeft: credits, expiresAt } };
  });
  // Повідомлення після успішної транзакції — на основі реального рядка access_grants, а не припущення.
  if (outcome.invoice?.chatId) {
    const credits = Number(outcome.grant.creditsLeft ?? 0);
    const until = outcome.grant.expiresAt?.toMillis ? outcome.grant.expiresAt.toMillis() : null;
    const untilText = until ? new Intl.DateTimeFormat('uk-UA', { dateStyle: 'long', timeZone: 'Europe/Kyiv' }).format(new Date(until)) : '';
    await telegramApi('sendMessage', telegramToken.value().trim(), {
      chat_id: String(outcome.invoice.chatId),
      text: `Оплату отримано ✅ Доступно ${credits} ${questionsWord(credits)} до ${untilText}.`,
      reply_markup: { inline_keyboard: [[{ text: '💬 Задати питання юристу', callback_data: 'ask_lawyer' }]] }
    }).catch(e => console.error('Post-payment message failed:', e));
    // Показати постійне меню для активного тарифу (замінює «Поділитися телефоном»)
    try {
      await telegramApi('sendMessage', telegramToken.value().trim(), {
        chat_id: String(outcome.invoice.chatId),
        text: 'Меню доступне нижче.',
        reply_markup: ACTIVE_MENU_KEYBOARD
      });
    } catch (e) { console.error('Post-payment menu failed:', e); }
  }
  console.log(`activatePayment: invoice=${invoiceId} source=${source || 'unknown'} created=${outcome.created} credits=${outcome.grant.creditsLeft}`);
  return outcome;
};

// Спільна логіка купівлі пакета для кнопок і команди /buy.
const startSubscribe = async (token, chatId, tgId) => {
  const db = getDb();
  // Запит без orderBy, щоб не вимагати композитний індекс (telegramId + updatedAt):
  // беремо до 10 документів за telegramId і обираємо найсвіжіший у пам'яті.
  const latest = await db.collection('telegramClients').where('telegramId', '==', tgId).limit(10).get();
  const latestDoc = latest.empty ? null : latest.docs.reduce((a, b) =>
    ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b));
  const clientDocRef = latestDoc ? latestDoc.ref : db.collection('telegramClients').doc(`tg_${tgId}`);
  const clientData = latestDoc ? latestDoc.data() : ((await clientDocRef.get()).data() || {});
  // Докупівля при наявних кредитах дозволена: показуємо залишок, але не блокуємо покупку.
  const access = await getAccessState(tgId);
  console.log(`/buy access: user=${tgId} state=${access.state} credits=${access.creditsLeftTotal}`);
  if (access.state === 'ACTIVE') {
    await telegramApi('sendMessage', token, { chat_id: chatId, text: `Залишилось ${access.creditsLeftTotal} ${questionsWord(access.creditsLeftTotal)}. Докупити ще ${CREDITS_PER_PACKAGE}?` });
  }
  const invoiceSnap = clientData.subscriptionInvoiceId ? await db.collection('subscriptions').doc(String(clientData.subscriptionInvoiceId)).get() : null;
  const existingInvoice = invoiceSnap?.exists ? invoiceSnap.data() : null;
  const invoicePending = existingInvoice && existingInvoice.status === 'created' && existingInvoice.pageUrl &&
    Date.now() - (existingInvoice.createdAt?.toMillis ? existingInvoice.createdAt.toMillis() : 0) < INVOICE_REUSE_MS;
  let invoiceId = null, pageUrl = null;
  if (invoicePending) {
    // Вебхук monobank міг не дійти (домен не додано в кабінеті мерчанта або тестовий
    // токен не шле вебхуки), тому питаємо реальний статус рахунку в API напряму.
    const remote = await monobankGetInvoiceStatus(existingInvoice.invoiceId).catch(() => null);
    const remoteStatus = remote?.status || null;
    if (remoteStatus === 'success') {
      // Єдиний шлях активації: транзакція + access_grant (ідемпотентно).
      // activatePayment сам надсилає повідомлення «Оплату отримано ✅» — новий рахунок не створюємо.
      await activatePayment(existingInvoice.invoiceId, { source: 'status-check' });
      return;
    } else if (remoteStatus === 'fail' || remoteStatus === 'expired') {
      await invoiceSnap.ref.set({ status: MONOBANK_STATUS_MAP[remoteStatus], updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    } else {
      // Рахунок реально ще чекає оплати — надсилаємо ту саму сторінку.
      invoiceId = existingInvoice.invoiceId;
      pageUrl = existingInvoice.pageUrl;
    }
  }
  if (!pageUrl) {
    // Створюємо новий рахунок: попередній незакритий скасовуємо, щоб не накопичувати активні посилання.
    if (existingInvoice && existingInvoice.status === 'created') await monobankCancelInvoice(existingInvoice.invoiceId);
    const reference = crypto.randomUUID();
    const created = await monobankCreateInvoice({ reference });
    invoiceId = created.invoiceId;
    pageUrl = created.pageUrl;
    await db.collection('subscriptions').doc(invoiceId).set({
      invoiceId, reference, clientId: clientDocRef.id, telegramId: tgId, chatId: chatId,
      amount: SUBSCRIPTION_AMOUNT, currency: SUBSCRIPTION_CURRENCY, status: 'created', pageUrl,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    await clientDocRef.set({
      subscriptionStatus: 'created', subscriptionInvoiceId: invoiceId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  }
  if (pageUrl) {
    await telegramApi('sendMessage', token, {
      chat_id: chatId,
      text: 'Рахунок на оплату підписки створено. Після оплати поверніться в бота — підписка активується автоматично.',
      reply_markup: { inline_keyboard: [[{ text: `Оплатити ${(SUBSCRIPTION_AMOUNT / 100).toFixed(0)} грн через monobank`, url: pageUrl }]] }
    });
  }
};

// Облік витрат ШІ: ціна за 1M токенів ($, вхід/вихід) для відомих моделей; невідомі — 0.
const MODEL_PRICES = {
  'gpt-4o-mini': [0.15, 0.6], 'gpt-4o': [2.5, 10], 'gpt-4.1-mini': [0.4, 1.6],
  'openai/gpt-4o-mini': [0.15, 0.6], 'openai/gpt-4o': [2.5, 10], 'openai/gpt-4.1-mini': [0.4, 1.6],
  'claude-sonnet-4-5': [3, 15], 'claude-opus-4-5': [15, 75], 'claude-haiku-4-5': [1, 5]
};
const usdRateCache = { value: null, at: 0 };
const nbuUsdRate = async () => {
  if (usdRateCache.value && Date.now() - usdRateCache.at < 6 * 3600000) return usdRateCache.value;
  try {
    const r = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchangenew?json&valcode=USD', { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    if (d && d[0] && d[0].rate) { usdRateCache.value = d[0].rate; usdRateCache.at = Date.now(); }
  } catch (e) { console.error('NBU rate failed:', e.message); }
  return usdRateCache.value;
};
const recordUsage = async (config, model, tokens, latencyMs, error, extra=null) => {
  try {
    const price = MODEL_PRICES[model] || null;
    const inTok = Number(tokens.input) || 0;
    const outTok = Number(tokens.output) || 0;
    const costUsd = (extra && typeof extra.realCostUsd==='number')
      ? Number(extra.realCostUsd)
      : (price ? Math.round((inTok / 1e6 * price[0] + outTok / 1e6 * price[1]) * 1e6) / 1e6 : 0);
    let rate = await nbuUsdRate();
    if (!rate) {
      // НБУ недоступний: беремо курс з останнього запису витрат, щоб не втрачати гривневу вартість.
      try {
        const last = await getDb().collection(DATA_ROOT + '/usage').orderBy('timestamp', 'desc').limit(20).get();
        const hit = last.docs.map(d => d.data().usdRate).find(v => typeof v === 'number' && v > 0);
        if (hit) rate = hit;
      } catch (e) { console.warn('usdRate fallback failed:', e.message); }
    }
    await getDb().collection(DATA_ROOT + '/usage').add({
      timestamp: Date.now(), provider: config?.provider || null, model, purpose: 'answer',
      input: inTok, output: outTok,
      usd: costUsd, uah: rate ? Math.round(costUsd * rate * 1e6) / 1e6 : 0, usdRate: rate || null,
      latencyMs: latencyMs || null, error: error || null,
      web_search_requests: Number(extra?.web_search_requests)||0
    });
  } catch (e) { console.error('recordUsage failed:', e.message); }
};
const aiReply = async (config, text, history) => {
  if (!config?.apiKey || !telegramAiPrompt || telegramAiPrompt.startsWith('ВСТАВТЕ СЮДИ')) return null;
  const startedAt = Date.now();
  const model = config.model || (config.provider === 'anthropic' ? 'claude-sonnet-4-5' : config.provider === 'openrouter' ? 'openai/gpt-4o-mini' : 'gpt-4o-mini');
  const finish = (tokens, error, extra=null) => { recordUsage(config, model, tokens, Date.now() - startedAt, error, extra).catch(() => {}); };
  let response, data;
  if (config.provider === 'anthropic') {
    const sysBlock = loadSystemBlock();
    if (!sysBlock.ok) { console.error(`System prompt invalid: len=${sysBlock.len} sha=${sysBlock.sha||'-'}`); throw new Error('SERVICE_UNAVAILABLE_SYSTEM_PROMPT'); }
    const kyivDate = new Date().toISOString().slice(0,10);
    const dateLine = `[Дата: ${kyivDate}, Київ]`;
    response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: config.model || 'claude-sonnet-4-5', max_tokens: ANSWER_MAX_OUTPUT_TOKENS, system: sysBlock.system,
        messages: [...history.map(item => ({ role: item.direction === 'outgoing' ? 'assistant' : 'user', content: item.text })), { role: 'user', content: `${dateLine}\n${text}` }] })
    });
    data = await response.json();
    if (!response.ok) {
      finish({ input: 0, output: 0 }, data.error?.message || 'Anthropic API error', null);
      throw new Error(data.error?.message || 'Anthropic API error');
    }
    finish({ input: data.usage?.input_tokens || 0, output: data.usage?.output_tokens || 0 }, null, null);
    return (data.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n').trim();
  }
  if (config.provider === 'openrouter') {
    // Load and validate system prompt files
    const sysBlock = loadSystemBlock();
    if (!sysBlock.ok) {
      console.error(`System prompt invalid: len=${sysBlock.len} sha=${sysBlock.sha||'-'}`);
      throw new Error('SERVICE_UNAVAILABLE_SYSTEM_PROMPT');
    }
    const modelId = config.model || 'openai/gpt-4o-mini';
    const supportsTools = (config.supportsTools !== false) && !Array.isArray(config.unsupportedToolsModels) ? true : (config.supportsTools === true && !(config.unsupportedToolsModels||[]).includes(modelId));
    const kyivDate = new Date().toLocaleDateString('uk-UA',{timeZone:'Europe/Kyiv'}).split('.').reverse().join('-');
    const dateLine = `[Дата: ${kyivDate}, Київ]`;
    const lastPairs = history.slice(-CONTEXT_PAIRS*2).map(m=>({ role: m.direction==='outgoing'?'assistant':'user', content: m.text }));
    const basePayload = { model: config.model || 'openai/gpt-4o-mini', temperature: 0.2, max_tokens: ANSWER_MAX_OUTPUT_TOKENS, usage: { include: true }, messages: [ { role:'system', content: sysBlock.system }, ...lastPairs, { role:'user', content: `${dateLine}\n${text}` } ] };
    const toolDef = { type: 'openrouter:web_search', parameters: { engine: 'exa', max_results: 5, max_uses: 2, allowed_domains: Array.from(ALLOWED_DOMAINS) } };
    let usedTools=false, withoutSearchNote=false;
    let usedToolsFlag=false; let fallbackCounter=0;
    try {
      const payload = supportsTools ? { ...basePayload, tools: [toolDef] } : basePayload;
      usedTools = !!supportsTools; usedToolsFlag=usedTools;
      response = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` }, body: JSON.stringify(payload) });
      data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || 'OpenRouter API error');
    } catch (e) {
      // Fallback: no tools
      if (supportsTools) {
        try {
          response = await fetch('https://openrouter.ai/api/v1/chat/completions', { method:'POST', headers:{'content-type':'application/json', authorization:`Bearer ${config.apiKey}`}, body: JSON.stringify(basePayload) });
          data = await response.json();
          if (!response.ok) throw new Error(data.error?.message || 'OpenRouter API error');
          withoutSearchNote = true; usedTools=false; fallbackCounter=1;
          if (/tool/i.test(String(e?.message||'')) && /not support|unsupported/i.test(String(e?.message||''))) {
            try{ await getDb().collection('settings').doc('telegramAi').set({ unsupportedToolsModels: admin.firestore.FieldValue.arrayUnion(modelId) }, { merge: true }); }catch{}
          }
        } catch (e2) {
          finish({ input: 0, output: 0 }, e2.message||'OpenRouter API error', { web_search_requests: 0, realCostUsd: 0 });
          throw e2;
        }
      } else { finish({ input: 0, output: 0 }, e.message||'OpenRouter API error'); throw e; }
    }
    const choice = data.choices?.[0]?.message || {};
    const replyRaw = String(choice?.content||'').trim();
    const citations = Array.isArray(choice?.annotations) ? choice.annotations.filter(a=>a?.type==='url_citation' && a?.url).map(a=>normalizeUrl(a.url)).filter(Boolean) : [];
    const citedSet = new Set(citations);
    // Link verification and cleanup
    const urls = extractUrls(replyRaw);
    let noteRemoved=false, filteredText=replyRaw; let stats={total:urls.length, kept:0, unknown:0, removed:0, cited:citations.length};
    if (urls.length){
      try { const res = await verifyLinks(urls, citedSet); const keep = new Set([...res.good, ...citedSet, ...res.unknown]); const before=filteredText; filteredText = filteredText.replace(/\bhttps?:\/\/[^\s)\]]+/g, u => keep.has(normalizeUrl(u))?u:''); noteRemoved = (before!==filteredText) && (urls.length - keep.size > 0); stats={ total: urls.length, kept: keep.size, unknown: res.unknown.size, removed: urls.length - keep.size, cited: citations.length };
      } catch(err){ console.warn('verifyLinks failed:', err.message); }
    }
    let finalText = filteredText + (withoutSearchNote ? (filteredText?"\n\n":"") + 'Актуальність законодавства онлайн не перевірено, перевірте чинну редакцію на zakon.rada.gov.ua.' : '');
    if (noteRemoved) finalText += (finalText?"\n\n":"")+'Частину посилань не вдалося перевірити, шукайте документи на zakon.rada.gov.ua';
    // OpenRouter повертає фактичну вартість у usage.cost (з usage:{include:true}); total_cost — лише в /generation.
    const numOrNull = v => (typeof v === 'number' && isFinite(v)) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : null);
    let realCost = numOrNull(data?.usage?.cost) ?? numOrNull(data?.usage?.total_cost);
    if (realCost === null && data?.id) {
      // Резерв: запитуємо вартість генерації за id (дані можуть з'явитись із затримкою).
      for (let attempt = 0; attempt < 3 && realCost === null; attempt++) {
        try {
          await new Promise(r => setTimeout(r, attempt === 0 ? 800 : 1500));
          const g = await fetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(data.id)}`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(6000) });
          if (g.ok) { const gj = await g.json(); realCost = numOrNull(gj?.data?.total_cost) ?? numOrNull(gj?.data?.usage); }
        } catch (e) { console.warn('OpenRouter generation cost lookup failed:', e.message); }
      }
    }
    const ws = Number(data?.usage?.web_search_requests)||Number(data?.usage?.server_tool_use?.web_search_requests)||0;
    finish({ input: data.usage?.prompt_tokens || 0, output: data.usage?.completion_tokens || 0 }, null, { realCostUsd: realCost, web_search_requests: ws });
    try{ await getDb().collection(DATA_ROOT+'/llm_usage').add({ timestamp: Date.now(), provider:'openrouter', model: config.model||'openai/gpt-4o-mini', system_len: sysBlock.len, system_sha: sysBlock.sha, web_search_requests: ws, links_total: stats.total, links_from_citations: stats.cited, links_checked_ok: stats.kept - stats.unknown, links_unknown: stats.unknown, links_removed: stats.removed, search_used: usedToolsFlag && !withoutSearchNote, search_fallback: fallbackCounter>0 }); }catch{}
    return finalText;
  }
  const sysBlock = loadSystemBlock();
  if (!sysBlock.ok) { console.error(`System prompt invalid: len=${sysBlock.len} sha=${sysBlock.sha||'-'}`); throw new Error('SERVICE_UNAVAILABLE_SYSTEM_PROMPT'); }
  const kyivDate2 = new Date().toISOString().slice(0,10);
  const dateLine2 = `[Дата: ${kyivDate2}, Київ]`;
  response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({ model: config.model || 'gpt-4o-mini', instructions: sysBlock.system,
      input: [...history.map(item => ({ role: item.direction === 'outgoing' ? 'assistant' : 'user', content: item.text })), { role: 'user', content: `${dateLine2}\n${text}` }], store: false })
  });
  data = await response.json();
  if (!response.ok) {
    finish({ input: 0, output: 0 }, data.error?.message || 'OpenAI API error', null);
    throw new Error(data.error?.message || 'OpenAI API error');
  }
  finish({ input: data.usage?.input_tokens || 0, output: data.usage?.output_tokens || 0 }, null, null);
  return data.output?.flatMap(item => item.type === 'message' ? (item.content || []) : []).filter(item => item.type === 'output_text').map(item => item.text).join('\n').trim();
};

// Match word stems rather than whole words: Ukrainian case endings vary
// (наприклад, «пояснювальну», «заяву», «клопотання»).
const documentRequest = text => /(заяв|пояснюваль|пояснен|клопотан|скарг|претенз|лист|договор|договір|позов|зразок|документ)/i.test(text);

const documentAiReply = async (config, text, history) => {
  const instruction = `Ти готуєш проект юридичного документа українською мовою за законодавством України.\n
Користувач просить створити документ: ${text}\n
Сформуй повний практичний проект, а не консультацію. Не вигадуй факти: невідомі дані позначай [ВКАЗАТИ ...]. Використовуй актуальні загальні вимоги до реквізитів, структури та ділового стилю. Якщо тип документа або суттєві факти незрозумілі, все одно підготуй найбільш доречний зразок із полями для заповнення. Не зазначай неперевірені номери статей.\n
Поверни лише текст документа без Markdown, пояснень і кодових блоків. На початку вкажи назву документа, далі реквізити, текст, додатки та підпис. Наприкінці додай окремий рядок: ПРИМІТКА: Проект створено ШІ; перед підписанням перевірте факти, реквізити та актуальність законодавства з юристом.`;
  const promptHistory = history.slice(-6).map(item => ({ role: item.direction === 'outgoing' ? 'assistant' : 'user', content: item.text }));
  if (config.provider === 'anthropic') {
    const response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: config.model || 'claude-sonnet-4-5', max_tokens: 5000, system: instruction, messages: [...promptHistory, { role: 'user', content: text }] }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || 'Anthropic API error');
    return (data.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n').trim();
  }
  const response = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` }, body: JSON.stringify({ model: config.model || 'gpt-4o-mini', instructions: instruction, input: [...promptHistory, { role: 'user', content: text }], store: false }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'OpenAI API error');
  return data.output?.flatMap(item => item.type === 'message' ? (item.content || []) : []).filter(item => item.type === 'output_text').map(item => item.text).join('\n').trim();
};

const makePdf = text => new Promise((resolve, reject) => {
  const chunks = [];
  const pdf = new PDFDocument({ size: 'A4', margin: 64, info: { Title: 'Юридичний документ' } });
  pdf.on('data', chunk => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  // Always use a bundled Unicode font. PDFKit's default Helvetica font is
  // WinAnsi-only and renders Ukrainian characters as squares/garbled glyphs.
  const font = [path.join(__dirname, 'fonts', 'arial.ttf'), '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf'].find(fs.existsSync);
  if (font) pdf.font(font);
  pdf.fontSize(12).text(text, { align: 'left', lineGap: 3 });
  pdf.end();
});

const sendPdf = async (token, chatId, pdf, filename) => {
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('document', new Blob([pdf], { type: 'application/pdf' }), filename);
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: form });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || 'Telegram PDF error');
};

exports.telegramWebhook = onRequest({ secrets: [telegramToken, webhookSecret, monobankToken, monobankWebhookUrl, monobankRedirectUrl], region: 'europe-west1', timeoutSeconds: 180 }, async (req, res) => {
  const expectedSecret = webhookSecret.value().trim();
  if (req.method !== 'POST' || req.get('x-telegram-bot-api-secret-token') !== expectedSecret) return res.sendStatus(401);
  // Idempotency: ignore already processed updates for 24h
  const updateId = req.body?.update_id != null ? String(req.body.update_id) : null;
  if (updateId) {
    try{
      const ref = getDb().collection('telegramUpdates').doc(updateId);
      const snap = await ref.get();
      if (snap.exists) return res.sendStatus(200);
      await ref.set({ createdAt: admin.firestore.FieldValue.serverTimestamp() });
    }catch(e){ console.warn('telegramUpdates idempotency:', e.message); }
  }
  // Обробка змін статусу чату (block/unblock)
  const chatMember = req.body?.my_chat_member;
  if (chatMember?.from?.id && chatMember?.chat?.id) {
    const tgId = String(chatMember.from.id);
    try{
      const status = chatMember.new_chat_member?.status;
      const ref = getDb().collection('telegramClients').doc(`tg_${tgId}`);
      if (status === 'kicked') await ref.set({ botBlockedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      else await ref.set({ botBlockedAt: null, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    }catch(e){ console.warn('my_chat_member update failed:', e.message); }
    return res.sendStatus(200);
  }

  // Handle inline keyboard callbacks (terms / payments / confirmations)
  const callback = req.body?.callback_query;
    if (callback?.from?.id && callback.data) {
    const cbFrom = callback.from;
    const cbChatId = String(callback.message?.chat?.id || cbFrom.id);
    // Кнопка «Задати питання юристу» після успішної оплати: підказуємо, що робити далі.
    if (callback.data === 'ask_lawyer') {
      const token = telegramToken.value().trim();
      try {
        await telegramApi('sendMessage', token, { chat_id: cbChatId, text: 'Напишіть ваше запитання юристу звичайним повідомленням у цьому чаті — ви отримаєте відповідь або підготовлений документ.' });
      } catch (e) { console.error('Ask-lawyer hint failed:', e); }
      try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
      return res.sendStatus(200);
    }
    // Нова кнопка «Детальніше про послугу»: пояснення + повторна кнопка оплати
    if (callback.data === 'more_service') {
      const token = telegramToken.value().trim();
      try {
        const credits = await getPlanCredits().catch(() => CREDITS_PER_PACKAGE);
        const price = (SUBSCRIPTION_AMOUNT / 100).toFixed(0);
        const msg = [
          'Що входить у послугу:',
          '• Швидкі та зрозумілі відповіді юриста українською.',
          '• За потреби — підготовка проєктів документів.',
          '• Практичні кроки та інструкції для вашої ситуації.',
          '',
          'Як це працює:',
          '1) Оплачуєте пакет за безпечним посиланням.',
          '2) Одразу в цьому чаті ставите запитання.',
          '3) Отримуєте відповідь прямо у боті.',
          '',
          `Пакет: ${price} грн за ${credits} ${questionsWord(credits)}.`,
          'Без прихованих платежів чи автопродовжень.'
        ].join('\n');
        await telegramApi('sendMessage', token, {
          chat_id: cbChatId,
          text: msg,
          reply_markup: { inline_keyboard: [[{ text: `Спілкуватися з юристом - ${price} гривень`, callback_data: `sub_${cbFrom.id}` }]] }
        });
      } catch (e) { console.error('More-service explain failed:', e); }
      try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
      return res.sendStatus(200);
    }
    // Кнопка «Докупити пакет»: показуємо підтвердження, рахунок створюємо лише після підтвердження.
    const subscribeMatch = callback.data.match(/^sub_(\d+)$/);
    if (subscribeMatch) {
      try {
        const state = await getAccessState(String(cbFrom.id));
        const left = Number(state.creditsLeftTotal||0);
        const price = (SUBSCRIPTION_AMOUNT/100).toFixed(0);
        const msg = left>0
          ? `У вас залишилось ${left} ${questionsWord(left)}. Можете одразу ставити питання. Докупити ще ${CREDITS_PER_PACKAGE}?`
          : `Докупити ${CREDITS_PER_PACKAGE} ${questionsWord(CREDITS_PER_PACKAGE)} за ${price} грн?`;
        await telegramApi('sendMessage', telegramToken.value().trim(), {
          chat_id: cbChatId, text: msg,
          reply_markup: { inline_keyboard: [[{ text: 'Докупити', callback_data: `buy_confirm_${cbFrom.id}` }, { text: 'Продовжити діалог', callback_data: 'ask_lawyer' }]] }
        });
      } catch (e) { console.error('Subscribe prompt failed:', e); }
      try { await telegramApi('answerCallbackQuery', telegramToken.value().trim(), { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
      return res.sendStatus(200);
    }
    const buyConfirm = callback.data.match(/^buy_confirm_(\d+)$/);
    if (buyConfirm) {
      try {
        await startSubscribe(telegramToken.value().trim(), cbChatId, String(cbFrom.id));
      } catch (e) {
        console.error('Subscribe confirm failed:', e);
        try { await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: cbChatId, text: 'Не вдалося створити рахунок на оплату. Спробуйте ще раз за кілька хвилин.' }); } catch{}
      }
      try { await telegramApi('answerCallbackQuery', telegramToken.value().trim(), { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
      return res.sendStatus(200);
    }
    if (false) { // старий блок залишено недосяжним для довідки
      const token = telegramToken.value().trim();
      try {
        const db = getDb();
        const tgId = String(cbFrom.id);
        // Запит без orderBy, щоб не вимагати композитний індекс (telegramId + updatedAt):
        // беремо до 10 документів за telegramId і обираємо найсвіжіший у пам'яті.
        const latest = await db.collection('telegramClients').where('telegramId', '==', tgId).limit(10).get();
        const latestDoc = latest.empty ? null : latest.docs.reduce((a, b) =>
          ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b));
        const clientDocRef = latestDoc ? latestDoc.ref : db.collection('telegramClients').doc(`tg_${tgId}`);
        const clientData = latestDoc ? latestDoc.data() : ((await clientDocRef.get()).data() || {});
        if (clientData.subscriptionStatus === 'active') {
          await telegramApi('sendMessage', token, { chat_id: cbChatId, text: '✅ У вас уже активний пакет — ставте запитання юристу в цьому чаті.' });
        } else {
          const invoiceSnap = clientData.subscriptionInvoiceId ? await db.collection('subscriptions').doc(String(clientData.subscriptionInvoiceId)).get() : null;
          const existingInvoice = invoiceSnap?.exists ? invoiceSnap.data() : null;
          const invoicePending = existingInvoice && existingInvoice.status === 'created' && existingInvoice.pageUrl &&
            Date.now() - (existingInvoice.createdAt?.toMillis ? existingInvoice.createdAt.toMillis() : 0) < INVOICE_REUSE_MS;
          let invoiceId = null, pageUrl = null;
          if (invoicePending) {
            // Вебхук monobank міг не дійти (домен не додано в кабінеті мерчанта або тестовий
            // токен не шле вебхуки), тому питаємо реальний статус рахунку в API напряму.
            const remote = await monobankGetInvoiceStatus(existingInvoice.invoiceId).catch(() => null);
            const remoteStatus = remote?.status || null;
            if (remoteStatus === 'success') {
              const now = admin.firestore.FieldValue.serverTimestamp();
              await invoiceSnap.ref.set({ status: 'active', paidAt: now, updatedAt: now }, { merge: true });
              await clientDocRef.set({ subscriptionStatus: 'active', subscriptionPaidAt: now, updatedAt: now }, { merge: true });
              await telegramApi('sendMessage', token, {
                chat_id: cbChatId,
                text: 'Оплата успішна! Тепер ви можете поставити запитання юристу.',
                reply_markup: { inline_keyboard: [[{ text: '💬 Задати питання юристу', callback_data: 'ask_lawyer' }]] }
              });
            } else if (remoteStatus === 'fail' || remoteStatus === 'expired') {
              await invoiceSnap.ref.set({ status: MONOBANK_STATUS_MAP[remoteStatus], updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
            } else {
              // Рахунок реально ще чекає оплати — надсилаємо ту саму сторінку.
              invoiceId = existingInvoice.invoiceId;
              pageUrl = existingInvoice.pageUrl;
            }
          }
          if (!pageUrl) {
            // Створюємо новий рахунок: попередній незакритий скасовуємо, щоб не накопичувати активні посилання.
            if (existingInvoice && existingInvoice.status === 'created') await monobankCancelInvoice(existingInvoice.invoiceId);
            const reference = crypto.randomUUID();
            const created = await monobankCreateInvoice({ reference });
            invoiceId = created.invoiceId;
            pageUrl = created.pageUrl;
            await db.collection('subscriptions').doc(invoiceId).set({
              invoiceId, reference, clientId: clientDocRef.id, telegramId: tgId, chatId: cbChatId,
              amount: SUBSCRIPTION_AMOUNT, currency: SUBSCRIPTION_CURRENCY, status: 'created', pageUrl,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            await clientDocRef.set({
              subscriptionStatus: 'created', subscriptionInvoiceId: invoiceId,
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
          }
          if (pageUrl) {
            await telegramApi('sendMessage', token, {
              chat_id: cbChatId,
              text: 'Рахунок на оплату пакета запитань створено. Після оплати поверніться в бота — доступ відкриється автоматично.',
              reply_markup: { inline_keyboard: [[{ text: 'Оплатити 50 грн через monobank', url: pageUrl }]] }
            });
          }
        }
      } catch (e) {
        console.error('Subscribe callback failed:', e);
        try {
          const reason = String(e.message || '').slice(0, 140);
          await telegramApi('sendMessage', token, { chat_id: cbChatId, text: `Не вдалося створити рахунок на оплату. ${reason || 'Спробуйте ще раз за кілька хвилин.'}` });
        } catch (sendError) { console.error('Telegram error notification failed:', sendError); }
      }
      try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
      return res.sendStatus(200);
    }
    const cbClientRef = (callback.data.match(/^terms_(accept|decline|read)_(.+)$/) || [])[2] || null;
    const cbAction = (callback.data.match(/^terms_(accept|decline|read)/) || [])[1] || null;
    const cbClientId = cbClientRef ? cbClientRef.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) : `tg_${cbFrom.id}`;
    const cbDoc = getDb().collection('telegramClients').doc(cbClientId);
    const token = telegramToken.value().trim();
    try {
      if (cbAction === 'accept') {
        await cbDoc.set({
          telegramId: String(cbFrom.id), chatId: cbChatId,
          termsAcceptedAt: admin.firestore.FieldValue.serverTimestamp(), termsAcceptedVersion: TERMS_VERSION,
          termsDeclinedAt: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        const step = await resolveNextStep(String(cbFrom.id));
        if (step.next === 'NEED_PHONE') {
          await telegramApi('sendMessage', token, {
            chat_id: cbChatId,
            text: `✅ Умови використання прийнято.\n\nЩоб ми могли вас ідентифікувати та безпечно обробляти оплати, надішліть номер телефону. Без номера оплата пакета запитань недоступна.\n\nНатисніть «Поділитися телефоном» нижче.`,
            reply_markup: { keyboard: [[{ text: '📱 Поділитися телефоном', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
          });
        } else {
          await routeNextStep(step, cbChatId, cbFrom);
        }
      } else if (callback.data === 'delme_confirm') {
        try{
          const db = getDb();
          const ref = db.collection('telegramClients').doc(`tg_${cbFrom.id}`);
          await ref.set({ firstName:'', lastName:'', username:null, phone:null, phoneNorm:null, phoneOwnerTgId:null, termsAcceptedAt:null, termsAcceptedVersion:null, termsDeclinedAt:null, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
          await db.collection('telegramChats').doc(String(cbFrom.id)).set({ messages: [], updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
          await telegramApi('sendMessage', token, { chat_id: cbChatId, text: 'Ваші персональні дані видалено. Ви можете почати спілкування заново командою /start.' });
        }catch(e){ console.error('delme_confirm failed:', e); }
        try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
        return res.sendStatus(200);
      } else if (callback.data === 'delme_cancel') {
        try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch{}
        return res.sendStatus(200);
      } else if (cbAction === 'read') {
        const termsDoc = Buffer.from('УМОВИ ВИКОРИСТАННЯ\n\n1. Цей бот надає довідкову юридичну інформацію та не є юридичною консультацією.\n2. Використовуючи бота, ви погоджуєтеся на обробку наданих вами даних.', 'utf8');
        const form = new FormData();
        form.append('chat_id', cbChatId);
        form.append('document', new Blob([termsDoc], { type: 'text/plain' }), 'umovy_vykorystannia.txt');
        const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: form });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.description || 'Telegram sendDocument error');
      } else if (cbAction === 'decline') {
        await cbDoc.set({
          telegramId: String(cbFrom.id), chatId: cbChatId,
          termsDeclinedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        await telegramApi('sendMessage', token, {
          chat_id: cbChatId,
          text: '❌ Ви відмовилися від умов використання. На жаль, користування ботом недоступне. Надішліть /start, щоб переглянути умови ще раз.'
        });
      }
    } catch (e) {
      console.error('Terms callback failed:', e);
    }
    try { await telegramApi('answerCallbackQuery', token, { callback_query_id: callback.id }); } catch (e) { console.error('answerCallbackQuery failed:', e); }
    return res.sendStatus(200);
  }

  const message = req.body?.message;
  if (!message?.from?.id) return res.sendStatus(200);

  const from = message.from;
  const contact = message.contact || null;
  const chatId = String(message.chat.id);
  const text = String(message.text || '').trim();
  const startPayload = text.match(/^\/start(?:\s+(.+))?$/i)?.[1] || null;
  const clientRef = startPayload ? startPayload.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) : null;
  const clientId = `tg_${from.id}`; // основний ідентифікатор — tg id
  const db = getDb();
  const clientRefDoc = db.collection('telegramClients').doc(clientId);

  // Handle "Поділитися телефоном" contact share
  if (contact && String(contact.user_id || '') === String(from.id)) {
    const phone = String(contact.phone_number || '').trim();
    const phoneNorm = phone.replace(/\D/g, '');
    if (phone) {
      try {
        await clientRefDoc.set({
          phone, phoneNorm, phoneOwnerTgId: String(from.id), phoneUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        await db.collection('telegramChats').doc(String(from.id)).set({
          phone, phoneNorm, phoneUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        // Прибрати клавіатуру «Поділитися телефоном» і перейти за resolveNextStep
        await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: `Дякуємо! Ваш номер ${phone} збережено.`, reply_markup: { remove_keyboard: true } });
        const step = await resolveNextStep(String(from.id));
        await routeNextStep(step, chatId, from);
      } catch (e) {
        console.error('Contact save failed:', e);
      }
    }
    return res.sendStatus(200);
  }

  try {
    const existing = await clientRefDoc.get();
    const data = {
      id: clientId, telegramId: String(from.id), chatId,
      username: from.username || null, firstName: from.first_name || '', lastName: from.last_name || '',
      languageCode: from.language_code || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(), active: true
    };
    if (!existing.exists || !existing.data().linkedAt) data.linkedAt = admin.firestore.FieldValue.serverTimestamp();
    await clientRefDoc.set(data, { merge: true });
    if (text && !/^\/start(?:\s|$)/i.test(text)) {
      // Доступ до спілкування з юристом — єдине джерело істини: getAccessState.
      const access = await getAccessState(String(from.id));
      console.log(`Access check: user=${from.id} state=${access.state} credits=${access.creditsLeftTotal}`);
      // Обробка кнопок меню ReplyKeyboard: «Перевірити баланс питань», «Поновити тариф»
      if (/^(мій баланс|перевірити баланс питань)$/i.test(text)) {
        let statusText;
        if (access.state === 'NONE') statusText = 'Активного пакета немає. Придбайте пакет — і ставте запитання юристу.';
        else if (access.state === 'EXPIRED') statusText = '⌛ Термін доступу завершено. Щоб продовжити, придбайте пакет.';
        else if (access.state === 'EXHAUSTED') statusText = '🔒 Запитання вичерпано. Щоб поставити нові, придбайте пакет.';
        else statusText = `📊 Залишилось запитань: ${access.creditsLeftTotal}${access.expiresAt ? '\n⌛ Доступ до ' + new Intl.DateTimeFormat('uk-UA', { dateStyle: 'long', timeZone: 'Europe/Kyiv' }).format(new Date(access.expiresAt)) : ''}`;
        await telegramApi('sendMessage', telegramToken.value().trim(), {
          chat_id: chatId,
          text: statusText,
          ...(access.state === 'ACTIVE'
            ? { reply_markup: ACTIVE_MENU_KEYBOARD }
            : { reply_markup: { inline_keyboard: [
                  [{ text: 'Докупити пакет', callback_data: `sub_${from.id}` }],
                  [{ text: 'Детальніше про послугу', callback_data: 'more_service' }]
                ] } })
        });
        return res.sendStatus(200);
      }
      if (/^(докупити пакет|поновити тариф)$/i.test(text)) {
        try {
          // показати підтвердження купівлі
          const state = await getAccessState(String(from.id));
          const left = Number(state.creditsLeftTotal||0);
          const price = (SUBSCRIPTION_AMOUNT/100).toFixed(0);
          const msg = left>0
            ? `У вас залишилось ${left} ${questionsWord(left)}. Можете одразу ставити питання. Докупити ще ${CREDITS_PER_PACKAGE}?`
            : `Докупити ${CREDITS_PER_PACKAGE} ${questionsWord(CREDITS_PER_PACKAGE)} за ${price} грн?`;
          await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: msg, reply_markup: { inline_keyboard: [[{ text: 'Докупити', callback_data: `buy_confirm_${from.id}` }, { text: 'Продовжити діалог', callback_data: 'ask_lawyer' }]] } });
        } catch (e) {
          console.error('renew via menu failed:', e);
          await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: 'Не вдалося створити рахунок на оплату. Спробуйте ще раз за кілька хвилин.' }).catch(() => {});
        }
        return res.sendStatus(200);
      }
      if (/^\/status\b/i.test(text)) {
        let statusText;
        if (access.state === 'NONE') statusText = 'Активного пакета немає. Придбайте пакет — і ставте запитання юристу.';
        else if (access.state === 'EXPIRED') statusText = '⌛ Термін доступу завершено. Щоб продовжити, придбайте пакет.';
        else if (access.state === 'EXHAUSTED') statusText = '🔒 Запитання вичерпано. Щоб поставити нові, придбайте пакет.';
        else statusText = `📊 Залишилось запитань: ${access.creditsLeftTotal}${access.expiresAt ? '\n⌛ Доступ до ' + new Intl.DateTimeFormat('uk-UA', { dateStyle: 'long', timeZone: 'Europe/Kyiv' }).format(new Date(access.expiresAt)) : ''}`;
        await telegramApi('sendMessage', telegramToken.value().trim(), {
          chat_id: chatId, text: statusText,
          ...(access.state === 'ACTIVE'
            ? { reply_markup: ACTIVE_MENU_KEYBOARD }
            : { reply_markup: { inline_keyboard: [
                  [{ text: 'Докупити пакет', callback_data: `sub_${from.id}` }],
                  [{ text: 'Детальніше про послугу', callback_data: 'more_service' }]
                ] } })
        });
        return res.sendStatus(200);
      }
      if (/^\/buy\b/i.test(text)) {
        try {
          await startSubscribe(telegramToken.value().trim(), chatId, String(from.id));
        } catch (e) {
          console.error('/buy failed:', e);
          await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: 'Не вдалося створити рахунок на оплату. Спробуйте ще раз за кілька хвилин.' }).catch(() => {});
        }
        return res.sendStatus(200);
      }
      if (access.state !== 'ACTIVE') {
        const reason = access.state === 'EXHAUSTED'
          ? `🔒 Запитання вичерпано. Щоб поставити нові, придбайте пакет:\n💳 ${CREDITS_PER_PACKAGE} ${questionsWord(CREDITS_PER_PACKAGE)} — ${(SUBSCRIPTION_AMOUNT / 100).toFixed(0)} грн`
          : access.state === 'EXPIRED'
            ? '⌛ Термін доступу завершено. Щоб продовжити, придбайте пакет:'
            : 'Для спілкування з юристом потрібен активний пакет запитань. Оформіть його, будь ласка.';
        console.log(`Access denied: user=${from.id} state=${access.state} credits=${access.creditsLeftTotal}`);
        await telegramApi('sendMessage', telegramToken.value().trim(), {
          chat_id: chatId, text: reason,
          reply_markup: { inline_keyboard: [
            [{ text: 'Докупити пакет', callback_data: `sub_${from.id}` }],
            [{ text: 'Детальніше про послугу', callback_data: 'more_service' }]
          ] }
        });
        return res.sendStatus(200);
      }
      if (text.length > QUESTION_MAX_LENGTH) {
        await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: `✂️ Ваше запитання задовге: ${text.length} із ${QUESTION_MAX_LENGTH} символів. Скоротіть його або розділіть на кілька. Запитання не списано.` });
        return res.sendStatus(200);
      }
      const chats = db.collection('telegramChats').doc(String(from.id));
      const previous = await chats.get();
      // Sanitize user text: strip any injected [Дата: ...] tags (they are only added in requests to model)
      const dateTag = /\[\s*Дата\s*:[^\]]*\]/ig;
      const cleanText = String(text||'').replace(dateTag,'').trim();
      const history = (previous.data()?.messages || []).slice(-CONTEXT_PAIRS * 2);
      await chats.set({
        id: String(from.id), telegramId: String(from.id), chatId,
        username: from.username || null, firstName: from.first_name || '', lastName: from.last_name || '',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        messages: admin.firestore.FieldValue.arrayUnion({
           id: String(message.message_id || `${Date.now()}`), text: cleanText,
          direction: 'incoming', date: Number(message.date || Math.floor(Date.now() / 1000)) * 1000
        })
      }, { merge: true });
      // Атомарне списання кредиту ДО виклику ШІ: при credits_left = 1 рівно одне паралельне питання проходить.
      const spent = await spendCredit(String(from.id));
      if (!spent) {
        const fresh = await getAccessState(String(from.id));
        console.log(`Spend denied: user=${from.id} state=${fresh.state} credits=${fresh.creditsLeftTotal}`);
          const denyText = fresh.state === 'EXHAUSTED'
            ? `🔒 Запитання вичерпано. Щоб поставити нові, придбайте пакет:\n💳 ${CREDITS_PER_PACKAGE} ${questionsWord(CREDITS_PER_PACKAGE)} — ${(SUBSCRIPTION_AMOUNT / 100).toFixed(0)} грн`
            : fresh.state === 'EXPIRED' ? '⌛ Термін доступу завершено. Щоб продовжити, придбайте пакет:' : 'Для спілкування з юристом потрібен активний пакет запитань.';
        await telegramApi('sendMessage', telegramToken.value().trim(), {
          chat_id: chatId, text: denyText,
          reply_markup: { inline_keyboard: [
            [{ text: 'Докупити пакет', callback_data: `sub_${from.id}` }],
            [{ text: 'Детальніше про послугу', callback_data: 'more_service' }]
          ] }
        }).catch(() => {});
        return res.sendStatus(200);
      }
      // Індикатор «друкує…»: Telegram гасить його за ~5 с, тому повторюємо кожні 4 с, доки йде генерація.
      const typingToken = telegramToken.value().trim();
      const sendTyping = () => telegramApi('sendChatAction', typingToken, { chat_id: chatId, action: 'typing' }).catch(() => {});
      let typingTimer = null;
      try {
        sendTyping();
        typingTimer = setInterval(sendTyping, 4000);
        const settings = await db.collection('settings').doc('telegramAi').get();
        const settingsData = settings.data();
        // PDF-генерація документів у боті вимкнена: бот працює лише в режимі текстових питань-відповідей.
        let reply;
        try { reply = await aiReply(settingsData, cleanText, history); }
        finally { clearInterval(typingTimer); typingTimer = null; }
        if (!reply) { throw new Error('AI_REPLY_EMPTY'); }
        if (reply) {
          const leftAfter = spent.creditsLeft;
          const counter = leftAfter <= 2
            ? `⚠️ Залишилось запитань: ${leftAfter}. Коли вони закінчаться, пакет можна докупити командою /buy.`
            : `📊 Залишилось запитань: ${leftAfter}`;
          // HTML форматування і відправка частинами з урахуванням ліміту 4096
          const html = toTelegramHtml(reply);
          await sendTelegramHtml(telegramToken.value().trim(), chatId, html, htmlEscape(counter));
          await chats.set({ updatedAt: admin.firestore.FieldValue.serverTimestamp(), messages: admin.firestore.FieldValue.arrayUnion({ id: `out_${Date.now()}`, text: reply, direction: 'outgoing', date: Date.now() }) }, { merge: true });
        }
      } catch (e) {
        if (typingTimer) { clearInterval(typingTimer); typingTimer = null; }
        console.error('Telegram AI reply failed:', e?.message||e);
        // Повертаємо списаний кредит: відповідь не отримано.
        await getDb().collection('accessGrants').doc(spent.id).set({ creditsLeft: admin.firestore.FieldValue.increment(1), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
        try {
          const msg = String(e?.message||'').includes('SERVICE_UNAVAILABLE_SYSTEM_PROMPT')
            ? 'Сервіс тимчасово недоступний, спробуйте пізніше'
            : 'Сталася помилка, запитання не списано. Спробуйте ще раз';
          await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: chatId, text: msg });
        } catch (sendError) { console.error('Telegram error notification failed:', sendError); }
      }
    }
  } catch (e) {
    console.error('Firestore write failed:', e);
  }

  if (/^\/start(?:\s|$)/i.test(text)) {
    try {
      const step = await resolveNextStep(String(from.id));
      await routeNextStep(step, chatId, from);
    } catch (e) { console.error('Start route failed:', e); }
  }
  return res.sendStatus(200);
});

// Вебхук monobank: приймає зміни статусу рахунка (success / processing / fail / expired).
exports.monobankWebhook = onRequest({ secrets: [telegramToken], region: 'europe-west1' }, async (req, res) => {
  if (req.method !== 'POST') return res.sendStatus(405);
  // Необов'язковий, але рекомендований захист: monobank підписує вебхук Ed25519 (заголовок X-Sign).
  const publicKeyPem = String(process.env.MONOBANK_PUBKEY || '').trim();
  if (publicKeyPem) {
    let signatureValid = false;
    try {
      const signature = Buffer.from(String(req.get('x-sign') || ''), 'base64');
      signatureValid = crypto.verify(null, req.rawBody, crypto.createPublicKey(publicKeyPem), signature);
    } catch (e) {
      console.error('Monobank X-Sign verification failed:', e);
    }
    if (!signatureValid) { console.warn('Monobank webhook rejected: invalid X-Sign'); return res.sendStatus(403); }
  } else {
    console.warn('MONOBANK_PUBKEY не задано — підпис вебхука monobank не перевіряється');
  }
  const { invoiceId, status } = req.body || {};
  if (!invoiceId || !status) return res.status(400).send('invoiceId and status are required');
  const db = getDb();
  const invoiceRef = db.collection('subscriptions').doc(String(invoiceId));
  try {
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) { console.warn(`Monobank webhook: невідомий рахунок ${invoiceId}`); return res.sendStatus(200); }
    if (status === 'success') {
      // Активація в одній транзакції (ідемпотентно, унікальний payment_id). При помилці — не-200,
      // щоб monobank повторив запит; дублів грантів не буде.
      await activatePayment(String(invoiceId), { source: 'webhook', finalAmount: Number(req.body.finalAmount) || null });
      return res.sendStatus(200);
    }
    const invoice = invoiceSnap.data();
    if (invoice.status === 'active') return res.sendStatus(200); // ідемпотентність: повторні вебхуки ігноруємо
    const newStatus = MONOBANK_STATUS_MAP[status] || String(status);
    await invoiceRef.set({ status: newStatus, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    if (invoice.chatId && (status === 'fail' || status === 'expired')) {
      const reason = status === 'fail' ? 'платіж відхилено або скасовано' : 'час оплати рахунку вичерпано';
      await telegramApi('sendMessage', telegramToken.value().trim(), {
        chat_id: String(invoice.chatId),
        text: `⚠️ Проблема з оплатою: ${reason}. Доступ не активовано.`,
        reply_markup: { inline_keyboard: [[{ text: 'Спробувати оплатити ще раз', callback_data: `sub_${invoice.telegramId || ''}` }]] }
      }).catch(e => console.error('Webhook notify failed:', e));
    }
    return res.sendStatus(200);
  } catch (e) {
    console.error('Monobank webhook processing failed:', e);
    return res.sendStatus(500); // не-200: monobank повторить запит
  }
});

exports.saveTelegramAiSettings = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth || request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const { provider, apiKey, model, documentGenerationEnabled, supportsTools } = request.data || {};
  if (!apiKey || !['openai', 'anthropic', 'openrouter'].includes(provider)) throw new HttpsError('invalid-argument', 'Некоректні налаштування ШІ.');
  const tools = typeof supportsTools === 'boolean' ? supportsTools : (provider === 'openrouter');
  await getDb().collection('settings').doc('telegramAi').set({ provider, apiKey: String(apiKey).trim(), model: model || null, supportsTools: tools, documentGenerationEnabled: documentGenerationEnabled !== false, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  return { ok: true };
});

exports.listTelegramChats = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  try {
    const snapshot = await getDb().collection('telegramChats').orderBy('updatedAt', 'desc').limit(500).get();
    const ms = value => value?.toMillis ? value.toMillis() : typeof value === 'number' ? value : null;
    return { chats: snapshot.docs.map(item => {
      const data = item.data();
      return { id: item.id, telegramId: data.telegramId, chatId: data.chatId, username: data.username,
        firstName: data.firstName || '', lastName: data.lastName || '', updatedAt: ms(data.updatedAt),
        messages: (data.messages || []).sort((a, b) => a.date - b.date) };
    }) };
  } catch (error) {
    console.error('listTelegramChats failed:', error);
    throw new HttpsError('internal', 'Не вдалося завантажити чати Telegram.', { message: error.message });
  }
});

exports.sendTelegramMessage = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const { id, chatId, text } = request.data || {};
  const messageText = String(text || '').trim();
  const targetChatId = String(chatId || id || '');
  const docId = String(id || chatId || '');
  if (!targetChatId || !messageText) throw new HttpsError('invalid-argument', 'Вкажіть отримувача та текст повідомлення.');
  try {
    await telegramApi('sendMessage', telegramToken.value().trim(), { chat_id: targetChatId, text: messageText });
  } catch (e) {
    console.error('sendTelegramMessage failed:', e);
    throw new HttpsError('internal', 'Не вдалося надіслати повідомлення в Telegram.', { message: e.message });
  }
  try {
    const chatRef = getDb().collection('telegramChats').doc(docId);
    await chatRef.set({
      chatId: targetChatId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      messages: admin.firestore.FieldValue.arrayUnion({
        id: `out_${Date.now()}`,
        text: messageText,
        direction: 'outgoing',
        date: Date.now()
      })
    }, { merge: true });
  } catch (e) {
    console.error('Firestore write failed:', e);
  }
  return { ok: true };
});

// Ручне підтвердження оплати з адмін-панелі: активує пакет та повідомляє користувача в боті.
exports.confirmPayment = onCall({ secrets: [telegramToken], region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const invoiceId = String(request.data?.invoiceId || '').trim();
  if (!invoiceId) throw new HttpsError('invalid-argument', 'Не вказано ідентифікатор рахунку.');
  const db = getDb();
  try {
    const invoiceRef = db.collection('subscriptions').doc(invoiceId);
    const snapshot = await invoiceRef.get();
    if (!snapshot.exists) throw new HttpsError('not-found', 'Рахунок не знайдено.');
    const invoice = snapshot.data();
    if (invoice.status !== 'active') {
      // Єдиний шлях активації: транзакція + access_grant (ідемпотентно).
      await activatePayment(invoiceId, { source: 'admin' });
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error('confirmPayment failed:', error);
    throw new HttpsError('internal', 'Не вдалося підтвердити оплату.', { message: error.message });
  }
});

// Ручне скасування/відхилення оплати з адмін-панелі: помічає рахунок як failed,
// намагається скасувати інвойс у monobank (best-effort) і надсилає клієнту сповіщення в боті
// з порадою створити новий платіж.
exports.cancelPayment = onCall({ secrets: [telegramToken, monobankToken], region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const invoiceId = String(request.data?.invoiceId || '').trim();
  if (!invoiceId) throw new HttpsError('invalid-argument', 'Не вказано ідентифікатор рахунку.');
  const db = getDb();
  try {
    const invoiceRef = db.collection('subscriptions').doc(invoiceId);
    const snapshot = await invoiceRef.get();
    if (!snapshot.exists) {
      console.warn(`cancelPayment: invoice not found ${invoiceId}`);
      return { ok: false, reason: 'not-found' };
    }
    const invoice = snapshot.data();
    if (invoice.status === 'active') {
      console.warn(`cancelPayment: already active ${invoiceId}`);
      return { ok: false, reason: 'already-active' };
    }
    // Best-effort: скасувати інвойс у monobank, якщо він ще «created»
    try { if (invoice.status === 'created') await monobankCancelInvoice(invoiceId); } catch (e) { console.warn('monobankCancelInvoice:', e.message); }
    const now = admin.firestore.FieldValue.serverTimestamp();
    await invoiceRef.set({ status: 'failed', updatedAt: now }, { merge: true });
    // Оновити статус клієнта (необов'язково, для зручності у списку клієнтів)
    if (invoice.clientId) {
      await db.collection('telegramClients').doc(String(invoice.clientId)).set({ subscriptionStatus: 'failed', updatedAt: now }, { merge: true }).catch(() => {});
    }
    // Сповіщення в боті: «оплату не отримано/не пройшла» + кнопка створити новий платіж
    if (invoice.chatId) {
      const tgId = String(invoice.telegramId || '');
      const token = telegramToken.value().trim();
      await telegramApi('sendMessage', token, {
        chat_id: String(invoice.chatId),
        text: '❌ Оплату не отримано або вона не пройшла. Доступ не активовано. Створіть новий платіж — натисніть кнопку нижче.',
        reply_markup: tgId ? { inline_keyboard: [[{ text: 'Оплатити', callback_data: `sub_${tgId}` }]] } : undefined
      }).catch(e => console.error('Cancel-payment notify failed:', e));
    }
    console.log(`cancelPayment: invoice=${invoiceId} status=failed notified=${Boolean(invoice.chatId)}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    console.error('cancelPayment failed:', error);
    // Повертаємо контроль у UI без падіння: клієнт побачить неуспішний статус при наступному рендері
    return { ok: false, reason: 'internal', message: String(error.message || '') };
  }
});

// Статистика витрат на ШІ: розділ «Витрати на ШІ» (адмін, лише читання).
exports.getCostStats = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const from = String(request.data?.from || '');
  const to = String(request.data?.to || '');
  const valid = costsCore.validateRange(from, to);
  if (!valid.ok) throw new HttpsError('invalid-argument', valid.error);
  const group = ['day', 'week', 'month'].includes(request.data?.group) ? request.data.group : 'day';
  const kyivStartOf = dateStr => {
    let t = Date.parse(dateStr + 'T00:00:00Z') - 23 * 3600000;
    while (costsCore.kyivDate(t) !== dateStr) t += 3600000;
    return t;
  };
  const fromMs = kyivStartOf(from);
  const toMs = kyivStartOf(costsCore.nextDate(to));
  const db = getDb();
  const fetchDocs = async (startMs, endMs) => {
    const snap = await db.collection(DATA_ROOT + '/usage').where('timestamp', '>=', startMs).where('timestamp', '<', endMs).limit(20000).get();
    return snap.docs.map(doc => doc.data());
  };
  const current = costsCore.aggregate(await fetchDocs(fromMs, toMs), { fromMs, toMs, fromDate: from, lastDate: to, group });
  const prevTo = fromMs;
  const prevFrom = fromMs - (toMs - fromMs);
  const previous = costsCore.aggregate(await fetchDocs(prevFrom, prevTo), {
    fromMs: prevFrom, toMs: prevTo, fromDate: costsCore.kyivDate(prevFrom), lastDate: costsCore.kyivDate(prevTo - 1), group
  });
  return {
    period: { from, to, group, tz: 'Europe/Kyiv' },
    summary: {
      questions: current.summary.questions, errors: current.summary.errors,
      tokens_in: current.summary.tokensIn, tokens_out: current.summary.tokensOut,
      cost_usd: current.summary.costUsd, cost_uah: current.summary.costUah,
      avg_usd: current.summary.avgUsd, avg_uah: current.summary.avgUah
    },
    previous: { questions: previous.summary.questions, cost_usd: previous.summary.costUsd, cost_uah: previous.summary.costUah },
    by_model: current.byModel.map(m => ({ model: m.model, calls: m.calls, tokens_in: m.tokensIn, tokens_out: m.tokensOut, cost_usd: m.costUsd, cost_uah: m.costUah, avg_usd: m.avgUsd, avg_uah: m.avgUah, share: m.share })),
    series: current.series.map(s => ({ bucket: s.bucket, questions: s.questions, cost_usd: s.costUsd, cost_uah: s.costUah, by_model: s.byModel }))
  };
});

// Логи оплат пакетів для адмін-панелі: рахунки monobank з об'єднанням даних клієнтів.
exports.listPayments = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  try {
    const db = getDb();
    const ms = v => (v?.toMillis ? v.toMillis() : typeof v === 'number' ? v : null);
    const clients = await db.collection('telegramClients').limit(500).get();
    const clientInfo = new Map(clients.docs.map(doc => [doc.id, doc.data()]));
    const snapshot = await db.collection('subscriptions').orderBy('createdAt', 'desc').limit(500).get();
    const payments = snapshot.docs.map(doc => {
      const d = doc.data();
      const client = clientInfo.get(d.clientId) || {};
      return {
        invoiceId: d.invoiceId || doc.id,
        reference: d.reference || null,
        clientId: d.clientId || null,
        telegramId: d.telegramId || null,
        chatId: d.chatId || null,
        amount: d.amount || null,
        currency: d.currency || null,
        status: d.status || null,
        createdAt: ms(d.createdAt),
        updatedAt: ms(d.updatedAt),
        paidAt: ms(d.paidAt),
        clientName: [client.firstName, client.lastName].filter(Boolean).join(' ') || null,
        clientUsername: client.username || null,
        clientPhone: client.phone || null
      };
    });
    return { payments };
  } catch (error) {
    console.error('listPayments failed:', error);
    throw new HttpsError('internal', 'Не вдалося завантажити логи оплат.', { message: error.message });
  }
});

exports.listTelegramClients = onCall({ region: 'europe-west1' }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  try {
    const db = getDb();
    const snapshot = await db.collection('telegramClients').limit(500).get();
    const ms = v => (v?.toMillis ? v.toMillis() : typeof v === 'number' ? v : null);
    const baseClients = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() }));
    // Один запит по всіх грантах: групуємо в пам'яті за telegramId
    const grantsSnap = await db.collection('accessGrants').limit(20000).get();
    const byTg = new Map();
    for (const gdoc of grantsSnap.docs) {
      const g = gdoc.data();
      const key = String(g.telegramId || '').trim();
      if (!key) continue;
      if (!byTg.has(key)) byTg.set(key, []);
      byTg.get(key).push(g);
    }
    const clients = baseClients.map(({ id, data: d }) => {
      const clientTg = String(d.telegramId || '').trim();
      const agg = aggregateAccessFromGrants(byTg.get(clientTg) || []);
      // сформувати компактний список пакетів для модального перегляду
      const packages = (byTg.get(clientTg) || []).map(x => ({
        paymentId: x.paymentId || null,
        bonus: Boolean(x.bonus),
        creditsTotal: Number(x.creditsTotal || 0),
        creditsLeft: Math.max(0, Number(x.creditsLeft || 0)),
        startsAt: ms(x.startsAt),
        expiresAt: ms(x.expiresAt),
        revokedAt: ms(x.revokedAt)
      })).sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));
      return {
        id,
        telegramId: d.telegramId || null,
        chatId: d.chatId || null,
        username: d.username || null,
        firstName: d.firstName || '',
        lastName: d.lastName || '',
        active: d.active !== false,
        phone: d.phone || null,
        phoneUpdatedAt: ms(d.phoneUpdatedAt),
        subscriptionStatus: d.subscriptionStatus || null,
        subscriptionInvoiceId: d.subscriptionInvoiceId || null,
        subscriptionPaidAt: ms(d.subscriptionPaidAt),
        termsAcceptedAt: ms(d.termsAcceptedAt),
        termsDeclinedAt: ms(d.termsDeclinedAt),
        updatedAt: ms(d.updatedAt),
        linkedAt: ms(d.linkedAt) || ms(d.updatedAt),
        access: agg,
        packages
      };
    }).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { clients };
  } catch (error) {
    console.error('listTelegramClients failed:', error);
    throw new HttpsError('internal', 'Не вдалося прочитати список користувачів Telegram. Перевірте доступ функції до Firestore.', { message: error.message });
  }
});

// Нарахування безкоштовних питань адміном: створює access_grant (bonus) і надсилає
// сповіщення в бот «Вам нараховано X безкоштовних запитань». Після вичерпання — як завжди.
exports.grantBonusQuestions = onCall({ region: 'europe-west1', secrets: [telegramToken] }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const telegramId = String(request.data?.telegramId || '').trim();
  const credits = Math.floor(Number(request.data?.credits) || 0);
  if (!/^\d+$/.test(telegramId)) throw new HttpsError('invalid-argument', 'Вкажіть Telegram ID користувача.');
  if (credits <= 0 || credits > 1000) throw new HttpsError('invalid-argument', 'Кількість запитань має бути від 1 до 1000.');
  const db = getDb();
  const now = admin.firestore.Timestamp.now(); // UTC
  const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + PACKAGE_VALIDITY_DAYS * 86400000);
  const grantRef = db.collection('accessGrants').doc(`bonus_${telegramId}_${now.toMillis()}`);
  await grantRef.set({
    paymentId: null, bonus: true, telegramId,
    creditsTotal: credits, creditsLeft: credits,
    startsAt: now, expiresAt, revokedAt: null,
    createdAt: now, activatedBy: 'admin-bonus'
  });
  // Сповіщення в бот на основі реального рядка access_grants.
  const chatSnap = await db.collection('telegramChats').doc(telegramId).get();
  const chatId = chatSnap.exists ? String(chatSnap.data().chatId || telegramId) : telegramId;
  const untilText = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'long', timeZone: 'Europe/Kyiv' }).format(expiresAt.toDate());
  await telegramApi('sendMessage', telegramToken.value().trim(), {
    chat_id: chatId,
    text: `🎉 Чудова новина! 🎁 Вам нараховано ${credits} ${questionsWord(credits)} безкоштовно. Доступно до ${untilText}.`,
    reply_markup: { inline_keyboard: [[{ text: '💬 Задати питання юристу', callback_data: 'ask_lawyer' }]] }
  }).catch(e => console.error('Bonus notify failed:', e));
  console.log(`grantBonusQuestions: tg=${telegramId} credits=${credits} grant=${grantRef.id}`);
  return { ok: true, grantId: grantRef.id };
});

// Нарахування безкоштовних питань за номером телефону (ідентифікація по телефону)
exports.grantBonusByPhone = onCall({ region: 'europe-west1', secrets: [telegramToken] }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const rawPhone = String(request.data?.phone || '').trim();
  const credits = Math.floor(Number(request.data?.credits) || 0);
  if (!rawPhone) throw new HttpsError('invalid-argument', 'Вкажіть номер телефону.');
  if (credits <= 0 || credits > 1000) throw new HttpsError('invalid-argument', 'Кількість запитань має бути від 1 до 1000.');
  const phoneNorm = rawPhone.replace(/\D/g, '');
  const db = getDb();
  let candidate = null;
  try {
    if (phoneNorm) {
      const snap = await db.collection('telegramClients').where('phoneNorm', '==', phoneNorm).limit(10).get();
      if (!snap.empty) {
        candidate = snap.docs.reduce((a, b) => ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b));
      }
    }
    if (!candidate) {
      const tryPhones = Array.from(new Set([rawPhone, rawPhone.startsWith('+') ? rawPhone.slice(1) : ('+' + rawPhone)]));
      for (const p of tryPhones) {
        const q = await db.collection('telegramClients').where('phone', '==', p).limit(10).get();
        if (!q.empty) {
          candidate = q.docs.reduce((a, b) => ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b));
          break;
        }
      }
    }
  } catch (e) {
    console.error('grantBonusByPhone lookup failed:', e);
  }
  if (!candidate) throw new HttpsError('not-found', 'Клієнта з таким номером не знайдено. Перевірте номер у таблиці.');
  const client = candidate.data();
  const telegramId = String(client.telegramId || '').trim();
  if (!telegramId) throw new HttpsError('failed-precondition', 'У клієнта відсутній Telegram ID. Клієнт має почати чат із ботом.');
  const now = admin.firestore.Timestamp.now();
  const expiresAt = admin.firestore.Timestamp.fromMillis(now.toMillis() + PACKAGE_VALIDITY_DAYS * 86400000);
  const grantRef = db.collection('accessGrants').doc(`bonus_${telegramId}_${now.toMillis()}`);
  await grantRef.set({ paymentId: null, bonus: true, telegramId, creditsTotal: credits, creditsLeft: credits, startsAt: now, expiresAt, revokedAt: null, createdAt: now, activatedBy: 'admin-bonus-phone' });
  try {
    const chatSnap = await db.collection('telegramChats').doc(telegramId).get();
    const chatId = chatSnap.exists ? String(chatSnap.data().chatId || telegramId) : telegramId;
    const untilText = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'long', timeZone: 'Europe/Kyiv' }).format(expiresAt.toDate());
    await telegramApi('sendMessage', telegramToken.value().trim(), {
      chat_id: chatId,
      text: `🎉 Чудова новина! 🎁 Вам нараховано ${credits} ${questionsWord(credits)} безкоштовно. Доступно до ${untilText}.`,
      reply_markup: { inline_keyboard: [[{ text: '💬 Задати питання юристу', callback_data: 'ask_lawyer' }]] }
    });
  } catch (e) { console.error('Bonus-by-phone notify failed:', e); }
  console.log(`grantBonusByPhone: phone=${rawPhone} norm=${phoneNorm} tg=${telegramId} credits=${credits} grant=${grantRef.id}`);
  return { ok: true, grantId: grantRef.id, telegramId };
});

// Ручне списання питань адміном з повідомленням у боті
exports.deductQuestions = onCall({ region: 'europe-west1', secrets: [telegramToken] }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Потрібна авторизація.');
  if (request.auth.token.email !== 'admin@cab-jurista.local') throw new HttpsError('permission-denied', 'Недостатньо прав.');
  const rawTg = String(request.data?.telegramId || '').trim();
  const rawPhone = String(request.data?.phone || '').trim();
  const count = Math.floor(Number(request.data?.count || request.data?.credits || 0));
  const reason = String(request.data?.reason || '').trim();
  if (!(count >= 1 && count <= 1000)) throw new HttpsError('invalid-argument', 'Кількість списання має бути від 1 до 1000.');
  const db = getDb();
  // Визначити telegramId
  let telegramId = '';
  if (/^\d+$/.test(rawTg)) telegramId = rawTg;
  if (!telegramId && rawPhone) {
    const phoneNorm = rawPhone.replace(/\D/g, '');
    let candidate = null;
    try {
      if (phoneNorm) {
        const s1 = await db.collection('telegramClients').where('phoneNorm', '==', phoneNorm).limit(10).get();
        if (!s1.empty) candidate = s1.docs.reduce((a, b) => ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b));
      }
      if (!candidate) {
        const tryPhones = Array.from(new Set([rawPhone, rawPhone.startsWith('+') ? rawPhone.slice(1) : ('+' + rawPhone)]));
        for (const p of tryPhones) {
          const s2 = await db.collection('telegramClients').where('phone', '==', p).limit(10).get();
          if (!s2.empty) { candidate = s2.docs.reduce((a, b) => ((a.data().updatedAt?.toMillis ? a.data().updatedAt.toMillis() : 0) >= (b.data().updatedAt?.toMillis ? b.data().updatedAt.toMillis() : 0) ? a : b)); break; }
        }
      }
    } catch (e) { console.warn('deductQuestions lookup:', e.message); }
    if (candidate) telegramId = String(candidate.data().telegramId || '');
  }
  if (!telegramId) throw new HttpsError('invalid-argument', 'Вкажіть telegramId або коректний номер телефону.');
  const nowMs = Date.now();
  // Транзакція: списати з грантів, що спливають найраніше
  const outcome = await db.runTransaction(async tx => {
    const snap = await tx.get(db.collection('accessGrants').where('telegramId', '==', telegramId).where('revokedAt', '==', null));
    const usable = snap.docs
      .map(doc => ({ doc, d: doc.data() }))
      .filter(({ d }) => (d.expiresAt?.toMillis ? d.expiresAt.toMillis() : 0) > nowMs && Number(d.creditsLeft ?? 0) > 0)
      .sort((a, b) => a.d.expiresAt.toMillis() - b.d.expiresAt.toMillis());
    if (!usable.length) return { deducted: 0, left: 0 };
    let remaining = count, deducted = 0, leftBefore = 0;
    for (const { doc, d } of usable) {
      const left = Number(d.creditsLeft || 0);
      leftBefore += left;
    }
    for (const { doc, d } of usable) {
      if (remaining <= 0) break;
      const left = Number(d.creditsLeft || 0);
      if (left <= 0) continue;
      const take = Math.min(left, remaining);
      const newLeft = left - take;
      deducted += take;
      remaining -= take;
      tx.update(doc.ref, { creditsLeft: newLeft, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    }
    const leftAfter = Math.max(0, leftBefore - deducted);
    return { deducted, left: leftAfter };
  });
  if (!outcome.deducted) throw new HttpsError('failed-precondition', 'Немає активних запитань для списання.');
  // Надіслати повідомлення користувачу
  try {
    const chatSnap = await db.collection('telegramChats').doc(telegramId).get();
    const chatId = chatSnap.exists ? String(chatSnap.data().chatId || telegramId) : telegramId;
    const token = telegramToken.value().trim();
    const msg = `ℹ️ Списано ${outcome.deducted} ${questionsWord(outcome.deducted)}${reason ? ` (причина: ${reason})` : ''}.\n📊 Залишилось: ${outcome.left} ${questionsWord(outcome.left)}.`;
    await telegramApi('sendMessage', token, { chat_id: chatId, text: msg });
  } catch (e) { console.error('deductQuestions notify failed:', e); }
  console.log(`deductQuestions: tg=${telegramId} deducted=${outcome.deducted} left=${outcome.left}`);
  return { ok: true, deducted: outcome.deducted, left: outcome.left, telegramId };
});

// Фонова звірка кожні 5 хвилин: платежі success без access_grants → створити грант
// (та сама функція активації) і залогувати.
exports.reconcilePayments = onSchedule({ schedule: 'every 5 minutes', secrets: [telegramToken], region: 'europe-west1' }, async () => {
  const db = getDb();
  try {
    const snap = await db.collection('subscriptions').where('status', '==', 'success').limit(100).get();
    for (const doc of snap.docs) {
      try {
        const outcome = await activatePayment(doc.id, { source: 'reconcile' });
        console.log(`Reconcile: payment ${doc.id} -> grant created=${outcome.created}`);
      } catch (e) {
        console.error(`Reconcile failed for payment ${doc.id}:`, e.message);
      }
    }
  } catch (e) {
    console.error('ReconcilePayments failed:', e.message);
  }
});
