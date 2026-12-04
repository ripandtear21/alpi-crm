# Сервер B — интеграции с Pipedrive

Снимок 2026-12-04, сделан с наших серверов только чтением; приватные данные убраны. Сводка — catalogue.md.

## Общая картина

| pm2 | Сервис (репозиторий) | Состояние | Трогает Pipedrive |
|---|---|---|---|
| `franch-calendar` | franch-calendar | работает (перезапуск 2026-12-04) | косвенно: шлёт события в сервис `webhooks` на сервере A |
| `aitel` | franch-aitel | работает, но почти не используется (`data/state.json` не менялся с 2026-08-07) | да, напрямую (v1) |
| `transcribe` | transcribe-franch | работает (~36 разборов в день) | да, напрямую (v1 и v2), принимает вебхук |
| `alpi` | transcribe-alpi | работает (~150 разборов в день) | да, напрямую (v1 и v2), принимает вебхук |
| `franch` | franch-platform | работает | нет |

Каждый сервис стоит за nginx на своём домене (`<host>`).

**Аккаунт Pipedrive один:** `franch.pipedrive.com`. В transcribe он задан через `PIPEDRIVE_DOMAIN`, в aitel — через `PIPEDRIVE_BASE`.
- В аккаунте живут воронки Франча (pipeline **1** «Франч») и воронки ALPI (pipelines **3, 7**).
- Поле «Канал в мессенджерах» (`41a0cd33…`) общее у обоих проектов.
- Комментарии в коде это подтверждают: «токен общий с ALPI» / «токен общий с FRANCH».

### Токены Pipedrive (только имена)
- `PIPEDRIVE_API_TOKEN` есть у трёх сервисов: franch-aitel, transcribe-franch, transcribe-alpi.
- transcribe-franch и transcribe-alpi используют один токен. Лимит общий, поэтому общий темп `PIPEDRIVE_MIN_GAP_MS` (по умолчанию 250 мс). Токен идёт в заголовке `x-api-token`.
- franch-aitel передаёт токен query-параметром `?api_token=`. Тот же это токен или другой — по коду не определить.
- `PIPEDRIVE_WEBHOOK_TOKEN` (оба transcribe) — секрет в URL входящего вебхука. Это не токен API.
- Итого: 1 аккаунт, 1–2 API-токена, 2 подписки на вебхуки.

### Cron
- `0 18 * * *` и `10 4 * * *` → `digest-cron.sh`. Дневная сводка transcribe-franch в Telegram. Вызывает только `POST /api/digest/run/...` своего сервиса. В Pipedrive не ходит.
- `5 22 * * *` и `10 4 * * *` → `alpi-digest-cron.sh`. То же для ALPI.
- `*/10 * * * *` → `alpi-sweep-cron.sh`. `POST /api/collector` у ALPI — проход сборщика по Pipedrive и Unitalk.
- `*/10 * * * *` → `deploy/wake-cron.sh` в transcribe-franch. `GET /api/jobs` своего сервиса, будит таймеры сборщика.
- В `alpi-sweep-cron.sh` и `digest-cron.sh` секреты в тексте скрипта — при переезде вынести.

---

## 1. franch-calendar — своя запись на встречи (замена Calendly)

**Назначение.** Клиент или сотрудник колл-центра бронирует консультацию. Сервис подбирает слот, создаёт событие в Google Calendar консультанта и встречу в Zoom. Шлёт письма с .ics (Resend или SMTP). Умеет отмену и перенос.

**Запуск.** pm2 `franch-calendar`, `src/index.js`, node 22. База — Postgres или PGlite. Последний коммит 2026-12-04: «Обрыв соединения с Postgres больше не роняет сервис». Разработка идёт сейчас.

**Как трогает Pipedrive.** Напрямую никак: в `src/` нет вызовов API Pipedrive. Логику Pipedrive и ManyChat намеренно не дублировали (`docs/design.md` §7).
- Сервис кладёт события в outbox. Шлёт их подписанным POST в сервис **`webhooks`** на сервере A, маршрут `POST /meetWebhookFranch`. В Pipedrive пишет уже `webhooks`.
- Отправка: `src/outbox/webhook.js:15-55`.
  - Заголовки `X-Meet-Signature` (`t=…,v1=…`, HMAC-SHA256 от `t.тело`) и `X-Meet-Event-Id`.
  - Таймаут 120 с.
  - Ответ не 2xx — повтор с растущей паузой. События одной цепочки идут строго по порядку. После N неудач подряд — алерт в Telegram.
- События: `booking.created` (`src/services/booking.js:436`), `booking.rescheduled` (`:452`), `booking.cancelled` (`:749`), `booking.updated` (`:949`; `changes: ["join_url"]` или `["zoom_failed"]`).
- Что `webhooks` делает в Pipedrive (по `docs/current-mechanism.md` и `docs/design.md` §7; код на сервере A описан отдельно):
  - ищет персону по почте, затем по телефону. Если записал сотрудник — только по телефону;
  - берёт открытую сделку в воронке «Франч» (pipeline 1) или создаёт новую: этап 8, метка **66 «Назначена встреча»**, `utm_source = ManyChat`, владелец — фиксированный менеджер отдела продаж;
  - на существующую сделку ставит метку 66, другие метки не трогает;
  - закрепляет заметку: Zoom, время по Киеву, консультант, телефон, сайт, «ID записи: …» для дедупликации;
  - при отмене снимает метку 66, открепляет старую заметку и добавляет заметку об отмене;
  - UTM (`utm_campaign/medium/content/term`, url) пишет в поля новой сделки или строкой в заметку существующей;
  - в ManyChat пишет подписчику поля встречи (Location, DateTime, Consultant, Cancel/Reschedule URL).
- От метки 66 зависит `lead-distributor` на сервере A: сделки с этой меткой не раздаются менеджерам.
- Вебхуков от Pipedrive не принимает.

**Данные.** Вход: форма записи на сайте или от колл-центра, UTM, id ManyChat, Google OAuth консультантов. Выход: Google Calendar, Zoom, почта (Resend), `webhooks` (через него Pipedrive и ManyChat), алерты в Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`).

**Конфиг (имена).** `MEET_WEBHOOK_URL`, `MEET_SIGNING_KEY`, `DATABASE_URL`, `GOOGLE_CLIENT_ID/SECRET`, `SMTP_URL`, `MAIL_FROM`, `PREVIEW`, `SECRETS_KEY`, `SESSION_SECRET`, `BASE_URL`, `PORT`. По `docs/handoff.md`, с 2026-12-02 на стороне `webhooks` пробный режим `MEET_FRANCH_DRY_RUN` выключен: записи в Pipedrive идут по-настоящему.

**Что нужно от API новой CRM** (по сути, требования к замене `webhooks`):
- контакт: поиск по email и по нормализованному телефону, создание;
- сделка: поиск открытых сделок контакта в воронке; создание с этапом, владельцем, UTM-полями и меткой;
- метки сделки: добавить и снять одну, не трогая остальные;
- заметки: создать, закрепить, открепить, найти закреплённые (дедупликация по маркеру);
- идемпотентность по `event_id` и ответ 409 «ещё обрабатывается»;
- фильтр или представление «сделки с меткой Назначена встреча» для распределителя.

---

## 2. franch-aitel — AI-обзвон сделок из фильтра (голосовой агент Newo)

**Назначение.** Оператор выбирает сохранённый фильтр сделок. Телефоны встают в очередь. Голосовой агент Newo звонит через Zadarma: не больше 2 линий, пауза 24 ч на номер, окно 9–18 по Киеву. Результат возвращается в сделку.

**Запуск.** pm2 `aitel`, `npm start`. Сайт за nginx под basic-auth. Без пароля открыт только `/api/newo/callback`, его закрывает свой секрет `NEWO_CALLBACK_SECRET`. Фоновый тикер внутри процесса, cron нет. Хранилище — файл `data/state.json`.

**Активность.** Последний коммит 2026-08-06. `data/state.json` (2,5 КБ) не менялся с 2026-08-07. Сервис запущен, но фактически стоит: это был пилот или одна-две кампании.

**Вызовы Pipedrive.** REST v1, база `PIPEDRIVE_BASE` (по умолчанию `https://franch.pipedrive.com/v1`), токен в `?api_token=`. Файл `src/lib/pipedrive.ts`.

| Метод и путь | Строка | Зачем |
|---|---|---|
| `GET /v1/filters?type=deals` | :139 | сохранённые фильтры сделок (их больше сотни) для выбора кампании |
| `GET /v1/pipelines` | :144 | справочник воронок |
| `GET /v1/stages` | :148 | справочник этапов |
| `GET /v1/deals?filter_id=&start=&limit=500` | :159 | сделки фильтра постранично; телефон из вложенного `person_id.phone[]` (`dealPhone`, :173) |
| `POST /v1/activities` | :118 | закрытая активность `type=call`, `done=true`, `deal_id`/`person_id`, `due_date`/`due_time` (UTC), `duration` HH:MM, `note` (исход, номер, длительность, кампания, итог, поля Newo `interested`/`next_step`/`callback_time`, ссылка на запись) |
| `POST /v1/notes` | :95 | заметка с расшифровкой (HTML) в сделку или контакт, только если расшифровка есть |

- Запись в CRM собрана в `src/lib/crm.ts:36-75`.
- Читаемые поля сделки: `id, title, stage_id, pipeline_id, status, value, currency, person_id{value,name,phone[]}, org_id.name, owner_name`. Пользовательские поля не используются.

**Вебхуки от Pipedrive** не принимает. Принимает callback от Newo (`POST /api/newo/callback`).

**Ошибки и лимиты.** Ответ не ok — исключение `PipedriveError`. Повторов и пауз между запросами нет. Неудачную запись в CRM можно повторить кнопкой (`CrmRetry.tsx`, `/api/calls/[id]/crm`).

**Конфиг (имена).** `PIPEDRIVE_API_TOKEN`, `PIPEDRIVE_BASE`, `NEWO_WEBHOOK_URL`, `NEWO_CALLBACK_SECRET`, `CALL_MAX_CONCURRENT`, `CALL_INTERVAL_SEC`, `CALL_COOLDOWN_HOURS`, `CALL_TIMEOUT_MIN`, `CALL_TICK_SEC`, `DRY_RUN`.

**Что нужно от API новой CRM:**
- список сохранённых фильтров и представлений сделок;
- сделки по фильтру с пагинацией и телефонами контакта в ответе;
- справочники воронок и этапов;
- создание закрытой активности «звонок»: дата и время, длительность, текст, привязка к сделке или контакту;
- создание заметки с HTML.

---

## 3. transcribe-franch — разбор звонков колл-центра Франча (pm2 `transcribe`)

**Назначение.** Каждый звонок оператора (телефония Unitalk) расшифровывается (Deepgram или ElevenLabs). LLM (Gemini или Claude) делает пересказ, карточку лида и оценку оператора. Заметка с разбором ложится в сделку Pipedrive. Поля карточки можно перенести в поля сделки. Ежедневная сводка уходит в Telegram.

**Запуск.** pm2 `transcribe`, `npm start`. Сайт за nginx под basic-auth. SQLite `data/app.db` (~120 МБ, пишется сейчас).
- Сборщик раз в `COLLECTOR_POLL_MINUTES` (30 мин). Опрос Unitalk раз в `UNITALK_POLL_MINUTES` (5 мин).
- Cron `wake-cron.sh` каждые 10 мин. Сводка — cron 18:00 и 04:10 UTC.

**Активность.** Последний коммит 2026-11-16. Сводка за 2026-12-03 — 36 разборов. Рабочий.

**Вызовы Pipedrive.** Файл `lib/pipedrive.ts`, база `https://franch.pipedrive.com`, заголовок `x-api-token`.

| Метод и путь | Строка | Зачем |
|---|---|---|
| `GET /api/v2/deals/{id}` | :194 | название, `pipeline_id`, `status` (проверка «наша воронка») |
| `GET /api/v1/activities/{id}` | :215 | активность звонка по id из вебхука: `type, note, deal_id, person_id, add_time, update_time` |
| `GET /api/v1/recents?since_timestamp=&items=activity&start=&limit=100` | :250 | догоняющий проход: все изменённые активности с отметки времени |
| `POST /api/v1/notes` | :291 | заметка «РАЗБОР ЗВОНКА» (HTML) в `deal_id` **или** `person_id`, ровно одно из двух |
| `GET /api/v1/persons/search?fields=phone&limit=20&term=` | :323 | поиск контакта по телефону (3 варианта записи номера), сверка по последним 9 цифрам |
| `GET /api/v2/persons/{id}` | :341 | имя контакта |
| `GET /api/v1/persons/{id}/deals?status=all_not_deleted&limit=100` | :351 | все сделки контакта (выбор сделки в воронке 1) |
| `GET /api/v1/deals/{id}` | :378 | текущие значения пользовательских полей для экрана переноса |
| `PUT /api/v1/deals/{id}` | :396 | запись только выбранных пользовательских полей |
| `PUT /api/v1/notes/{id}` | `scripts/refresh-note.ts:73` | ручной скрипт: перезаписать заметку |
| (справочно) `GET /api/v1/dealFields` | `lib/pipedrive-fields.ts:7` | ключи полей сняты этим запросом 2026-08-04 и захардкожены |

**Пользовательские поля сделки** (`lib/pipedrive-fields.ts:105-131`, подписи из `lib/llm/prompt.ts:558-584`). У списков в коде захардкожены id вариантов.

| Поле | Ключ | Тип |
|---|---|---|
| Эксперт | `1272450e…` | enum (8 консультантов, варианты 54–58, 154, 155, 242) |
| Hunter (оператор колл-центра) | `aa0f3be3…` | set (варианты 327–330, 377; берётся из логина оператора, а не из разговора) |
| Название компании | `6b5652db…` | text |
| Направление бизнеса | `3ba0ecd7…` | enum (243–251) |
| Доп. | `b9838cda…` | text |
| Как давно работают (лет) | `946618b5…` | number |
| К-во бизнес-юнитов | `d0d756e5…` | number |
| Страна регистрации | `eeb00354…` | text |
| Локация (текстовая; есть ещё адресное поле с тем же названием) | `c011a58f…` | text |
| Запросы на франшизу | `b507fade…` | enum (39–42) |
| Обращался к конкурентам | `924d119d…` | enum (334–336) |
| Первичный запрос | `2d8ef298…` | text |
| Подготовка к встрече | `ff7f06cc…` | set (337–342, 428) |
| Сайт | `38215f0d…` | text |
| Соц. сети | `23439d36…` | text |
| Кто в компании / Роль | `b2b2ff0f…` | set (382–390) |
| Комментарий | `9e75f0e9…` | text |
| Приоритет | `b1331f27…` | enum (331–333) |
| VIP | `bdb68af1…` | enum (93, 94) |
| Канал в мессенджерах | `41a0cd33…` | text |
| Материалы перед встречей | `db31a41b…` | enum (43–45, 343) |

- Поля «Встреча назначена на» в CRM нет.
- Перенос полей только ручной: кнопка `app/api/jobs/[id]/push/route.ts:163-181`. Перед записью проверяется воронка (`lib/push-guard.ts`).
- Писать можно только в воронку 1. Воронки ALPI запрещены.

**Вебхук от Pipedrive.** `POST /api/hooks/pipedrive/{PIPEDRIVE_WEBHOOK_TOKEN}` (`app/api/hooks/pipedrive/[token]/route.ts`).
- Подписка на **`updated.activity`**, а не `added.activity`. Unitalk создаёт активность в начале разговора, а ссылку на запись и длительность дописывает обновлением.
- Тело — только сигнал. Берётся id активности (`meta.entity_id` / `meta.id` / `current.id` / `data.id`). Остальное перечитывается через API.
- Ответ всегда 200, даже при внутренней ошибке. Иначе Pipedrive отключит вебхук.
- Дальше `collectOne`. Из `note` активности (туда Unitalk пишет ссылку на запись, длительность и внутренний номер оператора) разбирается звонок (`lib/unitalk-note.ts`).
- Фильтры: длительность от `COLLECTOR_MIN_SECONDS`, воронка из `COLLECTOR_PIPELINES` (по умолчанию 1), оператор из `COLLECTOR_OPERATORS`. Затем задача встаёт в очередь.

**Второй источник — история Unitalk** (`lib/unitalk-source.ts`, публичный API Unitalk `history/get`). Страховка на случай, когда вебхук не дошёл.
- Звонок по номеру клиента сопоставляется так: `persons/search` → `persons/{id}/deals` → открытая сделка в воронке 1.
- Сделки нет или их несколько — заметка идёт в контакт. Контакта нет — никуда.
- Дедупликация по ключу записи (`cacheKeyFor`) и журналу собранного (`recordCollected`, `findJobsByRecording`).

**Ошибки и лимиты.**
- Темп на процесс — не чаще одного запроса в 250 мс (`createPacer`, :112). 2026-10-12 был 429 на 8 из 11 звонков.
- Таймаут 30 с. Отдельные тексты на 401, 403 (нет прав на запись из-за видимости), 404, 429.
- Неудачные разборы повторяются (`RETRY_MAX`, `RETRY_PER_RUN`).
- Незаписанная заметка не теряет разбор: ошибка сохраняется в задаче, алерт уходит в Telegram.

**Данные.** Вход: Pipedrive (вебхук и recents), Unitalk (история и записи). Выход: Deepgram/ElevenLabs, Gemini/Anthropic, Pipedrive (заметки и поля), Telegram (звонки, сводка, алерты).

**Конфиг (имена).** `PIPEDRIVE_API_TOKEN`, `PIPEDRIVE_DOMAIN`, `PIPEDRIVE_NOTES`, `PIPEDRIVE_WEBHOOK_TOKEN`, `COLLECTOR`, `COLLECTOR_PIPELINES`, `COLLECTOR_MIN_SECONDS`, `COLLECTOR_OPERATORS`, `COLLECTOR_DRY_RUN`, `UNITALK_SOURCE`, `UNITALK_API_KEY`, `UNITALK_LOOKBACK_HOURS`, `PUBLIC_BASE_URL`, `TELEGRAM_*`, `DEEPGRAM_*`, `ELEVENLABS_*`, `GEMINI_*`, `ANTHROPIC_*`, `DIGEST_*`, `OPERATOR_*`.

---

## 4. transcribe-alpi — тот же разбор звонков для колл-центра ALPI (pm2 `alpi`)

**Назначение.** Форк transcribe-franch для ALPI: украинский интерфейс, свои скрипты продаж, своя карточка лида. Главное отличие: поля карточки **пишутся в сделку автоматически** после каждого разбора (включено заказчиком 2026-08-25). Есть отчёт о новых операторах и выгрузка по фильтру.

**Запуск.** pm2 `alpi`, за nginx. SQLite `data/app.db` (~840 МБ).
- Cron `*/10` → `alpi-sweep-cron.sh` → `POST /api/collector`. По логу за проход просматривается 40–50 активностей Pipedrive и ~80 звонков Unitalk.
- Сводка — cron 22:05 и 04:10 UTC.

**Активность.** Последний коммит 2026-11-02. Сводка за 2026-12-03 — 151 разбор. Последний проход 2026-12-04 14:10 UTC. Рабочий, нагрузка самая большая на сервере B.

**Вызовы Pipedrive.** Файл `lib/pipedrive.ts`. Та же база, заголовок `x-api-token`, тот же токен, что у Франча.

| Метод и путь | Строка | Зачем |
|---|---|---|
| `GET /api/v2/deals/{id}` | :144 | название и воронка сделки |
| `GET /api/v1/activities/{id}` | :164 | активность из вебхука или прохода (`person_id` бывает числом или `{value}`) |
| `GET /api/v2/deals?person_id=&status=open&limit=100` | :198 | открытые сделки контакта, когда у активности нет `deal_id` |
| `GET /api/v2/deals?person_id=&limit=100` | :220 | все сделки контакта (`status`, `update_time`): куда писать и по какому скрипту разбирать |
| `GET /api/v2/persons/search?term={последние 9 цифр}&fields=phone&limit=10` | :250 | поиск контакта по телефону, сверка по хвосту номера |
| `GET /api/v2/activities?person_id=&updated_since=&limit=100` | :270 | звонки контакта (`type=call`), чтобы найти активность Unitalk для разговора из истории |
| `POST /api/v1/notes` (`person_id`) | :280 | заметка в контакт, если сделки ALPI нет |
| `GET /api/v1/recents?since_timestamp=&items=activity` | :307 | догоняющий проход |
| `POST /api/v1/notes` (`deal_id`) | :330 | заметка с разбором в сделку |
| `GET /api/v1/deals/{id}` | :350 | текущие пользовательские поля и `status` |
| `PUT /api/v1/deals/{id}` | :368 | авто- и ручная запись полей |
| `GET /api/v1/deals?filter_id=&limit=500&start=` | :394 | выгрузка по сохранённому фильтру (`scripts/export-filter.ts`, вручную) |
| Скрипты сверки, вручную | `scripts/lost-calls.ts:14,83`, `scripts/unitalk-reconcile.ts:151,300,312`, `scripts/refresh-note.ts:73` | `GET /v1/activities?type=call&start_date=`, `GET /v2/activities?updated_since=`, `PUT /v1/notes/{id}` |

**Пользовательские поля сделки ALPI** (`lib/pipedrive-fields.ts:107-117`, подписи из `lib/llm/prompt.ts:645-665`):

| Поле | Ключ | Тип |
|---|---|---|
| Тип клієнта | `46250b2f…` | enum |
| Професія клієнта | `5dc6e83b…` | text |
| Типаж ЦА | `ccc7a822…` | enum |
| Головний мотив в AI | `fa7b2789…` | enum |
| Якість ліда | `8f5e16bd…` | set (категории B1…B3 и т. п.; у «Не актуально (В1)» скобка кириллическая; часть вариантов ставят только люди) |
| Купівельний намір | `c6ec2382…` | enum (494 Так / 495 Ні) |
| Бар'єр | `b29394e8…` | enum |
| Пріоритет | `98cd2c02…` | enum (P1–P3: 500–502) |
| Коментарі | `0ea425db…` | text |
| Канал у месенджерах (общее с Франчем) | `41a0cd33…` | text |

- Сознательно **не пишутся**: «Очікування» (monetary), «Пакет» (60+ вариантов), «Дата следующего звонка» (date), «Интерес к AI».
- **Правило перезаписи** (`lib/push-rule.ts`, решение заказчика 2026-08-25):
  - сделка `won` — ничего не трогать;
  - `open` или `lost` — заменять отличающиеся значения;
  - статус не прочитан — заполнять только пустые.
- Автозапись: `lib/deal-fields.ts`.

**Воронки.** `COLLECTOR_PIPELINES` по умолчанию `3,7` (ALPI). Воронка Франча запрещена.

**Вебхук от Pipedrive.** Тот же маршрут `POST /api/hooks/pipedrive/{PIPEDRIVE_WEBHOOK_TOKEN}`, событие `updated.activity`. Тело только как сигнал, ответ всегда 200. Это вторая подписка в том же аккаунте.

**Unitalk.** История (`UNITALK_GROUP`, `UNITALK_DELAY_MINUTES` = 15, `UNITALK_DRY_RUN`), поиск контакта по телефону и его звонков-активностей.

**Ошибки и лимиты.** Темп 250 мс на процесс. 2026-10-21 было три ответа 429. В отличие от transcribe-franch, нет таймаута на запрос и отдельного текста для 403. Повторы задач и алерты в Telegram (`TELEGRAM_ALERT_CHAT_ID`) — как у transcribe-franch.

**Конфиг (имена).** `PIPEDRIVE_API_TOKEN`, `PIPEDRIVE_DOMAIN`, `PIPEDRIVE_NOTES`, `PIPEDRIVE_WEBHOOK_TOKEN`, `COLLECTOR*`, `UNITALK_*`, `TELEGRAM_*`, `DIGEST_*`, `DEEPGRAM_*`, `ELEVENLABS_*`, `GEMINI_*`, `ANTHROPIC_*`, `ADMIN_TIMEZONE`, `DIGEST_TIMEZONE`.

**Что нужно от API новой CRM для обоих transcribe:**
- **активности-звонки** от Unitalk: интеграция создаёт активность в начале звонка и **обновляет** её в конце (ссылка на запись, длительность, внутренний номер оператора). В активности нужны `deal_id`, `person_id`, `type=call`;
- вебхук **«активность изменена»** (id объекта и тип) с повторами и без автоотключения;
- лента изменений с момента времени (аналог `/recents` или `updated_since`) с пагинацией;
- чтение активности по id и звонков контакта с момента времени;
- поиск контакта по телефону с возвратом всех его телефонов (сверка по 9 последним цифрам);
- сделки контакта с фильтром по статусу, с `pipeline_id`, `status`, `update_time`;
- чтение и частичная запись пользовательских полей сделки (только переданные ключи). Типы text, number, enum, set, стабильные id вариантов. Метаданные полей (аналог `/dealFields`);
- заметки (HTML) в сделку или контакт; обновление заметки по id;
- сохранённые фильтры и выборка по ним с пагинацией;
- права: запись в сделки и контакты «чужих» владельцев (был 403 из-за видимости организации);
- лимит на токен не жёстче текущего (~4 запроса в секунду на оба сервиса вместе).

---

## 5. franch-platform — Pipedrive не трогает

AI-конструктор лендингов (pm2 `franch`, Postgres через Prisma).
- Заявки с лендингов (`POST /api/lead`) сохраняет в свою базу (`prisma.lead.create`) и шлёт уведомление в Telegram.
- Pipedrive, ManyChat и вебхуки не упоминаются.
- Последний коммит 2026-09-08.
- Возможная точка интеграции: заявки `/api/lead` с UTM сейчас в CRM не попадают.
