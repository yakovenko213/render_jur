// Автотести агрегації витрат: node functions/test_costs.cjs
const core = require('./costs_core.cjs');
let failed = 0;
function check(name, cond) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  if (!cond) failed++;
}
const docs = [
  { timestamp: Date.parse('2026-11-01T10:00:00Z'), model: 'gpt-4o-mini', purpose: 'answer', input: 100, output: 50, usd: 0.5, uah: 20 },
  { timestamp: Date.parse('2026-11-01T10:30:00Z'), model: 'gpt-4o-mini', purpose: 'free_trial', input: 100, output: 50, usd: 0.25, uah: 10 },
  { timestamp: Date.parse('2026-11-01T11:00:00Z'), model: 'gpt-4o-mini', purpose: 'router', input: 10, output: 5, usd: 0.1, uah: 4 },
  { timestamp: Date.parse('2026-11-02T12:00:00Z'), model: 'gpt-4o', purpose: 'answer', input: 200, output: 100, usd: 1.5, uah: 60 },
  { timestamp: Date.parse('2026-11-02T13:00:00Z'), model: 'gpt-4o', purpose: 'answer', input: 10, output: 5, usd: 0.2, uah: 8, error: 'oops' }
];
const fromMs = Date.parse('2026-11-01T00:00:00Z');
const toMs = Date.parse('2026-11-03T00:00:00Z');
const out = core.aggregate(docs, { fromMs, toMs, fromDate: '2026-11-01', lastDate: '2026-11-02', group: 'day' });
const sum = arr => arr.reduce((a, x) => a + x.costUsd, 0);
const sumUah = arr => arr.reduce((a, x) => a + x.costUah, 0);

// 1. Інваріант сум
check('1a by_model = summary (usd)', Math.abs(sum(out.byModel) - out.summary.costUsd) < 0.000001);
check('1b series = summary (usd)', Math.abs(sum(out.series) - out.summary.costUsd) < 0.000001);
check('1c by_model = summary (uah)', Math.abs(sumUah(out.byModel) - out.summary.costUah) < 0.000001);
check('1d series = summary (uah)', Math.abs(sumUah(out.series) - out.summary.costUah) < 0.000001);

// 2. Середнє = витрата ÷ питань (зважене, усі виклики)
check('2 avg = total/questions', out.summary.avgUsd === core.round6(out.summary.costUsd / 3) && out.summary.avgUah === core.round6(out.summary.costUah / 3));

// 3. Границі доби за Києвом (перехід на літній час 2026-03-29)
const kyivMidnight = Date.parse('2026-03-28T22:00:00Z');
const kyivMidnightNext = Date.parse('2026-03-29T21:00:00Z');
const dstDoc = [
  { timestamp: Date.parse('2026-03-28T20:30:00Z'), model: 'm', purpose: 'answer', input: 1, output: 1, usd: 1, uah: 1 },
  { timestamp: Date.parse('2026-03-28T22:30:00Z'), model: 'm', purpose: 'answer', input: 1, output: 1, usd: 2, uah: 2 }
];
const dstOut = core.aggregate(dstDoc, { fromMs: kyivMidnight, toMs: kyivMidnightNext, fromDate: '2026-03-29', lastDate: '2026-03-29', group: 'day' });
check('3a Kyiv day crosses DST', dstOut.series.length === 1 && dstOut.series[0].bucket === '2026-03-29' && dstOut.series[0].questions === 1 && dstOut.series[0].costUsd === 2);
const weekOut = core.aggregate(docs, { fromMs, toMs, fromDate: '2026-11-01', lastDate: '2026-11-08', group: 'week' });
check('3b week starts Monday', weekOut.series.every(s => s.bucket === core.mondayOf(s.bucket)));

// 4. Порожній період і невалідний діапазон
const empty = core.aggregate([], { fromMs, toMs, fromDate: '2026-11-01', lastDate: '2026-11-02', group: 'day' });
check('4a empty: zeros', empty.summary.questions === 0 && empty.summary.costUsd === 0);
check('4b empty: avg null', empty.summary.avgUsd === null && empty.summary.avgUah === null);
check('4c empty: series has buckets', empty.series.length === 2);
check('4d from > to rejected', !core.validateRange('2026-11-05', '2026-11-01').ok);
check('4e > 366 days rejected', !core.validateRange('2026-01-01', '2027-01-02').ok);

// 5. Router: збільшує витрату, не збільшує питань
const answerOnly = core.aggregate(docs.filter(d => d.purpose === 'answer'), { fromMs, toMs, fromDate: '2026-11-01', lastDate: '2026-11-02', group: 'day' });
check('5 router adds cost, not questions', out.summary.costUsd > answerOnly.summary.costUsd && out.summary.questions === answerOnly.summary.questions + 1);

// 6. Помилки враховуються у витраті, але не в питаннях
check('6 errors counted in cost', out.summary.errors === 1 && out.summary.questions === 3);
check('6b free trial purpose separate', out.summary.byPurpose.free_trial.calls === 1 && out.summary.byPurpose.free_trial.costUsd === 0.25);

// 7. Аналіз фото: окремий пункт витрат, не збільшує питань і не впливає на середню на питання
const vdocs = docs.concat([
  { timestamp: Date.parse('2026-11-02T14:00:00Z'), model: 'google/gemini-3.7-flash', purpose: 'vision', input: 2000, output: 500, usd: 0.004, uah: 0.16 },
  { timestamp: Date.parse('2026-11-02T15:00:00Z'), model: 'google/gemini-3.7-flash', purpose: 'vision', input: 0, output: 0, usd: 0, uah: 0, error: 'bad' }
]);
const vout = core.aggregate(vdocs, { fromMs, toMs, fromDate: '2026-11-01', lastDate: '2026-11-02', group: 'day' });
check('7a photos counted (errors excluded)', vout.summary.photos === 1);
check('7b vision cost separate', vout.summary.visionUsd === 0.004 && vout.summary.visionUah === 0.16);
check('7c vision adds to total, not to questions', Math.abs(vout.summary.costUsd - out.summary.costUsd - 0.004) < 1e-9 && vout.summary.questions === 3);
check('7d avg per question excludes vision', vout.summary.avgUsd === out.summary.avgUsd && vout.summary.avgUah === out.summary.avgUah);
const vm = vout.byModel.find(m => m.model === 'google/gemini-3.7-flash');
check('7e by_model vision fields', vm && vm.photos === 1 && vm.visionCostUsd === 0.004 && vm.costUsd === 0.004);
check('7f series vision fields', vout.series[1].photos === 1 && vout.series[1].visionUah === 0.16 && vout.series[0].photos === 0);
check('7g invariants still hold with vision', Math.abs(sum(vout.byModel) - vout.summary.costUsd) < 1e-9 && Math.abs(sum(vout.series) - vout.summary.costUsd) < 1e-9);
check('7h no vision -> zeros', out.summary.photos === 0 && out.summary.visionUsd === 0);

process.exit(failed ? 1 : 0);
