# Telegram-підключення

Інтеграція працює через Firebase Cloud Functions. Токен бота не зберігається у браузері або репозиторії.

1. У каталозі проєкту встановити залежності: `cd functions && npm install`.
2. Створити секрети Firebase:
   `firebase functions:secrets:set TELEGRAM_BOT_TOKEN`
   `firebase functions:secrets:set TELEGRAM_WEBHOOK_SECRET`
3. Розгорнути функції: `firebase deploy --only functions`.
4. Після розгортання встановити webhook, замінивши значення у командах:
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://europe-west1-cab-jurista.cloudfunctions.net/telegramWebhook&secret_token=<SECRET>`

Клієнт надсилає `/start` — створюється запис у колекції `telegramClients`, де ключовим ідентифікатором є Telegram ID. Для прив’язки до заздалегідь створеного профілю можна використовувати `/start <clientId>` (наприклад `/start client_123`).

Функція `listTelegramClients` доступна авторизованому користувачу вебкабінету й повертає список клієнтів для адміністративного інтерфейсу.

## Автоматичні відповіді ШІ

1. Відкрийте [`functions/telegram_ai_prompt.txt`](functions/telegram_ai_prompt.txt) і замініть шаблон власним системним промптом.
2. У кабінеті відкрийте «Налаштування», виберіть провайдера та збережіть API key. Він передається до захищеної callable-функції [`saveTelegramAiSettings()`](functions/index.js:112) і використовується серверним webhook.
3. Повторно розгорніть функції командою `firebase deploy --only functions`.

Після цього кожне текстове повідомлення боту (крім `/start`) передається до обраного провайдера разом з останніми повідомленнями чату. Відповідь автоматично надсилається користувачу та зберігається в чаті кабінету. Поки шаблонний промпт не замінено, автоматичні відповіді вимкнені.

У вебкабінеті розділ «Користувачі бота» (бокове меню) показує всіх підключених користувачів: ім’я, Telegram-нік, ідентифікатор клієнта, дату й час підключення (`linkedAt`) та останню активність (`updatedAt`). Список оновлюється щоразу при відкритті розділу.
