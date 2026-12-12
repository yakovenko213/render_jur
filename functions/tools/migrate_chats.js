#!/usr/bin/env node
'use strict';
// Імпорт історії з telegramChats/{id}.messages[] у telegramChats/{id}/messages + зведення чату.
//   node tools/migrate_chats.js                  — СУХИЙ ЗАПУСК: лише звіт, нічого не пишеться
//   node tools/migrate_chats.js --apply          — запис у Firestore (ідемпотентно: id legacy_00000…)
//   --project <id>   проєкт Firebase (інакше береться з GOOGLE_CLOUD_PROJECT / ADC)
//   --report <file>  куди зберегти JSON-звіт (типово migration_report.json)
// Старий масив messages[] НЕ видаляється (відкат = просто не використовувати нову структуру).
// Автентифікація: GOOGLE_APPLICATION_CREDENTIALS (service account) або `gcloud auth application-default login`.
// Для емулятора: FIRESTORE_EMULATOR_HOST=127.0.0.1:8080.
const admin = require('firebase-admin');
const fs = require('fs');

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const APPLY = flag('--apply');
const projectId = opt('--project') || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
const reportFile = opt('--report') || 'migration_report.json';

admin.initializeApp(projectId ? { projectId } : undefined);
const db = admin.firestore();
const { Timestamp } = admin.firestore;
const ms = v => (v && v.toMillis) ? v.toMillis() : (typeof v === 'number' ? v : null);
const preview = t => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > 80 ? s.slice(0, 79) + '…' : s; };

const readAll = async (col, pageSize = 300) => {
  const out = []; let last = null;
  for (;;) {
    let q = db.collection(col).orderBy(admin.firestore.FieldPath.documentId()).limit(pageSize);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    out.push(...snap.docs); last = snap.docs[snap.docs.length - 1];
    if (snap.size < pageSize) break;
  }
  return out;
};

(async () => {
  const started = Date.now();
  const chatDocs = await readAll('telegramChats');
  const clientDocs = await readAll('telegramClients');
  const clientByTg = new Map();
  for (const d of clientDocs) { const c = d.data(); const tg = String(c.telegramId || d.id.replace(/^tg_/, '')); const prev = clientByTg.get(tg); if (!prev || (ms(c.updatedAt) || 0) >= (ms(prev.updatedAt) || 0)) clientByTg.set(tg, c); }

  const report = {
    mode: APPLY ? 'APPLY' : 'DRY-RUN', project: projectId || '(за замовчуванням)', startedAt: new Date(started).toISOString(),
    chatsFound: chatDocs.length, chatsWithMessages: 0, messagesToImport: 0, messagesSkippedEmpty: 0, messagesAlreadyImported: 0,
    chatSummariesToUpdate: 0, summariesFromClientsOnly: 0, perChat: [],
    notRecoverable: [
      'Службові повідомлення бота (згода, прохання про номер, оплата, баланс, меню) раніше не логувались — відновити неможливо.',
      'Натискання кнопок, контакти, фото й документи раніше не логувались — відновити неможливо.',
      'Видалені/відредаговані повідомлення і події (оплата, нарахування, блокування) за минулий період не відновлюються.',
      'У старому масиві відповіді ШІ й ручні відповіді адміна мають однаковий формат (direction=outgoing): усі вихідні імпортуються як sender "ai" (позначка meta.legacy=true).',
      'Відповіді ШІ у старих записах без HTML-форматування і без рядка «Залишилось запитань».'
    ]
  };
  const writer = db.bulkWriter();
  writer.onWriteError(err => { if (err.failedAttempts < 5) return true; console.error('write failed', err.documentRef.path, err.message); return false; });
  const seen = new Set();

  for (const doc of chatDocs) {
    const data = doc.data(); const tgId = String(data.telegramId || doc.id); seen.add(tgId);
    const client = clientByTg.get(tgId) || {};
    const legacy = Array.isArray(data.messages) ? data.messages : [];
    const col = doc.ref.collection('messages');
    const items = [];
    legacy.forEach((m, i) => {
      const text = String(m && m.text || '').trim();
      if (!text) { report.messagesSkippedEmpty++; return; }
      const when = Number(m.date) > 0 ? Number(m.date) : (ms(data.updatedAt) || Date.now());
      items.push({ id: `legacy_${String(i).padStart(5, '0')}`, when, out: m.direction === 'outgoing', text });
    });
    // ідемпотентність: які legacy-документи вже є
    let existing = new Set();
    if (items.length) { const snap = await col.where(admin.firestore.FieldPath.documentId(), '>=', 'legacy_').where(admin.firestore.FieldPath.documentId(), '<', 'legacy`').select().get(); existing = new Set(snap.docs.map(d => d.id)); }
    const fresh = items.filter(i => !existing.has(i.id));
    report.messagesAlreadyImported += items.length - fresh.length;
    if (items.length) report.chatsWithMessages++;
    report.messagesToImport += fresh.length;
    items.sort((a, b) => a.when - b.when);
    const lastItem = items[items.length - 1];
    const firstItem = items[0];
    const name = [data.firstName || client.firstName, data.lastName || client.lastName].filter(Boolean).join(' ');
    const patch = {
      telegramId: tgId, name, username: data.username || client.username || null, phone: data.phone || client.phone || null
    };
    if (!data.mode) patch.mode = 'ai';
    if (data.unreadCount == null) { patch.unreadCount = 0; patch.hasUnread = false; }
    if (lastItem && (!data.lastMessageAt || ms(data.lastMessageAt) < lastItem.when)) {
      patch.lastMessageAt = Timestamp.fromMillis(lastItem.when); patch.lastMessagePreview = preview(lastItem.text); patch.lastSender = lastItem.out ? 'ai' : 'user';
    } else if (!data.lastMessageAt) {
      const t = ms(data.updatedAt) || ms(client.updatedAt) || ms(client.linkedAt) || Date.now(); patch.lastMessageAt = Timestamp.fromMillis(t); patch.lastMessagePreview = '';
    }
    if (!data.createdAt) patch.createdAt = Timestamp.fromMillis(ms(client.linkedAt) || (firstItem ? firstItem.when : (ms(data.updatedAt) || Date.now())));
    if (client.botBlockedAt && !data.botBlockedAt) patch.botBlockedAt = client.botBlockedAt;
    report.chatSummariesToUpdate++;
    report.perChat.push({ telegramId: tgId, legacyMessages: legacy.length, toImport: fresh.length, skippedEmpty: legacy.length - items.length });
    if (APPLY) {
      for (const it of fresh) {
        const ts = Timestamp.fromMillis(it.when);
        writer.create(col.doc(it.id), { createdAt: ts, updatedAt: ts, direction: it.out ? 'out' : 'in', sender: it.out ? 'ai' : 'user', type: 'text', text: it.text.slice(0, 8192), telegramMessageId: null, buttons: [], editedAt: null, deletedAt: null, adminEmail: null, meta: { legacy: true } }).catch(() => { });
      }
      writer.set(doc.ref, patch, { merge: true });
    }
  }
  // Користувачі без зведення чату (ніколи не ставили питань): створюємо порожній чат, щоб вони були у списку.
  for (const [tg, c] of clientByTg) {
    if (seen.has(tg) || !/^\d+$/.test(tg)) continue;
    report.summariesFromClientsOnly++;
    if (APPLY) {
      const t = ms(c.linkedAt) || ms(c.updatedAt) || Date.now();
      writer.set(db.collection('telegramChats').doc(tg), {
        telegramId: tg, chatId: String(c.chatId || tg), name: [c.firstName, c.lastName].filter(Boolean).join(' '), username: c.username || null, phone: c.phone || null,
        mode: 'ai', unreadCount: 0, hasUnread: false, lastMessageAt: Timestamp.fromMillis(ms(c.updatedAt) || t), lastMessagePreview: '', lastSender: null,
        createdAt: Timestamp.fromMillis(t), ...(c.botBlockedAt ? { botBlockedAt: c.botBlockedAt } : {})
      }, { merge: true });
    }
  }
  if (APPLY) await writer.close();
  report.finishedAt = new Date().toISOString();
  report.perChat.sort((a, b) => b.legacyMessages - a.legacyMessages);
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  const { perChat, notRecoverable, ...short } = report;
  console.log(JSON.stringify(short, null, 2));
  console.log('Топ-5 чатів за обсягом:', JSON.stringify(perChat.slice(0, 5)));
  console.log('\nНе відновлюється:\n - ' + notRecoverable.join('\n - '));
  console.log(`\nПовний звіт: ${reportFile}. ${APPLY ? 'ДАНІ ЗАПИСАНО.' : 'Це був СУХИЙ ЗАПУСК — нічого не записано. Для запису додайте --apply.'}`);
})().catch(e => { console.error(e); process.exit(1); });
