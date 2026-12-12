'use strict';
const qstats = require('./stats_questions.cjs');
const { Timestamp: FsTimestamp, FieldValue: FsFieldValue } = require('firebase-admin/firestore');

const TOPICS = new Set(['Трудове право','Сімейне право','Цивільне право та борги','Спадщина','Нерухомість, житло й земля','Права споживачів','Податки та ФОП','Адміністративні питання та штрафи','Кримінальне право та процес','Військове та мобілізація','Соціальні виплати та допомога','Документи та реєстрації','Інше юридичне','Поза темою']);
const INTENTS = new Set(['питання про права','запит на документ (проєкт)','перевірка документа чи ситуації','уточнення до попереднього','поза темою']);
const COMPLEXITY = new Set(['проста','середня','складна']);

const stripHtml = s => String(s||'').replace(/<[^>]+>/g,'');

// Personal data masking with Luhn for cards and simple TIN (ІПН) validation
const luhn = digits => {
  const arr = String(digits).replace(/\D/g,'').split('').reverse().map(n=>Number(n));
  if (!arr.length) return false;
  const sum = arr.reduce((acc,d,i)=>acc + (i%2? ((d*2>9)?d*2-9:d*2):d),0);
  return sum%10===0;
};

// Basic check for UA TIN (10 digits). If unsure — treat as TIN to over-mask.
const isUaTin = s => /^\d{10}$/.test(s);

const maskPersonal = text => {
  let t = String(text||'');
  // emails
  t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
  // phones (UA and generic sequences length>=9)
  t = t.replace(/(?:\+?380|0)\d{9}\b/g, '[phone]');
  // cards (13-19 digits with spaces or dashes)
  t = t.replace(/\b(?:\d[ -]?){13,19}\b/g, m => luhn(m) ? '[card]' : m);
  // TIN
  t = t.replace(/\b\d{10}\b/g, m => isUaTin(m) ? '[tin]' : m);
  // Simple passport patterns (series+number)
  t = t.replace(/\b[A-ЯІЇЄҐ]{2}\s?\d{6}\b/gi, '[passport]');
  return t;
};

const normalizeSubtopic = s => String(s||'').trim().toLowerCase().replace(/\s+/g,' ').slice(0,80);

const normalizeEnum = (value, allowed, fallback) => allowed.has(String(value||'').trim()) ? String(value).trim() : fallback;

const insightId = (telegramId, messageId) => `${String(telegramId)}_${String(messageId)}`;

const readClassifierSettings = async (db) => {
  const snap = await db.collection('settings').doc('telegramAi').get().catch(()=>null);
  const d = snap?.data()||{};
  return {
    provider: 'openrouter',
    apiKey: String(d.apiKey||'').trim(),
    model: String(d.classifierModel||'openai/gpt-4o-mini').trim(),
    dailyLimit: Number(d.classifierLimitPerDay||2000)
  };
};

const kyivDate = (ms) => new Intl.DateTimeFormat('uk-UA',{ timeZone:'Europe/Kyiv'}).formatToParts(new Date(ms)).reduce((a,p)=>{if(p.type==='year')a.y=p.value;if(p.type==='month')a.m=p.value;if(p.type==='day')a.d=p.value;return a;},{y:'',m:'',d:''});

const kyivDateStr = (ms) => { const p=kyivDate(ms); return `${p.y}-${String(p.m).padStart(2,'0')}-${String(p.d).padStart(2,'0')}`; };

async function classifyUserMessage({ admin, getDb }, { telegramId, messageId, data, dataRoot }, recordUsage){
  const db = getDb();
  const text = String(data.text||'').trim();
  if (!text) return;
  // Службові команди й кнопки меню — не питання до юриста.
  if (/^\/|^(мій баланс|перевірити баланс питань|поновити тариф|докупити пакет)$/i.test(text)) return;
  // Check chat mode
  const chat = await db.collection('telegramChats').doc(String(telegramId)).get().catch(()=>null);
  if (chat?.exists && (chat.data().mode||'ai') !== 'ai') return;

  const id = insightId(telegramId, messageId);
  const ref = db.collection('questionInsights').doc(id);
  const snap = await ref.get().catch(()=>null);
  const prevData = snap?.data()||null;
  if (prevData && (prevData.status==='done' || Number(prevData.retries||0)>=3)) return;

  const settings = await readClassifierSettings(db);
  // Daily limit
  const today = kyivDateStr(Date.now());
  const limitRef = db.collection(dataRoot+'/classifierDaily').doc(today);
  const allowed = await db.runTransaction(async tx=>{
    const s=await tx.get(limitRef); const c=Number(s.data()?.count||0);
    if (c>=settings.dailyLimit) return false; tx.set(limitRef,{count:c+1,updatedAt:FsFieldValue.serverTimestamp()},{merge:true}); return true;
  });
  if (!allowed) { await ref.set({ status:'pending', reason:'DAILY_LIMIT' },{merge:true}); return; }

  const masked = maskPersonal(text).slice(0, 2000);
  // Build prompt
  const system = 'Класифікуй юридичне питання українською. Поверни чистий JSON за схемою: {"topic":"...","subtopic":"...","intent":"...","complexity":"проста|середня|складна","hasDeadline":true|false,"highStakes":true|false,"summaryMasked":"<=120 chars","status":"done"}. Тема з цього списку: Трудове право; Сімейне право; Цивільне право та борги; Спадщина; Нерухомість, житло й земля; Права споживачів; Податки та ФОП; Адміністративні питання та штрафи; Кримінальне право та процес; Військове та мобілізація; Соціальні виплати та допомога; Документи та реєстрації; Інше юридичне; Поза темою. subtopic коротко (2–4 слова). summaryMasked без персональних даних.';
  let result=null, cost=null, tokens={input:0,output:0};
  try{
    if (!settings.apiKey) throw new Error('NO_API_KEY');
    const payload = { model: settings.model, temperature:0, max_tokens:300, messages:[{role:'system',content:system},{role:'user',content:masked}] };
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions',{ method:'POST', headers:{'content-type':'application/json', authorization:`Bearer ${settings.apiKey}`}, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
    const dataResp = await r.json();
    if (!r.ok) throw new Error(dataResp?.error?.message||'OpenRouter');
    const txt = String(dataResp.choices?.[0]?.message?.content||'').trim();
    tokens = { input: Number(dataResp.usage?.prompt_tokens)||0, output: Number(dataResp.usage?.completion_tokens)||0 };
    try{ result = JSON.parse(txt.replace(/^```(?:json)?\s*|\s*```$/g,'')); }catch{ result=null }
    cost = (typeof dataResp?.usage?.cost==='number')?Number(dataResp.usage.cost):null;
  }catch(e){
    // set pending with retry; причину логуємо (без тексту питання)
    console.warn('classifyUserMessage failed:', String(e && e.message || e).slice(0, 200));
    await ref.set({ createdAt: FsTimestamp.now(), telegramId:String(telegramId), messageId:String(messageId), status:'pending', retries: FsFieldValue.increment(1), textLen: text.length }, { merge:true });
    return;
  } finally {
    try{ await recordUsage({ provider:'openrouter' }, settings.model, tokens, null, null, { purpose:'classification', realCostUsd: cost }); }catch{}
  }

  const normTopic = normalizeEnum(result?.topic, TOPICS, 'Інше юридичне');
  const normIntent = normalizeEnum(result?.intent, INTENTS, 'питання про права');
  const normComplexity = normalizeEnum(result?.complexity, COMPLEXITY, 'середня');
  const subtopic = normalizeSubtopic(result?.subtopic||'');
  const summaryMasked = String(result?.summaryMasked||'').slice(0,120);

  const nowTs = FsTimestamp.now();
  const createdMs = (data.createdAt?.toMillis ? data.createdAt.toMillis() : Date.now());
  const kyivDay = kyivDateStr(createdMs);
  const hourKyiv = String(new Intl.DateTimeFormat('en-GB',{ hour:'2-digit', hourCycle:'h23', timeZone:'Europe/Kyiv' }).format(new Date(createdMs))).padStart(2,'0');
  // День тижня за Києвом: 1 (пн) … 7 (нд). Intl не підтримує weekday:'numeric', тому беремо англійську коротку назву.
  const dowKyiv = ({ Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6, Sun:7 })[new Intl.DateTimeFormat('en-US',{ weekday:'short', timeZone:'Europe/Kyiv' }).format(new Date(createdMs))] || 0;
  const doc = {
    createdAt: data.createdAt || nowTs,
    classifiedAt: nowTs,
    telegramId: String(telegramId),
    messageCreatedAt: data.createdAt||null,
    topic: normTopic, subtopic, intent: normIntent, complexity: normComplexity,
    hasDeadline: !!result?.hasDeadline, highStakes: !!result?.highStakes,
    summaryMasked,
    status: 'done', retries: Number((prevData?.retries)||0),
    effectiveTopic: normTopic
  };
  // Транзакція: усі читання — до записів (вимога Firestore). Лічильники — вкладеними об'єктами: set(merge) не трактує
  // ключі з крапкою як шлях, тому "byTopic.Тема" створювало б поле з крапкою в назві, яке не читається при агрегації.
  const dailyRef = db.collection(dataRoot + '/questionStatsDaily').doc(kyivDay);
  await db.runTransaction(async tx => {
    const cur = await tx.get(ref);
    const dailySnap = await tx.get(dailyRef);
    const was = cur.exists ? cur.data() : null;
    const firstDone = !(was && was.status === 'done');
    tx.set(ref, doc, { merge: true });
    if (!firstDone) return;
    const inc = FsFieldValue.increment(1);
    const tops = dailySnap.exists && dailySnap.data().topSubtopics ? dailySnap.data().topSubtopics : {};
    const key = qstats.sanitizeKey(`${doc.subtopic||'—'}|${normTopic}`);
    const MAX = 200;
    const target = (!tops[key] && Object.keys(tops).length >= MAX) ? 'інші' : key;
    tx.set(dailyRef, {
      date: kyivDay, tz: 'Europe/Kyiv', total: inc,
      byTopic: { [qstats.sanitizeKey(normTopic)]: inc }, byIntent: { [qstats.sanitizeKey(normIntent)]: inc }, byComplexity: { [normComplexity]: inc },
      byHour: { [hourKyiv]: inc }, byDow: { [String(dowKyiv)]: inc }, topSubtopics: { [target]: inc },
      ...(doc.highStakes ? { riskCount: inc } : {}),
      ...(normIntent === 'запит на документ (проєкт)' ? { docRequestsCount: inc } : {})
    }, { merge: true });
  });
}

async function attachAnswerFlags({ admin, getDb }, { telegramId, messageId, data, dataRoot }){
  const db = getDb();
  const replyTo = String(data.replyToMessageId||'').trim();
  if (!replyTo) return;
  const id = insightId(telegramId, replyTo);
  const ref = db.collection('questionInsights').doc(id);
  const text = stripHtml(String(data.text||''));
  const hasUrl = /https?:\/\//i.test(text);
  const flags = new Set();
  if (!hasUrl) flags.add('noSources');
  if (/не\s+перевірен/i.test(text)) flags.add('unverified');
  if (/не вдалося перевірити/i.test(text)) flags.add('linksRemoved');
  if (/…$/.test(text)) flags.add('truncated');
  if (/Актуальність законодавства онлайн не перевірено/i.test(text)) flags.add('fallbackNoSearch');
  const patch = {
    answerFlags: Array.from(flags),
    fl_noSources: flags.has('noSources'),
    fl_unverified: flags.has('unverified'),
    fl_linksRemoved: flags.has('linksRemoved'),
    fl_truncated: flags.has('truncated'),
    fl_fallbackNoSearch: flags.has('fallbackNoSearch'),
    model: (data.meta && data.meta.model) ? String(data.meta.model) : null,
    answerLength: text.length
  };
  await ref.set(patch, { merge: true });
}

module.exports = { classifyUserMessage, attachAnswerFlags, maskPersonal, insightId, TOPICS };
