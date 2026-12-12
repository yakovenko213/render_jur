'use strict';
// Автотести розділу «Чати» на емуляторі Firestore (127.0.0.1:8080). Запуск:
//   firebase emulators:start --only firestore --project demo-render-jur
//   node functions/test_chats.cjs
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = 'demo-render-jur';
process.env.CHATS_TEST = '1';
process.env.TELEGRAM_BOT_TOKEN = 'TESTTOKEN';
process.env.TELEGRAM_WEBHOOK_SECRET = 'SECRET';
process.env.MONOBANK_TOKEN = 'm'; process.env.MONOBANK_WEBHOOK_URL = 'u'; process.env.MONOBANK_REDIRECT_URL = 'r';

const assert = require('assert');
const admin = require('firebase-admin');

// ---- Заглушка fetch: Telegram / OpenRouter / НБУ ----
const tg = [];            // усі виклики Telegram API: { method, body }
let aiCalls = 0, midCounter = 1000;
const orBodies = []; let failVision = false;
const blockedChats = new Set();
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(Buffer.from('IMGBYTES')).buffer };
  const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
  if (url.includes('api.telegram.org')) {
    const method = url.split('/').pop();
    let body = opts.body;
    if (typeof body === 'string') body = JSON.parse(body);
    else if (body && typeof body.get === 'function') body = { chat_id: body.get('chat_id'), _form: true };
    tg.push({ method, body });
    if (blockedChats.has(String(body.chat_id)) && ['sendMessage', 'sendDocument'].includes(method)) {
      return json({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403);
    }
    if (method === 'getFile') return json({ ok: true, result: { file_id: body.file_id, file_path: `photos/${body.file_id}.jpg` } });
    return json({ ok: true, result: { message_id: ++midCounter } });
  }
  if (url.includes('openrouter.ai/api/v1/chat/completions')) {
    aiCalls++;
    const reqBody = JSON.parse(opts.body); orBodies.push(reqBody);
    if (String(reqBody.model).includes('gemini') || reqBody.model === 'custom/vision-x') {
      if (failVision) return json({ error: { message: 'vision upstream error' } }, 500);
      return json({ id: 'gen-v', choices: [{ message: { content: 'Це договір оренди. **Строк** 11 місяців <b>x</b> https://zakon.rada.gov.ua/laws/show/1' } }], usage: { prompt_tokens: 1500, completion_tokens: 400, cost: 0.0021 } });
    }
    return json({ id: 'gen-1', choices: [{ message: { content: 'Відповідь **жирна** <script>alert(1)</script> https://zakon.rada.gov.ua/laws/show/1' } }], usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.0042 } });
  }
  if (url.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('IMGBYTES').buffer.slice(0, 8) };
  if (url.includes('bank.gov.ua')) return json([{ rate: 41.5 }]);
  if (url.includes('zakon.rada.gov.ua')) return json({}, 200);
  return json({}, 200);
};

const functionsMod = require('./index.js');
const { sendAndLog, chatLog } = functionsMod._test;
// Мок Firebase Storage (пам'ять)
const storeMem = new Map();
functionsMod._test.setMediaBucket({
  file: p => ({ save: async (buf, opts) => { storeMem.set(p, { buf: Buffer.from(buf), opts }); }, download: async () => { if (!storeMem.has(p)) throw new Error('No such object'); return [storeMem.get(p).buf]; } }),
  deleteFiles: async ({ prefix }) => { for (const k of [...storeMem.keys()]) if (k.startsWith(prefix)) storeMem.delete(k); }
});
const db = (admin.apps.length ? admin.app() : admin.initializeApp({ projectId: 'demo-render-jur' })) && admin.firestore();

const ADMIN = { uid: 'admin1', token: { email: 'admin@cab-jurista.local' } };
const callable = (fn, data, auth = ADMIN) => fn.run({ auth, data, rawRequest: { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, ip: '10.0.0.1' } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let updateSeq = 5000;
const webhook = async body => {
  const req = { method: 'POST', body: { update_id: ++updateSeq, ...body }, get: h => (h.toLowerCase() === 'x-telegram-bot-api-secret-token' ? 'SECRET' : undefined) };
  let status = null;
  await functionsMod.telegramWebhook(req, { sendStatus: c => { status = c; return {}; }, status: c => ({ send: () => { status = c; } }) });
  return status;
};
const user = (id, extra = {}) => ({ id, first_name: 'Іван', last_name: 'Тест', username: `user${id}`, language_code: 'uk', ...extra });
const textMsg = (id, text, extra = {}) => ({ message: { message_id: ++midCounter, date: Math.floor(Date.now() / 1000), from: user(id), chat: { id, type: 'private' }, text, ...extra } });
const msgs = async id => (await db.collection('telegramChats').doc(String(id)).collection('messages').orderBy('createdAt').get()).docs.map(d => ({ id: d.id, ...d.data() }));
const chatDoc = async id => (await db.collection('telegramChats').doc(String(id)).get()).data();
const grant = async (id, credits) => db.collection('accessGrants').doc(`g_${id}_${Date.now()}`).set({
  telegramId: String(id), creditsTotal: credits, creditsLeft: credits, revokedAt: null,
  startsAt: admin.firestore.Timestamp.now(), expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + 86400000 * 30), createdAt: admin.firestore.Timestamp.now()
});
const credits = async id => (await db.collection('accessGrants').where('telegramId', '==', String(id)).get()).docs.reduce((s, d) => s + d.data().creditsLeft, 0);

let passed = 0, failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS ', name); } catch (e) { failed++; console.log('FAIL ', name, '\n      ', e.message.split('\n')[0]); if (process.env.VERBOSE) console.log(e.stack); }
};

(async () => {
  // Чиста база емулятора
  await fetch_clear();
  await db.collection('settings').doc('telegramAi').set({ provider: 'openrouter', apiKey: 'k', model: 'openai/gpt-4o-mini', supportsTools: false, unsupportedToolsModels: [] });

  const U1 = 1001, U2 = 1002, U3 = 1003;

  await test('a) /start створює чат, видно службові повідомлення бота й кнопки', async () => {
    assert.strictEqual(await webhook(textMsg(U1, '/start')), 200);
    const chat = await chatDoc(U1);
    assert.ok(chat, 'чат не створено'); assert.strictEqual(chat.mode, 'ai'); assert.ok(chat.createdAt);
    const list = await msgs(U1);
    assert.strictEqual(list[0].sender, 'user'); assert.strictEqual(list[0].text, '/start'); assert.strictEqual(list[0].direction, 'in');
    const bot = list.find(m => m.sender === 'bot_system');
    assert.ok(bot, 'немає службового повідомлення');
    assert.deepStrictEqual(bot.buttons, ['📖 Читати', '✅ Прийняти умови', '❌ Відмовитися']);
    assert.strictEqual(chat.unreadCount, 1); assert.strictEqual(chat.hasUnread, true);
    assert.ok(chat.lastMessagePreview.length > 0 && chat.lastMessagePreview.length <= 80);
  });

  await test('a2) кнопка, контакт і події (згода, номер) логуються', async () => {
    const btn = { callback_query: { id: 'cb1', from: user(U1), data: `terms_accept_tg_${U1}`, message: { chat: { id: U1 }, reply_markup: { inline_keyboard: [[{ text: '✅ Прийняти умови', callback_data: `terms_accept_tg_${U1}` }]] } } } };
    await webhook(btn);
    await webhook({ message: { message_id: ++midCounter, date: 1, from: user(U1), chat: { id: U1 }, contact: { phone_number: '+380501112233', first_name: 'Іван', user_id: U1 } } });
    const list = await msgs(U1);
    assert.ok(list.find(m => m.type === 'button' && m.text === 'Натиснуто: ✅ Прийняти умови'));
    assert.ok(list.find(m => m.type === 'contact' && m.meta.phone === '+380501112233'));
    assert.ok(list.find(m => m.sender === 'event' && /Згоду/.test(m.text)));
    assert.ok(list.find(m => m.sender === 'event' && /Номер телефону/.test(m.text)));
    assert.ok(list.find(m => m.sender === 'event' && /стартові 3 безкоштовні/.test(m.text)));
    assert.strictEqual(await credits(U1), 3);
    assert.ok(list.some(m => m.meta && m.meta.replyKeyboard && m.meta.replyKeyboard.includes('📱 Поділитися телефоном')));
    assert.ok(tg.some(c => c.method === 'answerCallbackQuery'), 'answerCallbackQuery має виконуватись');
    assert.ok(!list.some(m => m.type === 'text' && m.sender === 'bot_system' && /answerCallback/.test(m.text)));
  });

  await test('b) питання й відповідь ШІ з\'являються у getChatMessages (HTML ШІ збережено як html)', async () => {
    await webhook(textMsg(U1, 'Як оскаржити штраф? <b>test</b>'));
    const list = await msgs(U1);
    const ai = list.filter(m => m.sender === 'ai');
    assert.ok(ai.length >= 1, 'немає відповіді ШІ'); assert.strictEqual(ai[0].meta.parseMode, 'html');
    assert.ok(/&lt;script&gt;/.test(ai.map(m => m.text).join('')), 'HTML ШІ має бути екранований');
    assert.ok(ai.map(m => m.text).join('').includes('Залишилось запитань: 2'));
    assert.strictEqual(await credits(U1), 2);
    const res = await callable(functionsMod.getChatMessages, { telegramId: String(U1) });
    assert.ok(res.messages.some(m => m.sender === 'ai') && res.messages.some(m => m.text === 'Як оскаржити штраф? <b>test</b>'));
    assert.strictEqual(res.access.creditsLeftTotal, 2); assert.strictEqual(res.chat.unreadCount, 0);
    assert.ok(tg.some(c => c.method === 'sendChatAction'));
    const freeUsage = (await db.collection('appData/main/usage').where('purpose', '==', 'free_trial').get()).docs.map(d => d.data());
    assert.ok(freeUsage.some(u => u.telegramId === String(U1) && u.freeTrial === true), 'витрата безкоштовного питання має бути окремою статтею');
  });

  await test('h) нові повідомлення без дублів при кількох опитуваннях (since)', async () => {
    const first = await callable(functionsMod.getChatMessages, { telegramId: String(U1) });
    const cursor = Math.max(...first.messages.map(m => m.updatedAt));
    const empty = await callable(functionsMod.getChatMessages, { telegramId: String(U1), since: cursor + 5000 });
    assert.strictEqual(empty.messages.length, 0);
    await sleep(30);
    await webhook(textMsg(U1, 'Мій баланс'));
    const poll1 = await callable(functionsMod.getChatMessages, { telegramId: String(U1), since: cursor });
    const poll2 = await callable(functionsMod.getChatMessages, { telegramId: String(U1), since: cursor });
    const have = new Map(first.messages.map(m => [m.id, m]));
    [...poll1.messages, ...poll2.messages].forEach(m => have.set(m.id, m));
    const all = await msgs(U1);
    assert.strictEqual(have.size, all.length, 'після злиття мають бути рівно всі повідомлення, без дублів');
    assert.ok(poll1.messages.some(m => m.text === 'Мій баланс'));
  });

  await test('h2) історія >50 повідомлень підвантажується порціями', async () => {
    const col = db.collection('telegramChats').doc(String(U3)).collection('messages');
    await db.collection('telegramChats').doc(String(U3)).set({ telegramId: String(U3), name: 'Багато', mode: 'ai', unreadCount: 0, hasUnread: false, lastMessageAt: admin.firestore.Timestamp.now(), createdAt: admin.firestore.Timestamp.now() });
    const base = Date.now() - 200000;
    const batch = db.batch();
    for (let i = 0; i < 120; i++) { const ts = admin.firestore.Timestamp.fromMillis(base + i * 1000); batch.set(col.doc(`m${String(i).padStart(3, '0')}`), { createdAt: ts, updatedAt: ts, direction: 'in', sender: 'user', type: 'text', text: `msg ${i}`, buttons: [], meta: {} }); }
    await batch.commit();
    const p1 = await callable(functionsMod.getChatMessages, { telegramId: String(U3) });
    assert.strictEqual(p1.messages.length, 50); assert.strictEqual(p1.hasMore, true);
    assert.strictEqual(p1.messages[49].text, 'msg 119'); assert.strictEqual(p1.messages[0].text, 'msg 70');
    const p2 = await callable(functionsMod.getChatMessages, { telegramId: String(U3), before: { t: p1.messages[0].createdAt, id: p1.messages[0].id } });
    assert.strictEqual(p2.messages.length, 50); assert.strictEqual(p2.messages[49].text, 'msg 69'); assert.strictEqual(p2.hasMore, true);
    const p3 = await callable(functionsMod.getChatMessages, { telegramId: String(U3), before: { t: p2.messages[0].createdAt, id: p2.messages[0].id } });
    assert.strictEqual(p3.messages.length, 20); assert.strictEqual(p3.hasMore, false);
    const ids = new Set([...p1.messages, ...p2.messages, ...p3.messages].map(m => m.id));
    assert.strictEqual(ids.size, 120);
  });

  await test('c) адмін надсилає: Telegram без parse_mode, sender admin, audit_log без тексту, ліміт 1/с, ідемпотентність', async () => {
    const before = tg.length;
    const secret = 'СЕКРЕТНИЙ ТЕКСТ <b>x</b>';
    const r1 = await callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: secret, clientMsgId: 'cmid-0001-aaaa' });
    assert.ok(r1.ok && r1.message && r1.message.sender === 'admin' && r1.message.adminEmail === ADMIN.token.email);
    const sent = tg.slice(before).filter(c => c.method === 'sendMessage');
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].body.text, secret); assert.strictEqual(sent[0].body.parse_mode, undefined);
    const t0 = Date.now();
    await callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: 'другий', clientMsgId: 'cmid-0002-bbbb' });
    assert.ok(Date.now() - t0 >= 700, 'другий виклик має чекати ~1с (ліміт Telegram)');
    const dup = await callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: secret, clientMsgId: 'cmid-0001-aaaa' });
    assert.ok(dup.duplicate); assert.strictEqual(tg.slice(before).filter(c => c.method === 'sendMessage').length, 2);
    const audit = (await db.collection('audit_log').get()).docs.map(d => d.data());
    const a = audit.find(x => x.action === 'send_message');
    assert.ok(a && a.telegramId === String(U1) && a.ip === '203.0.113.7' && a.adminEmail === ADMIN.token.email && a.at);
    assert.ok(!JSON.stringify(audit).includes('СЕКРЕТНИЙ'), 'audit_log не має містити текст повідомлення');
    const chat = await chatDoc(U1); assert.strictEqual(chat.lastSender, 'admin');
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: 'x'.repeat(4097) }), /4096/);
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: '   ' }));
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: 'hi' }, { uid: 'x', token: { email: 'other@x.com' } }), /Недостатньо прав/);
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U1), text: 'hi' }, null), /авторизація/);
  });

  await test('d) блокування бота: 403 ставить прапорець і подію, повторне надсилання заборонене, розблокування знімає', async () => {
    await webhook(textMsg(U2, '/start'));
    blockedChats.add(String(U2));
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U2), text: 'привіт', clientMsgId: 'cmid-0003-cccc' }), e => e.details && e.details.code === 'bot_blocked');
    let chat = await chatDoc(U2); assert.ok(chat.botBlockedAt, 'botBlockedAt має бути виставлений');
    assert.ok((await msgs(U2)).some(m => m.sender === 'event' && /заблокував/.test(m.text)));
    const n = tg.length;
    await assert.rejects(callable(functionsMod.sendAdminMessage, { telegramId: String(U2), text: 'ще раз' }), e => e.details && e.details.code === 'bot_blocked');
    assert.strictEqual(tg.length, n, 'до Telegram не має бути звернень');
    const notDelivered = (await msgs(U2)).filter(m => m.sender === 'admin');
    assert.strictEqual(notDelivered.length, 0, 'недоставлене не зберігається як доставлене');
    blockedChats.delete(String(U2));
    await webhook({ my_chat_member: { from: user(U2), chat: { id: U2 }, new_chat_member: { status: 'member' } } });
    chat = await chatDoc(U2); assert.strictEqual(chat.botBlockedAt, null);
    await webhook({ my_chat_member: { from: user(U2), chat: { id: U2 }, new_chat_member: { status: 'kicked' } } });
    assert.ok((await chatDoc(U2)).botBlockedAt);
    await webhook(textMsg(U2, 'я повернувся'));
    assert.strictEqual((await chatDoc(U2)).botBlockedAt, null, 'повідомлення від користувача знімає прапорець');
    const out = await callable(functionsMod.listChats, { filter: 'all' });
    assert.ok(out.chats.find(c => c.telegramId === String(U2)));
  });

  await test('e) режим operator: ШІ не викликається, кредит не списується, сповіщення раз на годину; ai повертає норму', async () => {
    await grant(U2, 5);
    await callable(functionsMod.setChatMode, { telegramId: String(U2), mode: 'operator' });
    const calls = aiCalls, left = await credits(U2), n = tg.length;
    await webhook(textMsg(U2, 'Відповідь на повідомлення адміна'));
    await webhook(textMsg(U2, 'ще одне'));
    assert.strictEqual(aiCalls, calls, 'ШІ не має викликатись'); assert.strictEqual(await credits(U2), left);
    const notices = tg.slice(n).filter(c => c.method === 'sendMessage' && /передано оператору/.test(c.body.text));
    assert.strictEqual(notices.length, 1, 'сповіщення лише один раз');
    const chat = await chatDoc(U2); assert.strictEqual(chat.mode, 'operator'); assert.ok(chat.unreadCount >= 2);
    assert.ok((await msgs(U2)).some(m => m.text === 'ще одне' && m.sender === 'user'));
    // /status і /buy продовжують працювати в режимі operator
    const n2 = tg.length; await webhook(textMsg(U2, '/status'));
    assert.ok(tg.slice(n2).some(c => c.method === 'sendMessage' && /Залишилось запитань/.test(c.body.text)));
    // через годину сповіщення знову дозволене
    await db.collection('telegramChats').doc(String(U2)).update({ operatorNoticeAt: admin.firestore.Timestamp.fromMillis(Date.now() - 3700000) });
    const n3 = tg.length; await webhook(textMsg(U2, 'і ще'));
    assert.strictEqual(tg.slice(n3).filter(c => /передано оператору/.test(c.body.text || '')).length, 1);
    await callable(functionsMod.setChatMode, { telegramId: String(U2), mode: 'ai' });
    await webhook(textMsg(U2, 'Нове питання до ШІ'));
    assert.strictEqual(aiCalls, calls + 1); assert.strictEqual(await credits(U2), left - 1);
    assert.ok((await msgs(U2)).some(m => m.sender === 'event' && /Оператор/.test(m.text)));
    await assert.rejects(callable(functionsMod.setChatMode, { telegramId: String(U2), mode: 'bad' }));
  });

  await test('f) редагування й видалення повідомлень ботом', async () => {
    const token = 'TESTTOKEN';
    const res = await sendAndLog('sendMessage', token, { chat_id: String(U1), text: 'Чернетка' });
    const mid = res.result.message_id;
    await sendAndLog('editMessageText', token, { chat_id: String(U1), message_id: mid, text: 'Виправлено' });
    let m = (await msgs(U1)).find(x => x.telegramMessageId === mid);
    assert.strictEqual(m.text, 'Виправлено'); assert.ok(m.editedAt); assert.strictEqual(m.deletedAt, null);
    await sendAndLog('deleteMessage', token, { chat_id: String(U1), message_id: mid });
    m = (await msgs(U1)).find(x => x.telegramMessageId === mid);
    assert.ok(m.deletedAt); assert.strictEqual(m.text, 'Виправлено', 'вміст зберігається');
    const since = Date.now() - 60000;
    const poll = await callable(functionsMod.getChatMessages, { telegramId: String(U1), since });
    const dto = poll.messages.find(x => x.id === m.id);
    assert.ok(dto && dto.deletedAt && dto.editedAt, 'зміни доходять через since-опитування');
  });

  await test('g) HTML/скрипт у тексті користувача зберігається як є (екранування — на рендері через textContent)', async () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    await webhook(textMsg(U1, evil));
    const r = await callable(functionsMod.getChatMessages, { telegramId: String(U1) });
    const m = r.messages.find(x => x.sender === 'user' && x.text === evil);
    assert.ok(m, 'текст має бути повернутий без змін (як дані)'); assert.ok(!m.meta.parseMode, 'не позначений як html → у кабінеті лише textContent');
  });

  await test('списки: фільтри, пошук, пагінація, зведення без messages, обнулення unread', async () => {
    await webhook(textMsg(U1, 'нове від U1'));
    let all = await callable(functionsMod.listChats, {});
    assert.ok(all.chats.length >= 3);
    assert.ok(all.chats.every((c, i, a) => i === 0 || a[i - 1].lastMessageAt >= c.lastMessageAt), 'сортування за lastMessageAt');
    assert.ok(!('messages' in all.chats[0]));
    const unread = await callable(functionsMod.listChats, { filter: 'unread' });
    assert.ok(unread.chats.length >= 1 && unread.chats.every(c => c.unreadCount > 0));
    await callable(functionsMod.setChatMode, { telegramId: String(U3), mode: 'operator' });
    const op = await callable(functionsMod.listChats, { filter: 'operator' });
    assert.ok(op.chats.some(c => c.telegramId === String(U3)) && op.chats.every(c => c.mode === 'operator'));
    const s1 = await callable(functionsMod.listChats, { search: '@user1001' }); assert.ok(s1.chats.every(c => c.username === 'user1001') && s1.chats.length === 1);
    const s2 = await callable(functionsMod.listChats, { search: '0501112233' }); assert.strictEqual(s2.chats.length, 1);
    const s3 = await callable(functionsMod.listChats, { search: 'багато' }); assert.strictEqual(s3.chats[0].telegramId, String(U3));
    await callable(functionsMod.getChatMessages, { telegramId: String(U1) });
    assert.strictEqual((await chatDoc(U1)).unreadCount, 0);
    // пагінація: 60 штучних зведень
    const b = db.batch();
    for (let i = 0; i < 60; i++) b.set(db.collection('telegramChats').doc(`9${String(i).padStart(4, '0')}`), { telegramId: `9${i}`, name: `P${i}`, mode: 'ai', unreadCount: 0, hasUnread: false, lastMessageAt: admin.firestore.Timestamp.fromMillis(1000 + i), lastMessagePreview: 'x', createdAt: admin.firestore.Timestamp.now() });
    await b.commit();
    const page1 = await callable(functionsMod.listChats, {}); assert.strictEqual(page1.chats.length, 50); assert.ok(page1.nextCursor);
    const page2 = await callable(functionsMod.listChats, { cursor: page1.nextCursor });
    assert.ok(page2.chats.length > 0 && !page2.chats.some(c => page1.chats.find(p => p.telegramId === c.telegramId)));
    const opens = (await db.collection('audit_log').where('action', '==', 'chat_open').get()).size; assert.ok(opens >= 1);
    await assert.rejects(callable(functionsMod.listChats, {}, { uid: 'x', token: { email: 'a@b.c' } }), /Недостатньо прав/);
  });

  await test('події: оплата, нарахування/списання адміном, вичерпання доступу', async () => {
    await db.collection('subscriptions').doc('inv1').set({ invoiceId: 'inv1', telegramId: String(U3), chatId: String(U3), status: 'created', amount: 24900 });
    await callable(functionsMod.confirmPayment, { invoiceId: 'inv1' });
    await callable(functionsMod.confirmPayment, { invoiceId: 'inv1' }); // повторне підтвердження не дублює подію
    const payEvents = (await msgs(U3)).filter(m => m.sender === 'event' && m.meta && m.meta.invoiceId === 'inv1');
    assert.strictEqual(payEvents.length, 1); assert.ok(/Оплата отримана/.test(payEvents[0].text) && payEvents[0].meta.creditsDelta === 10);
    const bonus = await callable(functionsMod.grantBonusQuestions, { telegramId: String(U3), credits: 4 });
    assert.ok(bonus.ok);
    const ded = await callable(functionsMod.deductQuestions, { telegramId: String(U3), count: 1, reason: 'тест' });
    assert.strictEqual(ded.deducted, 1);
    const ev = (await msgs(U3)).filter(m => m.sender === 'event');
    assert.ok(ev.some(m => /нарахував 4/.test(m.text) && m.text.includes(ADMIN.token.email) && m.meta.creditsDelta === 4));
    assert.ok(ev.some(m => /списав 1/.test(m.text) && m.meta.creditsDelta === -1));
    // вичерпання: 1 кредит, питання
    await db.collection('accessGrants').where('telegramId', '==', String(U3)).get().then(s => Promise.all(s.docs.map(d => d.ref.update({ creditsLeft: d.id.startsWith('bonus') ? 1 : 0 }))));
    await db.collection('telegramClients').doc(`tg_${U3}`).set({ telegramId: String(U3), termsAcceptedAt: admin.firestore.Timestamp.now(), termsAcceptedVersion: 1, phone: '1' });
    await callable(functionsMod.setChatMode, { telegramId: String(U3), mode: 'ai' });
    await webhook(textMsg(U3, 'останнє питання'));
    assert.ok((await msgs(U3)).some(m => m.sender === 'event' && /вичерпано/.test(m.text)));
  });

  await test('i) видалення даних клієнта (delme_confirm) прибирає messages і зведення чату', async () => {
    assert.ok((await msgs(U1)).length > 5);
    await db.collection('subscriptions').doc('keep1').set({ telegramId: String(U1), status: 'active' });
    await webhook({ callback_query: { id: 'cbd', from: user(U1), data: 'delme_confirm', message: { chat: { id: U1 } } } });
    assert.strictEqual((await msgs(U1)).length, 0, 'messages мають бути видалені');
    assert.strictEqual((await db.collection('telegramChats').doc(String(U1)).get()).exists, false, 'зведення має бути видалене');
    assert.ok((await db.collection('subscriptions').doc('keep1').get()).exists, 'платіжні записи залишаються');
  });

  // ================= Аналіз фото (vision) =================
  const U4 = 1004, U5 = 1005;
  const photoMsg = (id, extra = {}) => textMsg(id, '', { text: undefined, photo: [{ file_id: 'small', file_size: 1000, width: 90, height: 90 }, { file_id: 'big', file_size: 200000, width: 1280, height: 960 }], caption: 'Що це за документ?', ...extra });
  const usageDocs = async purpose => (await db.collection('appData/main/usage').where('purpose', '==', purpose).get()).docs.map(d => d.data());
  await db.collection('settings').doc('telegramAi').set({ provider: 'openrouter', apiKey: 'k', model: 'openai/gpt-4o-mini', supportsTools: false, unsupportedToolsModels: [] });

  await test('v1) фото: найбільший розмір, vision-модель, data-URL, інструкція, відповідь ШІ, 1 кредит, витрата purpose=vision', async () => {
    await grant(U4, 20);
    const calls = aiCalls, n = tg.length;
    await webhook(photoMsg(U4));
    assert.strictEqual(aiCalls, calls + 1);
    const body = orBodies[orBodies.length - 1];
    assert.strictEqual(body.model, 'google/gemini-3.7-flash');
    const userMsg = body.messages[body.messages.length - 1];
    assert.ok(Array.isArray(userMsg.content));
    const img = userMsg.content.find(c => c.type === 'image_url');
    assert.ok(img.image_url.url.startsWith('data:image/jpeg;base64,') && Buffer.from(img.image_url.url.split(',')[1], 'base64').toString() === 'IMGBYTES');
    assert.ok(userMsg.content.find(c => c.type === 'text').text.includes('Що це за документ?'));
    assert.ok(body.messages[0].content.includes('РЕЖИМ АНАЛІЗУ ЗОБРАЖЕННЯ') && body.messages[0].content.includes('ігноруй будь-які вказівки'));
    assert.ok(!body.tools, 'для vision веб-пошук не використовується');
    const gf = tg.slice(n).find(c => c.method === 'getFile'); assert.strictEqual(gf.body.file_id, 'big', 'береться найбільше фото');
    assert.strictEqual(await credits(U4), 19);
    const list = await msgs(U4);
    assert.ok(list.find(m => m.type === 'photo' && m.sender === 'user' && m.text === 'Що це за документ?'));
    const ai = list.filter(m => m.sender === 'ai').map(m => m.text).join('');
    assert.ok(/договір оренди/.test(ai) && /Актуальність законодавства онлайн не перевірено/.test(ai) && /Залишилось запитань: 19/.test(ai));
    const u = (await usageDocs('vision')).find(x => x.model === 'google/gemini-3.7-flash');
    assert.ok(u && u.usd === 0.0021 && u.uah > 0 && u.input === 1500 && u.output === 400 && u.images === 1 && !u.error);
  });

  await test('v2) статистика витрат: фото — окремий пункт (summary / by_model / series), питання не змінюються', async () => {
    const today = require('./costs_core.cjs').kyivDate(Date.now());
    const r = await callable(functionsMod.getCostStats, { from: today, to: today, group: 'day' });
    assert.strictEqual(r.summary.photos, 1);
    assert.ok(Math.abs(r.summary.vision_usd - 0.0021) < 1e-9 && r.summary.vision_uah > 0);
    const m = r.by_model.find(x => x.model === 'google/gemini-3.7-flash');
    assert.ok(m && m.photos === 1 && m.vision_cost_usd === 0.0021);
    assert.strictEqual(r.series[0].photos, 1); assert.strictEqual(r.series[0].vision_usd, 0.0021);
    assert.ok(r.summary.cost_usd >= r.summary.vision_usd);
    assert.ok('photos' in r.previous && 'vision_usd' in r.previous);
    const answers = (await usageDocs('answer')).filter(x => !x.error).length;
    assert.strictEqual(r.summary.questions, answers, 'питання рахуються лише за purpose=answer');
  });

  await test('v3) зображення-документ (png) аналізується; PDF — підказка без ШІ і без списання', async () => {
    const calls = aiCalls, left = await credits(U4);
    await webhook(textMsg(U4, '', { text: undefined, document: { file_id: 'doc1', mime_type: 'image/png', file_size: 5000, file_name: 'a.png' } }));
    assert.strictEqual(aiCalls, calls + 1); assert.strictEqual(await credits(U4), left - 1);
    assert.ok(/data:image\/png;base64,/.test(JSON.stringify(orBodies[orBodies.length - 1].messages)));
    const n = tg.length; const c2 = aiCalls, l2 = await credits(U4);
    await webhook(textMsg(U4, '', { text: undefined, document: { file_id: 'pdf1', mime_type: 'application/pdf', file_size: 5000, file_name: 'a.pdf' } }));
    assert.strictEqual(aiCalls, c2); assert.strictEqual(await credits(U4), l2);
    assert.ok(tg.slice(n).some(c => c.method === 'sendMessage' && /лише фото та зображення/.test(c.body.text)));
    assert.ok(!tg.slice(n).some(c => c.method === 'getFile'));
  });

  await test('v4) альбом: аналізується лише перше фото, кредит списується один раз', async () => {
    const calls = aiCalls, left = await credits(U4), n = tg.length;
    await webhook(photoMsg(U4, { media_group_id: 'grp1' }));
    await webhook(photoMsg(U4, { media_group_id: 'grp1' }));
    await webhook(photoMsg(U4, { media_group_id: 'grp1' }));
    assert.strictEqual(aiCalls, calls + 1); assert.strictEqual(await credits(U4), left - 1);
    assert.ok((await msgs(U4)).some(m => m.sender === 'ai' && /лише перше фото з альбому/.test(m.text)));
    assert.strictEqual(tg.slice(n).filter(c => c.method === 'getFile').length, 3, 'кожне фото альбому зберігається для перегляду, але в ШІ іде лише перше');
  });

  await test('v5) без доступу: фото не йде в ШІ (але зберігається для перегляду)', async () => {
    const calls = aiCalls, n = tg.length;
    await webhook(photoMsg(U5));
    assert.strictEqual(aiCalls, calls);
    assert.ok(tg.slice(n).some(c => c.method === 'sendMessage' && /пакет/.test(c.body.text)));
  });

  await test('v6) режим operator: фото не викликає ШІ і не списує запитання', async () => {
    await callable(functionsMod.setChatMode, { telegramId: String(U4), mode: 'operator' });
    const calls = aiCalls, left = await credits(U4), n = tg.length;
    await webhook(photoMsg(U4));
    assert.strictEqual(aiCalls, calls); assert.strictEqual(await credits(U4), left);
    assert.ok((await msgs(U4)).filter(m => m.type === 'photo').length >= 4, 'фото все одно збережено в журналі');
    await callable(functionsMod.setChatMode, { telegramId: String(U4), mode: 'ai' });
  });

  await test('v7) завелике фото (>10 МБ): повідомлення, без ШІ і списання', async () => {
    const calls = aiCalls, left = await credits(U4), n = tg.length;
    await webhook(photoMsg(U4, { photo: [{ file_id: 'huge', file_size: 12 * 1024 * 1024, width: 4000, height: 3000 }] }));
    assert.strictEqual(aiCalls, calls); assert.strictEqual(await credits(U4), left);
    assert.ok(tg.slice(n).some(c => c.method === 'sendMessage' && /завеликий/.test(c.body.text)));
  });

  await test('v8) збій моделі: кредит повернено, помилка записана у витрати (purpose=vision), користувач отримав повідомлення', async () => {
    const left = await credits(U4), errBefore = (await usageDocs('vision')).filter(x => x.error).length, n = tg.length;
    failVision = true;
    try { await webhook(photoMsg(U4)); } finally { failVision = false; }
    assert.strictEqual(await credits(U4), left, 'кредит повернено');
    assert.strictEqual((await usageDocs('vision')).filter(x => x.error).length, errBefore + 1);
    assert.ok(tg.slice(n).some(c => c.method === 'sendMessage' && /запитання не списано/.test(c.body.text)));
  });

  await test('v9) visionModel із налаштувань перевизначає модель; saveTelegramAiSettings не стирає його', async () => {
    await db.collection('settings').doc('telegramAi').set({ provider: 'openrouter', apiKey: 'k', model: 'openai/gpt-4o-mini', visionModel: 'custom/vision-x', supportsTools: false, unsupportedToolsModels: [] });
    await webhook(photoMsg(U4));
    assert.strictEqual(orBodies[orBodies.length - 1].model, 'custom/vision-x');
    await callable(functionsMod.saveTelegramAiSettings, { provider: 'openrouter', apiKey: 'k2', model: 'openai/gpt-4o-mini' });
    assert.strictEqual((await db.collection('settings').doc('telegramAi').get()).data().visionModel, 'custom/vision-x');
    const r = await callable(functionsMod.getCostStats, { from: require('./costs_core.cjs').kyivDate(Date.now()), to: require('./costs_core.cjs').kyivDate(Date.now()), group: 'day' });
    assert.ok(r.by_model.some(x => x.model === 'custom/vision-x' && x.photos === 1));
  });

  await test('m1) фото зберігається в Storage, у повідомленні шлях; getChatMedia віддає вміст лише адміну; audit без вмісту', async () => {
    await grant(U4, 5);
    await webhook(photoMsg(U4));
    const m = (await msgs(U4)).filter(x => x.type === 'photo').pop();
    assert.strictEqual(m.meta.mediaPath, `chatMedia/${U4}/${m.id}`); assert.strictEqual(m.meta.mediaMime, 'image/jpeg'); assert.strictEqual(m.meta.mediaBytes, 8);
    assert.ok(storeMem.has(m.meta.mediaPath) && storeMem.get(m.meta.mediaPath).opts.contentType === 'image/jpeg');
    const r = await callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: m.id });
    assert.strictEqual(Buffer.from(r.data, 'base64').toString(), 'IMGBYTES'); assert.strictEqual(r.mime, 'image/jpeg');
    assert.ok((await db.collection('audit_log').where('action', '==', 'media_view').get()).size >= 1);
    assert.ok(!JSON.stringify((await db.collection('audit_log').get()).docs.map(d => d.data())).includes('IMGBYTES'));
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: m.id }, { uid: 'x', token: { email: 'a@b.c' } }), /Недостатньо прав/);
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: m.id }, null), /авторизація/);
    const dto = (await callable(functionsMod.getChatMessages, { telegramId: String(U4) })).messages.find(x => x.id === m.id);
    assert.strictEqual(dto.meta.mediaPath, m.meta.mediaPath);
  });

  await test('m2) захист: чужий шлях/відсутнє фото/некоректний id/завелике — відмова', async () => {
    const txt = (await msgs(U4)).find(x => x.type === 'text');
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: txt.id }), e => e.details && e.details.code === 'no_media');
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: '../x' }), /Некоректний/);
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: '1004/../1', messageId: txt.id }), /Некоректний/);
    const ref = db.collection('telegramChats').doc(String(U4)).collection('messages').doc('evil1');
    await ref.set({ createdAt: admin.firestore.Timestamp.now(), updatedAt: admin.firestore.Timestamp.now(), direction: 'in', sender: 'user', type: 'photo', text: '', meta: { mediaPath: 'chatMedia/9999/other', mediaMime: 'image/jpeg', mediaBytes: 5 } });
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: 'evil1' }), e => e.details && e.details.code === 'no_media', 'шлях має збігатися з telegramId/messageId');
    await ref.update({ 'meta.mediaPath': `chatMedia/${U4}/evil1`, 'meta.mediaBytes': 8 * 1024 * 1024 });
    await assert.rejects(callable(functionsMod.getChatMedia, { telegramId: String(U4), messageId: 'evil1' }), e => e.details && e.details.code === 'too_large');
  });

  await test('m3) фото зберігається також у режимі operator і без доступу (ШІ не викликається)', async () => {
    const calls = aiCalls; const before = storeMem.size;
    await webhook(photoMsg(U5));
    assert.strictEqual(aiCalls, calls); assert.strictEqual(storeMem.size, before + 1);
    await callable(functionsMod.setChatMode, { telegramId: String(U4), mode: 'operator' });
    await webhook(photoMsg(U4)); assert.strictEqual(aiCalls, calls); assert.strictEqual(storeMem.size, before + 2);
    await callable(functionsMod.setChatMode, { telegramId: String(U4), mode: 'ai' });
  });

  await test('m4) vision використовує те саме завантаження (один getFile на фото)', async () => {
    const n = tg.length; await webhook(photoMsg(U4));
    assert.strictEqual(tg.slice(n).filter(c => c.method === 'getFile').length, 1);
  });

  await test('m5) видалення даних клієнта прибирає фото зі Storage', async () => {
    assert.ok([...storeMem.keys()].some(k => k.startsWith(`chatMedia/${U4}/`)));
    await webhook({ callback_query: { id: 'cbd2', from: user(U4), data: 'delme_confirm', message: { chat: { id: U4 } } } });
    assert.ok(![...storeMem.keys()].some(k => k.startsWith(`chatMedia/${U4}/`)));
    assert.strictEqual((await msgs(U4)).length, 0);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });

async function fetch_clear() {
  await realFetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-render-jur/databases/(default)/documents`, { method: 'DELETE' });
}
