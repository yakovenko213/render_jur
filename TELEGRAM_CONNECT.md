# Підключення Telegram-бота — статус і кроки

## ✅ Статус: ВСЕ ПРАЦЮЄ (розгорнуто та перевірено)

| Крок | Статус |
|------|--------|
| Firebase CLI (локально, `node_modules\.bin\firebase` v15.34.1) | ✅ працює |
| Авторизація Firebase | ✅ `ruslanyakovenko90@gmail.com` |
| Firebase-проєкт | ✅ `cab-jurista` |
| Cloud Functions API + Secret Manager API | ✅ **увімкнено** |
| Токен бота | ✅ **валідний** — бот `@voronetskyi_bot` (id `9168035323`) |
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

1. У Telegram напишіть боту `@voronetskyi_bot` команду `/start`.
2. Бот має відповісти: «Вітаємо! Ваш Telegram успішно прив’язано…» з ідентифікатором клієнта.
3. Запис з’явиться у колекції `telegramClients` (Firestore) та у розділі «Користувачі бота» вебкабінету.

## 🔒 Зауваження щодо безпеки

- Токен бота **не зберігається** в репозиторії — він передається лише як Firebase Secret.
- Токен бота було надіслано у чат. Рекомендується **згенерувати новий токен** у @BotFather
  (`/revoke`) та оновити секрет `TELEGRAM_BOT_TOKEN` — старий перестане діяти.
- Значення `TELEGRAM_WEBHOOK_SECRET` збережено у файлі `.webhook_secret.txt` (не комітіть його).
