// Playwright: використовує встановлений Microsoft Edge (без завантаження браузерів) і локальний сервер з tests/serve.js.
const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.js/,
  timeout: 90000,
  workers: 1,
  reporter: [['list']],
  use: { channel: 'msedge', headless: true, baseURL: 'http://127.0.0.1:4173', viewport: { width: 1400, height: 900 } },
  webServer: { command: 'node serve.js', cwd: __dirname, url: 'http://127.0.0.1:4173/admin', reuseExistingServer: true, timeout: 20000 }
});
