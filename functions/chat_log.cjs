'use strict';
// Журнал переписок Telegram-бота: telegramChats/{telegramId} (зведення) + підколекція messages.
// Модуль не залежить від index.js: admin і getDb передаються ззовні (зручно для тестів на емуляторі).

const { Timestamp: FsTimestamp, FieldValue: FsFieldValue } = require('firebase-admin/firestore');
const PREVIEW_MAX = 80;
const TEXT_MAX = 8192;
const ALLOWED_META = ['invoiceId', 'creditsDelta', 'phone', 'firstName', 'lastName', 'userId', 'parseMode',
  'replyKeyboard', 'removeKeyboard', 'mediaPath', 'mediaMime', 'mediaBytes', 'label', 'fileName', 'callbackData', 'by', 'legacy', 'kind', 'mode', 'count', 'supportPromptHash'];

const toMs = v => (v && typeof v.toMillis === 'function') ? v.toMillis() : (typeof v === 'number' ? v : null);

const decodeEntities = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const stripHtml = s => decodeEntities(String(s || '').replace(/<[^>]+>/g, ''));

const previewOf = (text, html = false) => {
  const t = (html ? stripHtml(text) : String(text || '')).replace(/\s+/g, ' ').trim();
  return t.length > PREVIEW_MAX ? t.slice(0, PREVIEW_MAX - 1) + '…' : t;
};

const buttonsOf = markup => {
  const rows = markup && Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [];
  const out = [];
  for (const row of rows) for (const b of (row || [])) if (b && b.text) out.push(String(b.text).slice(0, 80));
  return out.slice(0, 20);
};

const replyKeyboardOf = markup => {
  const rows = markup && Array.isArray(markup.keyboard) ? markup.keyboard : [];
  const out = [];
  for (const row of rows) for (const b of (row || [])) {
    const label = typeof b === 'string' ? b : b && b.text;
    if (label) out.push(String(label).slice(0, 80));
  }
  return out.slice(0, 20);
};

const cleanMeta = meta => {
  const out = {};
  if (!meta || typeof meta !== 'object') return out;
  for (const k of ALLOWED_META) {
    const v = meta[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) out[k] = v.map(x => String(x).slice(0, 80)).slice(0, 20);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else out[k] = String(v).slice(0, 200);
  }
  return out;
};

const isBlockedError = e => Number(e && e.code) === 403 && /blocked by the user/i.test(String((e && e.message) || ''));

const messageDto = (id, d) => ({
  id,
  createdAt: toMs(d.createdAt), updatedAt: toMs(d.updatedAt) || toMs(d.createdAt),
  direction: d.direction, sender: d.sender, type: d.type, text: d.text || '',
  buttons: Array.isArray(d.buttons) ? d.buttons : [],
  editedAt: toMs(d.editedAt), deletedAt: toMs(d.deletedAt),
  adminEmail: d.adminEmail || null, route: ['support', 'legal', 'offtopic'].includes(d.route) ? d.route : null,
  chargeable: d.chargeable === true, model: d.model || null, costUsd: typeof d.costUsd === 'number' ? d.costUsd : 0, meta: cleanMeta(d.meta)
});

const summaryDto = (id, d) => ({
  telegramId: String(d.telegramId || id),
  name: d.name || [d.firstName, d.lastName].filter(Boolean).join(' ') || '',
  username: d.username || null, phone: d.phone || null,
  lastMessageAt: toMs(d.lastMessageAt), lastMessagePreview: d.lastMessagePreview || '',
  lastSender: d.lastSender || null, unreadCount: Number(d.unreadCount || 0),
  mode: d.mode === 'operator' ? 'operator' : 'ai',
  botBlockedAt: toMs(d.botBlockedAt), needsAttention: d.needsAttention === true, attentionReason: d.attentionReason || null, createdAt: toMs(d.createdAt)
});

const createChatLog = ({ admin, getDb }) => {
  const Timestamp = () => FsTimestamp;
  const FieldValue = () => FsFieldValue;
  const chatRef = tgId => getDb().collection('telegramChats').doc(String(tgId));
  const msgCol = tgId => chatRef(tgId).collection('messages');
  const nameOf = from => [from && (from.first_name ?? from.firstName), from && (from.last_name ?? from.lastName)].filter(Boolean).join(' ');

  // Запис документа повідомлення. Якщо id заданий і документ існує — нічого не робить (ідемпотентність).
  const addMessage = async (tgId, m, id) => {
    const now = Timestamp().now();
    const ref = id ? msgCol(tgId).doc(String(id)) : msgCol(tgId).doc();
    const doc = {
      createdAt: now, updatedAt: now,
      direction: m.direction, sender: m.sender, type: m.type || 'text',
      text: String(m.text || '').slice(0, TEXT_MAX),
      telegramMessageId: m.telegramMessageId != null ? Number(m.telegramMessageId) : null,
      replyToMessageId: m.replyToMessageId ? String(m.replyToMessageId) : null,
      buttons: m.buttons || [], editedAt: null, deletedAt: null,
      adminEmail: m.adminEmail || null, route: ['support', 'legal', 'offtopic'].includes(m.route) ? m.route : null,
      chargeable: m.chargeable === true, model: m.model || null, costUsd: typeof m.costUsd === 'number' ? m.costUsd : 0, meta: cleanMeta(m.meta)
    };
    try { await ref.create(doc); } catch (e) {
      if (Number(e && e.code) === 6 || /already exists/i.test(String(e && e.message))) return { id: ref.id, created: false, now };
      throw e;
    }
    return { id: ref.id, created: true, now };
  };

  // Оновлення зведення; якщо документа ще немає — створюємо його з типовими значеннями.
  const patchSummary = async (tgId, patch, defaults = {}) => {
    const ref = chatRef(tgId);
    try { await ref.update(patch); } catch (e) {
      if (Number(e && e.code) === 5 || /not.found/i.test(String(e && e.message))) {
        await ref.set({ telegramId: String(tgId), mode: 'ai', unreadCount: 0, hasUnread: false, createdAt: Timestamp().now(), ...defaults, ...patch }, { merge: true });
      } else throw e;
    }
  };

  // Вхідне повідомлення/кнопка/контакт: створює чат при першому зверненні, збільшує unreadCount.
  // Повертає { mode, operatorNoticeAt, messageId }.
  const logIncoming = async ({ from, chatId, type = 'text', text = '', buttons, meta, telegramMessageId, id, countUnread }) => {
    const tgId = String(from.id);
    const ref = chatRef(tgId);
    const snap = await ref.get();
    const prev = snap.exists ? snap.data() : {};
    const added = await addMessage(tgId, { direction: 'in', sender: 'user', type, text, buttons, meta, telegramMessageId }, id);
    const unread = countUnread === undefined ? (type === 'text' || type === 'photo' || type === 'document') : !!countUnread;
    if (!added.created) return { mode: prev.mode === 'operator' ? 'operator' : 'ai', operatorNoticeAt: toMs(prev.operatorNoticeAt), messageId: added.id, duplicate: true };
    const label = meta && meta.label ? `[${meta.label}] ` : '';
    const patch = {
      telegramId: tgId, chatId: String(chatId || tgId), name: nameOf(from) || prev.name || '',
      firstName: from.first_name || '', lastName: from.last_name || '', username: from.username || null,
      lastMessageAt: added.now, lastMessagePreview: previewOf(label + text), lastSender: 'user', updatedAt: added.now
    };
    if (unread) { patch.unreadCount = FieldValue().increment(1); patch.hasUnread = true; }
    if (!snap.exists) { patch.createdAt = added.now; patch.mode = 'ai'; if (!unread) { patch.unreadCount = 0; patch.hasUnread = false; } }
    else if (!prev.mode) patch.mode = 'ai';
    const wasBlocked = !!prev.botBlockedAt;
    if (wasBlocked) patch.botBlockedAt = null;
    await ref.set(patch, { merge: true });
    if (wasBlocked) await logEvent(tgId, 'Користувач знову написав боту (блокування знято)', { kind: 'unblocked' });
    return { mode: prev.mode === 'operator' ? 'operator' : 'ai', operatorNoticeAt: toMs(prev.operatorNoticeAt), messageId: added.id };
  };

  // Вихідне повідомлення бота/ШІ/адміна.
  const logOutgoing = async ({ tgId, sender = 'bot_system', type = 'text', text = '', html = false, buttons, meta, telegramMessageId, adminEmail, id, chatId, replyToMessageId, route, chargeable, model, costUsd }) => {
    tgId = String(tgId);
    const added = await addMessage(tgId, { direction: 'out', sender, type, text, buttons, meta, telegramMessageId, adminEmail, replyToMessageId, route, chargeable, model, costUsd }, id);
    if (!added.created) return added;
    const patch = { lastMessageAt: added.now, lastMessagePreview: previewOf(text, html), lastSender: sender, updatedAt: added.now };
    if (sender === 'admin') patch.lastAdminSendAt = added.now.toMillis();
    await patchSummary(tgId, patch, chatId ? { chatId: String(chatId) } : {});
    return added;
  };

  // Подія в стрічці (оплата, нарахування, блокування тощо).
  const logEvent = async (tgId, text, meta) => {
    tgId = String(tgId);
    const added = await addMessage(tgId, { direction: 'out', sender: 'event', type: 'event', text, meta });
    await patchSummary(tgId, { lastMessageAt: added.now, lastMessagePreview: previewOf(text), lastSender: 'event', updatedAt: added.now });
    return added;
  };

  const markBlocked = async (tgId, blocked) => {
    tgId = String(tgId);
    const snap = await chatRef(tgId).get();
    const was = !!(snap.exists && snap.data().botBlockedAt);
    if (was === !!blocked) return false;
    await patchSummary(tgId, { botBlockedAt: blocked ? Timestamp().now() : null, updatedAt: Timestamp().now() });
    await logEvent(tgId, blocked ? 'Користувач заблокував бота' : 'Користувач розблокував бота', { kind: blocked ? 'blocked' : 'unblocked' });
    return true;
  };

  const findByTelegramMessageId = async (tgId, telegramMessageId) => {
    const q = await msgCol(tgId).where('telegramMessageId', '==', Number(telegramMessageId)).limit(1).get();
    return q.empty ? null : q.docs[0].ref;
  };

  const applyEdit = async (tgId, telegramMessageId, text) => {
    const ref = await findByTelegramMessageId(tgId, telegramMessageId);
    if (!ref) return false;
    const now = Timestamp().now();
    await ref.update({ text: String(text || '').slice(0, TEXT_MAX), editedAt: now, updatedAt: now });
    return true;
  };

  const applyDelete = async (tgId, telegramMessageId) => {
    const ref = await findByTelegramMessageId(tgId, telegramMessageId);
    if (!ref) return false;
    const now = Timestamp().now();
    await ref.update({ deletedAt: now, updatedAt: now });
    return true;
  };

  // Дописує поля в meta повідомлення (напр. шлях до збереженого фото) і піднімає updatedAt, щоб опитування його підхопило.
  const setMessageMeta = async (tgId, msgId, meta) => {
    const upd = { updatedAt: Timestamp().now() };
    for (const [k, v] of Object.entries(cleanMeta(meta))) upd[`meta.${k}`] = v;
    await msgCol(tgId).doc(String(msgId)).update(upd);
  };
  const setMessageFields = async (tgId, msgId, fields) => {
    const clean = {};
    if (['support', 'legal', 'offtopic'].includes(fields?.route)) clean.route = fields.route;
    if (typeof fields?.chargeable === 'boolean') clean.chargeable = fields.chargeable;
    if (typeof fields?.model === 'string') clean.model = fields.model.slice(0, 160);
    if (typeof fields?.costUsd === 'number' && isFinite(fields.costUsd)) clean.costUsd = fields.costUsd;
    if (Object.keys(clean).length) await msgCol(tgId).doc(String(msgId)).update({ ...clean, updatedAt: Timestamp().now() });
  };

  const setOperatorNoticeAt = tgId => patchSummary(tgId, { operatorNoticeAt: Timestamp().now() });

  // Історія для контексту ШІ: питання користувача, відповіді ШІ й адміна (без службових і подій).
  const NON_QUESTION = /^(\/|мій баланс$|перевірити баланс питань$|докупити пакет$|поновити тариф$)/i;
  const loadHistory = async (tgId, { limit = 6, excludeId = null } = {}) => {
    const snap = await msgCol(tgId).orderBy('createdAt', 'desc').limit(60).get();
    const items = [];
    for (const doc of snap.docs) {
      if (doc.id === excludeId) continue;
      const m = doc.data();
      if (m.deletedAt) continue;
      if (m.sender === 'user' && m.type === 'text' && m.text && !NON_QUESTION.test(m.text.trim())) items.push({ direction: 'incoming', text: m.text });
      else if (m.sender === 'ai' || m.sender === 'admin') {
        const html = m.meta && String(m.meta.parseMode || '').toLowerCase() === 'html';
        let t = html ? stripHtml(m.text) : String(m.text || '');
        t = t.replace(/\n*(?:📊|⚠️) Залишилось запитань:.*$/s, '').trim();
        if (t) items.push({ direction: 'outgoing', text: t });
      }
      if (items.length >= limit) break;
    }
    return items.reverse();
  };

  // /delete_me: видаляє зведення чату разом з усіма messages (платіжні записи не чіпаємо).
  const deleteChatData = async tgId => { await getDb().recursiveDelete(chatRef(tgId)); };

  return { chatRef, msgCol, logIncoming, logOutgoing, logEvent, markBlocked, applyEdit, applyDelete,
    setOperatorNoticeAt, setMessageMeta, setMessageFields, loadHistory, deleteChatData, patchSummary };
};

module.exports = { createChatLog, toMs, previewOf, stripHtml, buttonsOf, replyKeyboardOf, cleanMeta, isBlockedError, messageDto, summaryDto };
