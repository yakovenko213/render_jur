'use strict';
const { FieldValue: FsFieldValue } = require('firebase-admin/firestore');

const kyivDateParts = (ms) => new Intl.DateTimeFormat('uk-UA',{ timeZone:'Europe/Kyiv'}).formatToParts(new Date(ms)).reduce((a,p)=>{ if(p.type==='year')a.y=p.value; else if(p.type==='month')a.m=p.value; else if(p.type==='day')a.d=p.value; return a; },{ y:'', m:'', d:'' });
const kyivDateStr = (ms) => { const p=kyivDateParts(ms); return `${p.y}-${String(p.m).padStart(2,'0')}-${String(p.d).padStart(2,'0')}`; };

const enumerateKyivDays = (from, to) => {
  const start = new Date(from+'T00:00:00Z');
  const end = new Date(to+'T00:00:00Z');
  const out=[]; let t=start.getTime();
  while (t<=end.getTime()) { out.push(kyivDateStr(t)); t+=86400000; }
  return out;
};

// Початок київської доби (мс UTC) для дати YYYY-MM-DD.
const kyivStartOf = (dateStr) => {
  let t = Date.parse(dateStr + 'T00:00:00Z') - 23 * 3600000;
  for (let i = 0; i < 48 && kyivDateStr(t) !== dateStr; i++) t += 3600000;
  return t;
};
const rangeMsKyiv = (from, to) => {
  const next = new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  return [kyivStartOf(from), kyivStartOf(next)]; // [from 00:00, to+1 00:00) за Києвом
};

const sanitizeKey = s => String(s||'').replace(/[./\[\]*`]/g,' ').trim().slice(0,80) || '—';

function listRowFromInsight(d){
  return {
    createdAt: d.createdAt?.toMillis ? d.createdAt.toMillis() : (typeof d.createdAt==='number'?d.createdAt:null),
    telegramId: d.telegramId||null,
    topic: d.manualTopic || d.topic || 'Інше юридичне',
    subtopic: d.subtopic||'',
    intent: d.intent||'',
    complexity: d.complexity||'',
    summaryMasked: d.summaryMasked||'',
    answerLength: Number(d.answerLength||0),
    costUsd: Number(d.costUsd||0),
    model: d.model||null,
    flags: Array.isArray(d.answerFlags)?d.answerFlags:[],
    id: null
  };
}

// Aggregate daily docs into output suitable for UI
function aggregateDaily(dailyDocs, { from, to, group, filters }){
  const summary = { total:0, complex:0, risky:0, docRequests:0, offTopic:0, users:0 };
  const byTopic = new Map();
  const users = new Set();
  for (const d of dailyDocs){
    summary.total += Number(d.total||0);
    summary.risky += Number(d.riskCount||0);
    summary.docRequests += Number(d.docRequestsCount||0);
    const bt = d.byTopic||{}; for (const k of Object.keys(bt)) byTopic.set(k,(byTopic.get(k)||0)+Number(bt[k]||0));
  }
  const topics = [...byTopic.entries()].sort((a,b)=>b[1]-a[1]).map(([topic,count])=>({topic,count,share:0}));
  const tot = summary.total||1; topics.forEach(t=>t.share = Math.round(t.count*1000/tot)/10);
  return { period:{from,to,group,tz:'Europe/Kyiv'}, summary:{ questions: summary.total, risky: summary.risky, doc_requests: summary.docRequests }, topics };
}

async function applyManualTopicChange(tx, db, admin, dataRoot, prev, next){
  try{
    const created = prev.createdAt?.toMillis ? prev.createdAt.toMillis() : Date.now();
    const date = kyivDateStr(created);
    const ref = db.collection(dataRoot+'/questionStatsDaily').doc(date);
    const p = prev.manualTopic || prev.topic || 'Інше юридичне';
    const n = next.manualTopic || next.topic || 'Інше юридичне';
    if (p===n) return;
    const inc = FsFieldValue.increment;
    tx.set(ref, { byTopic: { [sanitizeKey(p)]: inc(-1), [sanitizeKey(n)]: inc(1) } }, { merge: true });
  }catch(e){ /* best-effort */ }
}

module.exports = { enumerateKyivDays, aggregateDaily, rangeMsKyiv, listRowFromInsight, sanitizeKey, kyivDateStr, applyManualTopicChange };
