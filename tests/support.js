// Спільні заглушки для UI-тестів admin.html: локальний статичний сервер + підміна Firebase SDK, Chart.js і мережі.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CHART_JS = path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js');

// Модулі-заглушки Firebase SDK (ES modules); дані повертає window.__stub(name, payload), що задається в initScript.
const FIREBASE_STUBS = {
  'firebase-app.js': `export const initializeApp=c=>({options:c});`,
  'firebase-auth.js': `export const getAuth=()=>({});export const signInWithEmailAndPassword=async()=>({user:{email:'admin@cab-jurista.local'}});export const signOut=async()=>{};
export const setPersistence=async()=>{};export const browserLocalPersistence={};
export const onAuthStateChanged=(a,cb)=>{if(window.__noAuth){setTimeout(()=>cb(null),0)}else{setTimeout(()=>cb({email:'admin@cab-jurista.local',uid:'u1'}),0)}return()=>{}};`,
  'firebase-firestore.js': `const snap={size:0,docs:[],empty:true,forEach(){}} ;export const getFirestore=()=>({});export const collection=()=>({});export const doc=()=>({});
export const setDoc=async()=>{};export const getDoc=async()=>({exists:()=>false,data:()=>undefined});export const getDocs=async()=>snap;export const deleteDoc=async()=>{};
export const writeBatch=()=>({set(){},delete(){},commit:async()=>{}});`,
  'firebase-functions.js': `const call=(name)=>async(payload)=>({data:await window.__stub(name,payload)});
export const getFunctions=(app,region)=>({region});export const connectFunctionsEmulator=()=>{};
export const httpsCallable=(f,name)=>call(name);export const httpsCallableFromURL=(f,url)=>call(String(url).split('/').pop());`,
  'firebase-storage.js': `export const getStorage=()=>({});export const ref=()=>({});export const uploadBytes=async()=>({});export const getBlob=async()=>new Blob([]);export const deleteObject=async()=>{};`
};

const NOW = Date.now();
// Таблиця відповідей для callable-функцій (мінімально достатня для відмальовування розділів).
const STUB_SCRIPT = `
(() => {
  const NOW = ${NOW};
  window.__calls = [];
  const chat = (id, name, extra) => Object.assign({ telegramId: id, name, username: 'u' + id, phone: null, lastMessageAt: NOW - 60000, lastMessagePreview: 'Привіт', lastSender: 'user', unreadCount: 1, mode: 'ai', botBlockedAt: null, createdAt: NOW - 1e7 }, extra);
  const table = {
    listPayments: () => ({ payments: [{ invoiceId: 'inv1', status: 'success', amount: 24900, createdAt: NOW - 3600000, telegramId: '1', clientName: 'Іван', credits: 10 }] }),
    listTelegramClients: () => ({ clients: [{ id: 'tg_1', telegramId: '1', firstName: 'Іван', username: 'u1', phone: '+380501112233', linkedAt: NOW - 1e7, state: 'ACTIVE', creditsLeftTotal: 3 }] }),
    getCostStats: () => ({ period: { from: '2026-11-01', to: '2026-11-02', group: 'day' },
      summary: { by_purpose: { answer: { calls: 5, costUsd: 0.9, costUah: 37.4 }, memory: { calls: 4, costUsd: 0.0012, costUah: 0.05 }, classification: { calls: 5, costUsd: 0.0005, costUah: 0.02 } }, questions: 5, errors: 0, tokens_in: 1200, tokens_out: 300, cost_usd: 1.01, cost_uah: 42, avg_usd: 0.2, avg_uah: 8.2, photos: 1, vision_usd: 0.01, vision_uah: 0.4 },
      previous: { questions: 4, cost_usd: 0.8, cost_uah: 33, photos: 0, vision_usd: 0, vision_uah: 0 },
      by_model: [{ model: 'openai/gpt-4o', calls: 5, tokens_in: 900, tokens_out: 200, cost_usd: 1, cost_uah: 41.6, avg_usd: 0.2, avg_uah: 8.3, share: 99, photos: 0, vision_cost_usd: 0, vision_cost_uah: 0 }],
      series: [{ bucket: '2026-11-01', questions: 2, cost_usd: 0.4, cost_uah: 16, photos: 0, vision_usd: 0, vision_uah: 0, by_model: { 'openai/gpt-4o': { costUsd: 0.4, costUah: 16 } } }, { bucket: '2026-11-02', questions: 3, cost_usd: 0.61, cost_uah: 25, photos: 1, vision_usd: 0.01, vision_uah: 0.4, by_model: { 'openai/gpt-4o': { costUsd: 0.6, costUah: 24.6 } } }] }),
    listChats: () => ({ chats: [chat('1', 'Іван Тест'), chat('2', 'Марія Друга', { unreadCount: 0 })], nextCursor: null, truncated: false }),
    getChatMessages: p => ({ chat: chat(p.telegramId, 'Іван Тест'), messages: [{ id: 'm1', createdAt: NOW - 60000, updatedAt: NOW - 60000, direction: 'in', sender: 'user', type: 'text', text: 'Привіт', buttons: [], editedAt: null, deletedAt: null, adminEmail: null, meta: {} }], hasMore: false, serverTime: NOW, access: { state: 'ACTIVE', creditsLeftTotal: 3 } }),
    getQuestionStats: () => ({ period: { from: '2026-11-01', to: '2026-11-02', group: 'day', tz: 'Europe/Kyiv' }, summary: { questions: 3, risky: 1, doc_requests: 0 }, topics: [{ topic: 'Сімейне право', count: 2, share: 66.7 }, { topic: 'Трудове право', count: 1, share: 33.3 }] }),
    listQuestions: () => ({ items: [{ id: '1_a', createdAt: NOW - 3600000, telegramId: '1', topic: 'Сімейне право', subtopic: 'аліменти', intent: 'питання про права', complexity: 'проста', summaryMasked: 'Питання про аліменти', answerLength: 100, costUsd: 0.001, model: 'openai/gpt-4o', flags: [] }], next: null }),
    getTelegramAiSupportStatus: () => ({ supportRouterEnabled: false, supportModel: 'openai/gpt-4o-mini', supportDailyLimit: 30, supportMaxOutputTokens: 500, memoryEnabled: true, memoryModel: 'openai/gpt-4.1-nano', maxMemoryChars: 1800, memoryRetentionDays: 200, prompt: { found: true, chars: 2000, hash: 'abc123', ready: true } }),
    saveTelegramAiSettings: () => ({ ok: true }),
    getClientMemory: p => window.__memoryStub || { enabled: true, exists: true, version: 3, updatedAt: NOW - 3600000, lastQuestionAt: NOW - 3600000, summary: 'Клієнт має трудовий спір', cases: [{ id: 'c1', title: 'Звільнення <b>x</b>', topic: 'Трудове право', status: 'open', firstAt: '2026-11-01', lastAt: '2026-11-20', facts: [{ text: 'Звільнили 5 травня <img src=x onerror=window.__xss=1>', date: '2026-11-01', src: 'client' }, { text: 'Роботодавець — ТОВ', date: '', src: 'bot' }], conclusions: [{ text: 'ст. 117 КЗпП', date: '2026-11-02' }], deadlines: [{ what: 'Позов до суду', date: '2026-12-15' }], documents: [{ type: 'Наказ', gist: 'про звільнення' }], openQuestions: ['Чи була компенсація?'] }] },
    clearClientMemory: () => ({ ok: true, cleared: true }),
    backfillQuestionInsights: () => ({ ok: true, scanned: 0, processed: 0, skipped: 0, failed: 0, more: false })
  };
  window.__stub = async (name, payload) => {
    window.__calls.push({ name, t: Date.now(), payload: JSON.parse(JSON.stringify(payload || {})) });
    const fn = table[name];
    return fn ? fn(payload || {}) : {};
  };
})();`;

// Інструментування таймерів: усі активні setInterval/setTimeout відстежуються, щоб перевіряти, що прихований розділ не опитується.
const TIMER_SCRIPT = `
(() => {
  window.__timers = new Map();
  const si = window.setInterval.bind(window), ci = window.clearInterval.bind(window), st = window.setTimeout.bind(window), ct = window.clearTimeout.bind(window);
  window.setInterval = (fn, ms, ...a) => { const id = si(fn, ms, ...a); window.__timers.set(id, { kind: 'interval', ms }); return id; };
  window.clearInterval = id => { window.__timers.delete(id); return ci(id); };
  window.setTimeout = (fn, ms, ...a) => { const id = st((...x) => { window.__timers.delete(id); return fn(...x); }, ms, ...a); if ((ms || 0) >= 1000) window.__timers.set(id, { kind: 'timeout', ms }); return id; };
  window.clearTimeout = id => { window.__timers.delete(id); return ct(id); };
})();`;

async function installStubs(page, opts = {}) {
  await page.addInitScript(STUB_SCRIPT);
  await page.addInitScript(TIMER_SCRIPT);
  if (opts.noAuth) await page.addInitScript('window.__noAuth = true;');
  await page.route('https://www.gstatic.com/firebasejs/**', route => {
    const file = route.request().url().split('/').pop().split('?')[0];
    const body = FIREBASE_STUBS[file];
    return body ? route.fulfill({ contentType: 'text/javascript', body }) : route.fulfill({ status: 404, body: '' });
  });
  await page.route('https://cdn.jsdelivr.net/npm/chart.js**', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(CHART_JS, 'utf8') }));
  await page.route('https://cdnjs.cloudflare.com/**', route => route.fulfill({ contentType: 'text/javascript', body: 'window.html2pdf=function(){return{}};' }));
  await page.route('https://openrouter.ai/**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ status: 204, body: '' }));
}

module.exports = { installStubs, ROOT };
