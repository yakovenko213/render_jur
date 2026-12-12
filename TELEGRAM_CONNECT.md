# Підключення основного Telegram-бота — статус і кроки

## ✅ Статус: ВСЕ ПРАЦЮЄ (розгорнуто та перевірено)

| Крок | Статус |
|------|--------|
| Firebase CLI (локально, `node_modules\.bin\firebase` v15.34.1) | ✅ працює |
| Авторизація Firebase | ✅ `ruslanyakovenko90@gmail.com` |
| Firebase-проєкт | ✅ `cab-jurista` |
| Cloud Functions API + Secret Manager API | ✅ **увімкнено** |
| Основний токен бота | ✅ збережено як Firebase Secret `TELEGRAM_BOT_TOKEN` |
| Секрети `TELEGRAM_BOT_TOKEN` / `TELEGRAM_WEBHOOK_SECRET` | ✅ створено |
| Cloud Functions (`telegramWebhook`, `listTelegramClients`) | ✅ **розгорнуто** (europe-west1) |
| Webhook бота | ✅ **встановлено** → `https://europe-west1-cab-jurista.cloudfunctions.net/telegramWebhook` |

### URL функцій
- Webhook: `https://europe-west1-cab-jurista.cloudfunctions.net/telegramWebhook`
- Callable: `https://europe-west1-cab-jurista.cloudfunctions.net/listTelegramClients`

## 🐛 Виправлений баг (401 Unauthorized)

При встановленні секретів через `echo ... | firebase functions:secrets:set` на Windows
наприкінці значення додавався `\r\n`. Функція порівнювала секрет з заголовком Telegram
без обрізання → `401`. Виправлено в [`functions/index.js`](functions/index.js):
`webhookSecret.value().trim()` та `telegramToken.value().trim()`.

## ✅ Перевірка

1. У Telegram відкрийте поточний основний бот і надішліть команду `/start`.
2. Бот має відповісти: «Вітаємо! Ваш Telegram успішно прив’язано…» з ідентифікатором клієнта.
3. Запис з’явиться у колекції `telegramClients` (Firestore) та у розділі «Користувачі бота» вебкабінету.

## 🔒 Зауваження щодо безпеки

- Токен основного бота **не зберігається** в репозиторії — він передається лише як Firebase Secret `TELEGRAM_BOT_TOKEN`.
- Якщо токен був надісланий у відкритий чат, його слід **негайно перевипустити** в @BotFather
  (`/revoke`), оновити `TELEGRAM_BOT_TOKEN`, повторно розгорнути функції та перевстановити webhook.
- Значення `TELEGRAM_WEBHOOK_SECRET` збережено у файлі `.webhook_secret.txt` (не комітіть його).
