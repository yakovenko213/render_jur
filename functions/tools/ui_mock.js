// Мок бекенду для UI-тесту (підставляється замість module-скрипта Firebase у копії admin.html).
(() => {
  window.__calls = [];
  const T = Date.now();
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const chat = (telegramId, over) => ({ telegramId, name: '', username: null, phone: null, lastMessageAt: T, lastMessagePreview: '', lastSender: 'user', unreadCount: 0, mode: 'ai', botBlockedAt: null, createdAt: T - 1e7, ...over });
  const chats = {
    1: chat('1', { name: 'Іван Тест', username: 'u1', phone: '+380501112233', lastMessageAt: T - 1000, lastMessagePreview: 'Привіт, як справи?', unreadCount: 3 }),
    2: chat('2', { name: 'Марія Друга', username: 'u2', lastMessageAt: T - 60000, lastMessagePreview: 'Дякую', lastSender: 'admin', mode: 'operator' }),
    3: chat('3', { name: 'Багато Повідомлень', username: 'u3', lastMessageAt: T - 3600000, lastMessagePreview: 'msg 119', botBlockedAt: T - 5000 })
  };
  const mk = (id, createdAt, over) => ({ id, createdAt, updatedAt: createdAt, direction: 'in', sender: 'user', type: 'text', text: '', buttons: [], editedAt: null, deletedAt: null, adminEmail: null, meta: {}, ...over });
  const tz = Date.parse('2026-11-20T10:30:00Z');
  const msgs = {
    1: [
      mk('tz1', tz, { text: 'Раннє повідомлення' }),
      mk('x1', T - 900000, { text: '<img src=x onerror="window.__xss=1"> <script>alert(2)<\/script>' }),
      mk('u2', T - 800000, { text: 'Дивіться https://example.com/p?q=1 будь ласка' }),
      mk('b1', T - 700000, { direction: 'out', sender: 'bot_system', text: 'Прийміть умови', buttons: ['📖 Читати', '✅ Прийняти умови'], meta: { replyKeyboard: ['📱 Поділитися телефоном'] } }),
      mk('p1', T - 690000, { type: 'button', text: 'Натиснуто: Прийняти умови' }),
      mk('c1', T - 680000, { type: 'contact', text: 'Іван Тест: +380501112233', meta: { phone: '+380501112233', firstName: 'Іван', lastName: 'Тест', userId: '1' } }),
      mk('e1', T - 670000, { direction: 'out', sender: 'event', type: 'event', text: 'Оплата отримана: нараховано 10 запитань' }),
      mk('a1', T - 600000, { direction: 'out', sender: 'ai', text: '<b>жирний</b> &lt;script&gt;x&lt;/script&gt; <a href="https://zakon.rada.gov.ua/x">link</a> <a href="javascript:alert(1)">bad</a>', meta: { parseMode: 'html' } }),
      mk('ad1', T - 500000, { direction: 'out', sender: 'admin', adminEmail: 'admin@cab-jurista.local', text: 'Відповідь адміна', editedAt: T - 400000 }),
      mk('d1', T - 450000, { direction: 'out', sender: 'bot_system', text: 'Видалене ботом', deletedAt: T - 440000, editedAt: T - 445000 }),
      mk('ph2', T - 200000, { type: 'photo', text: 'фото з файлом', meta: { label: 'Фото', mediaPath: 'chatMedia/1/ph2', mediaMime: 'image/png', mediaBytes: 70 } }),
      mk('ph3', T - 190000, { type: 'photo', text: 'завелике', meta: { label: 'Фото', mediaPath: 'chatMedia/1/ph3', mediaMime: 'image/jpeg', mediaBytes: 9e6 } }),
      mk('ph1', T - 300000, { type: 'photo', text: 'підпис до фото', meta: { label: 'Фото' } }),
      mk('last', T - 1000, { text: 'Привіт, як справи?' })
    ],
    2: [mk('m2', T - 60000, { text: 'Дякую' })],
    3: Array.from({ length: 120 }, (_, i) => mk('m' + String(i).padStart(3, '0'), T - 7200000 + i * 1000, { text: 'msg ' + i }))
  };
  const dtoChat = id => ({ ...chats[id] });
  window.__mock = {
    sendDelay: 0, sendFail: null,
    pushIncoming(id, text) { const now = Date.now(); const m = mk('in' + now, now, { text }); msgs[id].push(m); Object.assign(chats[id], { lastMessageAt: now, lastMessagePreview: text, lastSender: 'user', unreadCount: chats[id].unreadCount + 1 }); }
  };
  const fd = {
    ready: Promise.resolve(),
    async listChats(p) {
      __calls.push(['listChats', { ...p }]); await delay(15);
      let list = Object.values(chats);
      if (p.filter === 'unread') list = list.filter(c => c.unreadCount > 0);
      if (p.filter === 'operator') list = list.filter(c => c.mode === 'operator');
      const q = String(p.search || '').toLowerCase().replace(/^@/, '');
      if (q) list = list.filter(c => c.name.toLowerCase().includes(q) || String(c.username).includes(q));
      return { chats: list.map(c => ({ ...c })).sort((a, b) => b.lastMessageAt - a.lastMessageAt), nextCursor: null, truncated: false };
    },
    async getChatMessages(p) {
      __calls.push(['getChatMessages', JSON.parse(JSON.stringify(p))]); await delay(15);
      const store = msgs[p.telegramId]; let out, hasMore = false;
      if (p.since != null) out = store.filter(m => m.updatedAt > p.since - 2000).sort((a, b) => a.updatedAt - b.updatedAt);
      else {
        let list = [...store].sort((a, b) => (b.createdAt - a.createdAt) || (a.id < b.id ? 1 : -1));
        if (p.before) list = list.filter(m => m.createdAt < p.before.t || (m.createdAt === p.before.t && m.id < p.before.id));
        const limit = p.limit || 50; hasMore = list.length > limit; out = list.slice(0, limit).reverse();
      }
      chats[p.telegramId].unreadCount = 0;
      return { chat: dtoChat(p.telegramId), messages: out.map(m => ({ ...m })), hasMore, serverTime: Date.now(), access: { state: 'ACTIVE', creditsLeftTotal: 3, expiresAt: Date.now() + 1e9 } };
    },
    async sendAdminMessage(p) {
      __calls.push(['sendAdminMessage', { ...p }]); await delay(__mock.sendDelay);
      if (__mock.sendFail) { if (__mock.sendFail.code === 'bot_blocked') chats[p.telegramId].botBlockedAt = Date.now(); throw Object.assign(new Error(__mock.sendFail.message), { details: { code: __mock.sendFail.code } }); }
      const id = 'adm_' + p.clientMsgId, now = Date.now();
      let m = msgs[p.telegramId].find(x => x.id === id);
      if (!m) { m = mk(id, now, { direction: 'out', sender: 'admin', adminEmail: 'admin@cab-jurista.local', text: p.text }); msgs[p.telegramId].push(m); Object.assign(chats[p.telegramId], { lastMessageAt: now, lastMessagePreview: p.text, lastSender: 'admin' }); }
      return { ok: true, message: { ...m } };
    },
    async getChatMedia(p) {
      __calls.push(['getChatMedia', { ...p }]); await delay(40);
      if (p.messageId === 'ph3') throw Object.assign(new Error('big'), { details: { code: 'too_large' } });
      return { mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' };
    },
    async setChatMode(p) { __calls.push(['setChatMode', { ...p }]); await delay(15); chats[p.telegramId].mode = p.mode; return { ok: true, mode: p.mode }; },
    async listTelegramClients() { return []; }, async listPayments() { return []; }, async getCostStats(p) {
      __calls.push(['getCostStats', { ...p }]); await delay(15);
      const bm = (cu, cuah) => ({ costUsd: cu, costUah: cuah });
      return { period: { from: '2026-11-01', to: '2026-11-02', group: 'day' },
        summary: { questions: 5, errors: 0, tokens_in: 12000, tokens_out: 3000, cost_usd: 1.0121, cost_uah: 42.0, avg_usd: 0.2, avg_uah: 8.2, photos: 2, vision_usd: 0.0121, vision_uah: 0.5 },
        previous: { questions: 4, cost_usd: 0.8, cost_uah: 33, photos: 1, vision_usd: 0.006, vision_uah: 0.25 },
        by_model: [{ model: 'openai/gpt-4o', calls: 5, tokens_in: 9000, tokens_out: 2000, cost_usd: 1.0, cost_uah: 41.5, avg_usd: 0.2, avg_uah: 8.3, share: 98.8, photos: 0, vision_cost_usd: 0, vision_cost_uah: 0 },
          { model: 'google/gemini-3.7-flash', calls: 2, tokens_in: 3000, tokens_out: 1000, cost_usd: 0.0121, cost_uah: 0.5, avg_usd: 0.006, avg_uah: 0.25, share: 1.2, photos: 2, vision_cost_usd: 0.0121, vision_cost_uah: 0.5 }],
        series: [{ bucket: '2026-11-01', questions: 2, cost_usd: 0.4, cost_uah: 16.6, photos: 0, vision_usd: 0, vision_uah: 0, by_model: { 'openai/gpt-4o': bm(0.4, 16.6) } },
          { bucket: '2026-11-02', questions: 3, cost_usd: 0.6121, cost_uah: 25.4, photos: 2, vision_usd: 0.0121, vision_uah: 0.5, by_model: { 'openai/gpt-4o': bm(0.6, 24.9), 'google/gemini-3.7-flash': bm(0.0121, 0.5) } }] };
    },
    async listUsage() { return []; }, async getSources() { return []; }, async listLibraryFiles() { return []; }, async listDocuments() { return []; }, async saveUsage() { }, async saveSources() { }
  };
  window.firebaseData = fd;
  document.body.removeAttribute('data-locked');
  const hide = () => { const a = document.querySelector('#auth-screen'); if (a) a.classList.add('hidden'); };
  hide(); document.addEventListener('DOMContentLoaded', hide);
  setTimeout(() => window.dispatchEvent(new Event('firebase-ready')), 0);
})();
