// Баланс тегів і дублікати id через html-validate (використовується і в діагностиці, і в тесті).
const { HtmlValidate } = require('html-validate');
const fs = require('fs');
async function validate(file) {
  const hv = new HtmlValidate({ root: true, rules: { 'close-order': 'error', 'no-dup-id': 'error', 'void-style': 'off', 'no-unclosed': 'off' } });
  const report = await hv.validateString(fs.readFileSync(file, 'utf8'), file);
  return report.results.flatMap(r => r.messages.map(m => `${m.ruleId} @${m.line}:${m.column} ${m.message}`));
}
module.exports = { validate };
if (require.main === module) validate(process.argv[2]).then(m => { console.log(process.argv[2], 'errors:', m.length); m.slice(0, 20).forEach(x => console.log('  ' + x)); });
