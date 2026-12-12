'use strict';
// Довга пам'ять про клієнта: сховище clientMemory/{clientId}, оновлення моделлю, перенесення за телефоном, автовидалення.
// Нічого з вмісту пам'яті не потрапляє в логи (лише ідентифікатори й причини).
const core = require('./memory_core.cjs');

const COLLECTION = 'clientMemory';
const DAY_MS = 86400000;
const MAX_ATTEMPTS = 3;          // перша спроба + до 2 повторів при невалідній відповіді
const MAX_TX_ROUNDS = 3;         // конфлікти version: перечитуємо пам'ять і повторюємо

const num = (v, min, max, dflt) => { const n = Number(v); return isFinite(n) && v !== '' && v != null ? Math.max(min, Math.min(max, Math.round(n))) : dflt; };

const readSettings = raw => {
  const s = raw || {};
  return {
    enabled: s.memoryEnabled === true,
    model: String(s.memoryModel || core.DEFAULTS.memoryModel).trim().slice(0, 160) || core.DEFAULTS.memoryModel,
    maxChars: num(s.maxMemoryChars, 500, 3000, core.DEFAULTS.maxMemoryChars),
    retentionDays: num(s.memoryRetentionDays, 30, 1095, core.DEFAULTS.memoryRetentionDays),
    maxOutputTokens: num(s.memoryMaxOutputTokens, 400, 1500, 700),
    provider: s.provider || null, apiKey: String(s.apiKey || '').trim()
  };
};

const createMemoryService = ({ getDb, FsTimestamp, FsFieldValue, recordUsage, getCost, fetchFn }) => {
  const doFetch = (...a) => (fetchFn || fetch)(...a);
  const idOf = tgId => `tg_${String(tgId)}`;
  const ref = tgId => getDb().collection(COLLECTION).doc(idOf(tgId));
  const toMs = v => (v && typeof v.toMillis === 'function') ? v.toMillis() : (typeof v === 'number' ? v : null);

  const loadSettings = async () => readSettings((await getDb().collection('settings').doc('telegramAi').get().catch(() => null))?.data());
  const audit = (action, telegramId, extra = {}) => getDb().collection('audit_log').add({ action, telegramId: String(telegramId || ''), at: FsTimestamp.now(), ip: null, adminEmail: null, ...extra }).catch(() => {});

  const load = async tgId => { const s = await ref(tgId).get(); return s.exists ? s.data() : null; };

  // Блок для промпта; порожній рядок, якщо пам'ять вимкнена, порожня або недоступна (не затримуємо відповідь понад 1.5 с).
  const buildPromptBlock = async (tgId, settings) => {
    if (!settings || settings.enabled !== true && settings.memoryEnabled !== true) return '';
    const maxChars = settings.maxChars || num(settings.maxMemoryChars, 500, 3000, core.DEFAULTS.maxMemoryChars);
    try {
      const data = await Promise.race([load(tgId), new Promise((_, rej) => setTimeout(() => rej(new Error('MEMORY_READ_TIMEOUT')), 1500))]);
      if (!data || data.status === 'cleared') return '';
      return core.renderPromptBlock({ summary: data.summary || '', cases: data.cases || [] }, { maxChars, lastQuestionAt: data.lastQuestionAt || null }).block;
    } catch (e) { console.warn('memory read failed:', e.message); return ''; }
  };

  // Один виклик дешевої моделі зі строгою JSON-схемою. Невалідна відповідь — повтор (до 2 разів), далі null.
  const callModel = async (settings, current, exchange, { isMedia, telegramId, today }) => {
    const input = { today, limit_chars: settings.maxChars, is_photo_question: !!isMedia, current_memory: current, question: exchange.question, answer: exchange.answer };
    let lastErr = 'MEMORY_UNKNOWN';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const startedAt = Date.now();
      let data = null, tokens = { input: 0, output: 0 };
      try {
        const payload = { model: settings.model, temperature: 0, max_tokens: settings.maxOutputTokens, usage: { include: true },
          response_format: attempt === 0 ? { type: 'json_schema', json_schema: core.MEMORY_JSON_SCHEMA } : { type: 'json_object' },
          messages: [{ role: 'system', content: core.MEMORY_SYSTEM_PROMPT }, { role: 'user', content: JSON.stringify(input) }] };
        const r = await doFetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.apiKey}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
        data = await r.json();
        tokens = { input: Number(data?.usage?.prompt_tokens) || 0, output: Number(data?.usage?.completion_tokens) || 0 };
        if (!r.ok) throw new Error(String(data?.error?.message || 'OpenRouter').slice(0, 120));
        const txt = String(data?.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
        let parsed; try { parsed = JSON.parse(txt); } catch { throw new Error('MEMORY_JSON_PARSE'); }
        const memory = core.normalizeMemory(parsed, current, { today });
        const realCostUsd = data ? await getCost(data, settings.apiKey).catch(() => null) : null;
        await recordUsage({ provider: 'openrouter' }, settings.model, tokens, Date.now() - startedAt, null, { purpose: 'memory', realCostUsd, telegramId });
        return { memory, touched: String(parsed.touchedCaseId || '') };
      } catch (e) {
        lastErr = String(e.message || e).slice(0, 120);
        const realCostUsd = data ? await getCost(data, settings.apiKey).catch(() => null) : 0;
        await recordUsage({ provider: 'openrouter' }, settings.model, tokens, Date.now() - startedAt, lastErr, { purpose: 'memory', realCostUsd: realCostUsd ?? 0, telegramId });
      }
    }
    return { error: lastErr };
  };

  // Оновлення пам'ять після успішної юридичної відповіді. Ідемпотентне (за messageId) і безпечне до паралельних викликів (version).
  const updateFromExchange = async ({ telegramId, userMessageId, question, answer, isMedia = false }) => {
    const settings = await loadSettings();
    if (!settings.enabled) return { skipped: 'disabled' };
    if (!settings.apiKey || settings.provider !== 'openrouter') { await audit('memory_update_skipped', telegramId, { reason: 'no_openrouter_key' }); return { skipped: 'no_key' }; }
    const msgId = String(userMessageId || '');
    if (!msgId) return { skipped: 'no_message' };
    const startedAt = Date.now();
    const exchange = core.prepareExchange({ question, answer });
    if (!exchange.question && !exchange.answer) return { skipped: 'empty' };
    const today = core.kyivDay();
    for (let round = 0; round < MAX_TX_ROUNDS; round++) {
      const snap = await ref(telegramId).get();
      const cur = snap.exists ? snap.data() : null;
      if (cur && (cur.lastProcessedMessageId === msgId || (cur.processedIds || []).includes(msgId))) return { skipped: 'duplicate' };
      const current = cur ? { summary: cur.summary || '', cases: cur.cases || [] } : core.emptyMemory();
      const out = await callModel(settings, current, exchange, { isMedia, telegramId, today });
      if (out.error) { await audit('memory_update_skipped', telegramId, { reason: 'invalid_model_output', detail: out.error.slice(0, 80) }); return { skipped: 'invalid' }; }
      const result = await getDb().runTransaction(async tx => {
        const s = await tx.get(ref(telegramId));
        const clientSnap = await tx.get(getDb().collection('telegramClients').doc(idOf(telegramId)));
        const cleared = toMs(clientSnap.exists ? clientSnap.data().memoryClearedAt : null);
        if (cleared && cleared > startedAt) return 'cleared';
        const d = s.exists ? s.data() : null;
        if (d && (d.lastProcessedMessageId === msgId || (d.processedIds || []).includes(msgId))) return 'duplicate';
        if ((d ? d.version || 0 : 0) !== (cur ? cur.version || 0 : 0)) return 'conflict';
        const now = FsTimestamp.now();
        tx.set(ref(telegramId), {
          clientId: idOf(telegramId), telegramId: String(telegramId), version: (d ? d.version || 0 : 0) + 1, status: 'active',
          createdAt: d?.createdAt || now, updatedAt: now, lastProcessedMessageId: msgId,
          processedIds: [...((d && d.processedIds) || []), msgId].slice(-20), lastQuestionAt: Date.now(),
          summary: out.memory.summary, cases: out.memory.cases
        });
        return 'ok';
      });
      if (result === 'ok') return { updated: true };
      if (result === 'duplicate' || result === 'cleared') return { skipped: result };
      // conflict: інше оновлення встигло раніше, перечитуємо й повторюємо з актуальною пам'яттю
    }
    await audit('memory_update_skipped', telegramId, { reason: 'version_conflict' });
    return { skipped: 'conflict' };
  };

  const clear = async (telegramId, { by = 'client' } = {}) => {
    const db = getDb();
    await db.collection('telegramClients').doc(idOf(telegramId)).set({ memoryClearedAt: FsTimestamp.now() }, { merge: true }).catch(() => {});
    const existed = (await ref(telegramId).get()).exists;
    await ref(telegramId).delete();
    return { cleared: existed, by };
  };

  // Дані для адмінки (лише у відкритій панелі).
  const view = async telegramId => {
    const d = await load(telegramId);
    if (!d) return { exists: false };
    return { exists: true, version: d.version || 0, updatedAt: toMs(d.updatedAt), lastQuestionAt: d.lastQuestionAt || null, summary: d.summary || '', cases: d.cases || [] };
  };

  // Той самий телефон, новий Telegram-акаунт: переносимо пам'ять зі старого tg_id на новий.
  const migrateByPhone = async (newTgId, phoneNorm) => {
    if (!phoneNorm) return 0;
    const db = getDb();
    const snap = await db.collection('telegramClients').where('phoneNorm', '==', String(phoneNorm)).limit(20).get();
    let moved = 0;
    for (const doc of snap.docs) {
      const oldId = String(doc.data().telegramId || doc.id.replace(/^tg_/, ''));
      if (!oldId || oldId === String(newTgId)) continue;
      const done = await db.runTransaction(async tx => {
        const oldS = await tx.get(ref(oldId)); if (!oldS.exists) return false;
        const newS = await tx.get(ref(newTgId));
        if (!newS.exists || (toMs(oldS.data().updatedAt) || 0) > (toMs(newS.data().updatedAt) || 0)) {
          tx.set(ref(newTgId), { ...oldS.data(), clientId: idOf(newTgId), telegramId: String(newTgId), version: (newS.exists ? newS.data().version || 0 : 0) + 1, migratedFrom: oldId, updatedAt: FsTimestamp.now() });
        }
        tx.delete(ref(oldId));
        return true;
      });
      if (done) moved++;
    }
    return moved;
  };

  // Автовидалення пам'яті без активності довше за retentionDays.
  const purgeExpired = async () => {
    const settings = await loadSettings();
    const cutoff = FsTimestamp.fromMillis(Date.now() - settings.retentionDays * DAY_MS);
    let deleted = 0;
    for (let page = 0; page < 10; page++) {
      const snap = await getDb().collection(COLLECTION).where('updatedAt', '<', cutoff).limit(300).get();
      if (snap.empty) break;
      const batch = getDb().batch();
      snap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
      if (snap.size < 300) break;
    }
    return { deleted, retentionDays: settings.retentionDays };
  };

  return { loadSettings, buildPromptBlock, updateFromExchange, clear, view, migrateByPhone, purgeExpired, load, audit };
};

module.exports = { createMemoryService, readSettings, COLLECTION };
