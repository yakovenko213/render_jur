'use strict';
// Pure aggregation core for AI cost statistics. TZ: Europe/Kyiv.

const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' });

function kyivDate(ms) {
  return dateFmt.format(new Date(ms));
}

function nextDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

function bucketKeyOf(dateStr, group) {
  if (group === 'month') return dateStr.slice(0, 7);
  if (group === 'week') return mondayOf(dateStr);
  return dateStr;
}

function num(v) {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

function validateRange(fromDate, toDate) {
  const rx = /^\d{4}-\d{2}-\d{2}$/;
  if (!rx.test(String(fromDate || '')) || !rx.test(String(toDate || ''))) return { ok: false, error: 'Dates must be YYYY-MM-DD.' };
  if (fromDate > toDate) return { ok: false, error: 'From date must not be after to date.' };
  const fromMs = Date.parse(fromDate + 'T00:00:00Z');
  const toMs = Date.parse(toDate + 'T00:00:00Z');
  if (Math.round((toMs - fromMs) / 86400000) + 1 > 366) return { ok: false, error: 'Range must not exceed 366 days.' };
  return { ok: true };
}

function aggregate(docs, opts) {
  const group = opts.group === 'week' || opts.group === 'month' ? opts.group : 'day';
  const summary = { questions: 0, errors: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, costUah: 0, avgUsd: null, avgUah: null };
  const models = new Map();
  const seriesMap = new Map();
  for (const d of docs) {
    const ts = num(d.timestamp);
    if (ts < opts.fromMs || ts >= opts.toMs) continue;
    const key = bucketKeyOf(kyivDate(ts), group);
    const model = String(d.model || 'unknown');
    const isError = d.error ? true : false;
    const inTok = num(d.input);
    const outTok = num(d.output);
    const usd = num(d.usd);
    const uah = num(d.uah);
    summary.tokensIn += inTok;
    summary.tokensOut += outTok;
    summary.costUsd += usd;
    summary.costUah += uah;
    if (isError) summary.errors += 1;
    let m = models.get(model);
    if (!m) { m = { calls: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, costUah: 0 }; models.set(model, m); }
    m.calls += 1;
    m.tokensIn += inTok;
    m.tokensOut += outTok;
    m.costUsd += usd;
    m.costUah += uah;
    let b = seriesMap.get(key);
    if (!b) { b = { questions: 0, costUsd: 0, costUah: 0, byModel: {} }; seriesMap.set(key, b); }
    if (d.purpose === 'answer' && !isError) {
      summary.questions += 1;
      b.questions += 1;
    }
    b.costUsd += usd;
    b.costUah += uah;
    const mb = b.byModel[model] || (b.byModel[model] = { costUsd: 0, costUah: 0 });
    mb.costUsd += usd;
    mb.costUah += uah;
  }
  summary.costUsd = round6(summary.costUsd);
  summary.costUah = round6(summary.costUah);
  summary.avgUsd = summary.questions > 0 ? round6(summary.costUsd / summary.questions) : null;
  summary.avgUah = summary.questions > 0 ? round6(summary.costUah / summary.questions) : null;
  const byModel = [];
  for (const entry of models) {
    const m = entry[1];
    byModel.push({ model: entry[0], calls: m.calls, tokensIn: m.tokensIn, tokensOut: m.tokensOut, costUsd: round6(m.costUsd), costUah: round6(m.costUah), avgUsd: m.calls > 0 ? round6(m.costUsd / m.calls) : 0, avgUah: m.calls > 0 ? round6(m.costUah / m.calls) : 0 });
  }
  byModel.sort((a, b) => b.costUah - a.costUah);
  for (const m of byModel) {
    m.share = summary.costUsd > 0 ? round6(m.costUsd / summary.costUsd * 100) : 0;
  }
  const buckets = [];
  let cur = opts.fromDate;
  const seen = new Set();
  while (cur && cur <= opts.lastDate) {
    const key = bucketKeyOf(cur, group);
    if (!seen.has(key)) { seen.add(key); buckets.push(key); }
    cur = nextDate(cur);
  }
  const series = [];
  for (const key of buckets) {
    const b = seriesMap.get(key) || { questions: 0, costUsd: 0, costUah: 0, byModel: {} };
    const flat = { bucket: key, questions: b.questions, costUsd: round6(b.costUsd), costUah: round6(b.costUah), byModel: {} };
    for (const model of Object.keys(b.byModel)) {
      flat.byModel[model] = { costUsd: round6(b.byModel[model].costUsd), costUah: round6(b.byModel[model].costUah) };
    }
    series.push(flat);
  }
  return { summary, byModel, series };
}

module.exports = { kyivDate, nextDate, mondayOf, bucketKeyOf, num, round6, validateRange, aggregate };
