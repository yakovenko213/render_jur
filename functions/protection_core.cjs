'use strict';

// Pure, testable primitives for Telegram request protection. Firestore access stays in index.js.
const DEFAULT_LIMITS = Object.freeze({
  maxQuestionChars: 1500, maxCaptionChars: 1500,
  photoUnitsPerPackage: 6, photoUnitsPerMessage: 3, pdfMaxPages: 5, fileMaxMb: 10,
  allowedMime: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
  imageMaxSidePx: 1568, imageJpegQuality: 80,
  legalQuestionsPerHour: 6, msgPerMinute: 8, floodPauseSeconds: 120,
  searchesPerPackage: 20, packageCostSoftUah: 40, packageCostHardUah: 80, requestCostAlertUah: 8,
  dailyAiBudgetUsd: 15, budgetWarnPercent: 80,
  invoicesPerHour: 5, maxPendingInvoices: 3,
  llmTimeoutSec: 60, visionTimeoutSec: 90, llmRetries: 1, processingLockTtlSec: 180,
  messageRetentionDays: 0, emergencyMode: false,
  flags: { costAccounting: false, packageBudget: false, dailyBudget: false, albumAggregation: false, pdfVision: false, telegramDeliveryRetry: false, invoiceLimits: false, phoneIndex: false },
  texts: {
    unsupported: 'Я можу працювати з текстом, фото й PDF.',
    fileTooLarge: 'Файл завеликий. Надішліть файл меншого розміру.',
    tooManyPages: 'Надішліть до 5 сторінок або опишіть суть текстом.',
    photoLimit: 'Ліміт фото й сторінок у вашому пакеті вичерпано. Опишіть документ текстом, і я допоможу.',
    rateLimited: 'Забагато повідомлень. Будь ласка, зачекайте трохи.',
    processing: 'Я ще готую відповідь на попереднє питання.',
    shortened: 'Відповідь скорочено: можу деталізувати наступним повідомленням.',
    technical: 'Сталася технічна помилка, запитання не списано. Спробуйте ще раз.',
    attention: 'Ваше звернення передано адміністратору, відповімо в цьому чаті.'
  }
});

const NUMBER_RULES = {
  maxQuestionChars:[1,10000], maxCaptionChars:[1,10000], photoUnitsPerPackage:[0,100], photoUnitsPerMessage:[0,20], pdfMaxPages:[1,100], fileMaxMb:[1,100],
  imageMaxSidePx:[320,4096], imageJpegQuality:[30,100], legalQuestionsPerHour:[1,100], msgPerMinute:[1,120], floodPauseSeconds:[10,3600], searchesPerPackage:[0,1000],
  packageCostSoftUah:[0,10000], packageCostHardUah:[1,20000], requestCostAlertUah:[0,10000], dailyAiBudgetUsd:[1,10000], budgetWarnPercent:[1,99],
  invoicesPerHour:[1,50], maxPendingInvoices:[1,20], llmTimeoutSec:[5,180], visionTimeoutSec:[5,300], llmRetries:[0,3], processingLockTtlSec:[30,900], messageRetentionDays:[0,3650]
};

const clone = value => JSON.parse(JSON.stringify(value));
const normalizeLimits = value => {
  const inValue = value && typeof value === 'object' ? value : {};
  const out = clone(DEFAULT_LIMITS);
  for (const [key, [min, max]] of Object.entries(NUMBER_RULES)) {
    const n = Number(inValue[key]);
    if (Number.isFinite(n) && n >= min && n <= max) out[key] = Number.isInteger(DEFAULT_LIMITS[key]) ? Math.floor(n) : n;
  }
  if (Array.isArray(inValue.allowedMime)) {
    const allowed = inValue.allowedMime.filter(m => DEFAULT_LIMITS.allowedMime.includes(String(m))).map(String);
    if (allowed.length) out.allowedMime = [...new Set(allowed)];
  }
  if (typeof inValue.emergencyMode === 'boolean') out.emergencyMode = inValue.emergencyMode;
  if (inValue.flags && typeof inValue.flags === 'object') for (const key of Object.keys(out.flags)) if (typeof inValue.flags[key] === 'boolean') out.flags[key] = inValue.flags[key];
  if (inValue.texts && typeof inValue.texts === 'object') for (const key of Object.keys(out.texts)) {
    if (typeof inValue.texts[key] === 'string' && inValue.texts[key].trim() && inValue.texts[key].length <= 500) out.texts[key] = inValue.texts[key].trim();
  }
  if (out.packageCostHardUah < out.packageCostSoftUah) throw new Error('packageCostHardUah must be >= packageCostSoftUah');
  return out;
};

const sniffMime = buffer => {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (b.length >= 12 && b.subarray(0,4).toString() === 'RIFF' && b.subarray(8,12).toString() === 'WEBP') return 'image/webp';
  if (b.length >= 5 && b.subarray(0,5).toString() === '%PDF-') return 'application/pdf';
  return null;
};
const redact = value => String(value || '')
  .replace(/\b(?:\+?380|0)\d{9}\b/g, '[phone]')
  .replace(/\b\d{8,10}\b/g, '[number]')
  .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, '[email]')
  .replace(/\b(?:\d[ -]?){13,19}\b/g, '[card]');
const unsafeOutput = text => /(?:sk-(?:or-)?[A-Za-z0-9_-]{12,}|OPENROUTER|\bSYSTEM\s*(?:PROMPT|INSTRUCTION)\b|LAWYER_PROMPT_PATH|TELEGRAM_BOT_TOKEN)/i.test(String(text || ''));

module.exports = { DEFAULT_LIMITS, NUMBER_RULES, normalizeLimits, sniffMime, redact, unsafeOutput };
