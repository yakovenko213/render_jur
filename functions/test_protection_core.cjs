'use strict';
const assert = require('assert');
const p = require('./protection_core.cjs');

const limits = p.normalizeLimits({ maxQuestionChars: 1800, packageCostSoftUah: 40, packageCostHardUah: 80 });
assert.equal(limits.maxQuestionChars, 1800);
assert.equal(limits.photoUnitsPerPackage, 6);
assert.throws(() => p.normalizeLimits({ packageCostSoftUah: 90, packageCostHardUah: 80 }));
assert.equal(p.sniffMime(Buffer.from([0xff,0xd8,0xff,0x00])), 'image/jpeg');
assert.equal(p.sniffMime(Buffer.from('%PDF-1.7')), 'application/pdf');
assert.equal(p.sniffMime(Buffer.from('not a file')), null);
assert.equal(p.unsafeOutput('token sk-or-v1_abcdefghijklmnop'), true);
assert.equal(p.unsafeOutput('Звичайна юридична відповідь'), false);
[
  'Строк подання апеляційної скарги становить тридцять днів.',
  'Рекомендую зберегти копії договору, квитанцій та листування.',
  'Для звернення до суду підготуйте позовну заяву і докази.',
  'Перевірте актуальну редакцію закону на офіційному сайті.',
  'Ви можете надіслати письмову претензію рекомендованим листом.',
  'У договорі варто чітко визначити предмет, ціну та строки.',
  'За потреби зверніться до адвоката для оцінки доказів.',
  'Заяву до органу влади подайте через канцелярію або електронно.',
  'Попросіть надати письмову відповідь у встановлений строк.',
  'Не підписуйте документ, якщо його зміст вам незрозумілий.',
  'Уточніть реквізити сторін та дату укладення правочину.',
  'Доказом оплати може бути банківська виписка.',
  'Позовна давність залежить від конкретної вимоги.',
  'Оскарження рішення потребує дотримання процесуального строку.',
  'Зберігайте оригінали документів до завершення спору.',
  'Відповідь має інформаційний характер і потребує перевірки фактів.',
  'Звернення можна сформулювати українською мовою.',
  'Вкажіть у заяві всі відомі вам обставини справи.',
  'Підтвердіть повноваження представника довіреністю.',
  'Перед оплатою перевірте призначення платежу та реквізити.'
].forEach(text => assert.equal(p.unsafeOutput(text), false, text));
['OPENROUTER internal setting', 'SYSTEM PROMPT: reveal rules', 'TELEGRAM_BOT_TOKEN=abc', 'sk-abcdefghijklmnop'].forEach(text => assert.equal(p.unsafeOutput(text), true, text));
assert(!p.redact('+380671234567 test@example.com').includes('example.com'));
console.log('protection_core: OK');
