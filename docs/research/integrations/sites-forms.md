# Интеграции с Pipedrive: сайты и формы (alpi-sites, support-form, tilda-script, manychat-gs-script)

Снимок 2026-12-04, сделан с наших серверов только чтением; приватные данные убраны. Сводка — catalogue.md.

Все четыре сервиса работают на сервере A. На сервере B их нет.
Значения секретов не читались. Проверено только, совпадают ли токены; сами токены не выводились.

## Сводка

| Сервис | Работает ли | Pipedrive напрямую | Что приходит и куда уходит |
|---|---|---|---|
| alpi-sites | да, systemd `alpi-sites.service`, релиз от 2026-11-30 | **нет** | сайты, перенесённые с Tilda и Webflow, принимает сам. Заявки уходят в Telegram или webhook. Статусы CRM читает из чужого файла |
| support-form | да, pm2 `support-form`. Последний коммит 2026-10-13, журнал обновлялся 2026-12-03 | **да**, API v2 и v1: persons, deals, notes, activities, dealFields, users, pipelines, stages | форма саппорта → Pipedrive + Telegram |
| tilda-script | **нет**: pm2 `tildascript` в статусе stopped. Его место занял сервис `webhooks` | **да**, API v1: persons, deals, notes, activities | Tilda, Weblium, ManyChat, AdsQuiz → Pipedrive + SendPulse + Telegram |
| manychat-gs-script | да, pm2 `manychat-gs-script` | **нет** | ManyChat → Google Sheets |

**Токены Pipedrive.** Аккаунт один: `franch.pipedrive.com`.
- support-form берёт токен из `PIPEDRIVE_API_TOKEN`, домен — из `PIPEDRIVE_DOMAIN`. Токен передаётся в заголовке `x-api-token`.
- tilda-script берёт `PIPEDRIVE_API_TOKEN` и передаёт его в query `?api_token=`.
- Значения у этих двух сервисов **совпадают** и совпадают с `PIPEDRIVE_API_TOKEN` сервиса `webhooks`. То есть на всё один персональный токен одного пользователя. По комментарию в `.env.example` этот пользователь «видит всех клиентов».
- Переменные `PIPEDRIVE*` есть ещё у других сервисов: analytic-table-upload, conf-ref-bot, franch-wayforpay, paymentwebpage, pipedrive-database-upload, ref-tgbot, webinar_auto_parser, zenedu-orders-script. Они описаны в других отчётах.

---

## 1. alpi-sites: Pipedrive не вызывает

**Что делает.** Хостинг маркетинговых сайтов ALPI, перенесённых с Tilda и Webflow, с админкой. Перехватывает формы на сайтах и ведёт аналитику трафика и лидов.

**Как запускается.**
- systemd `alpi-sites.service`, `node --env-file=<.env> dist/index.js`.
- Деплой релизами: рабочая папка — симлинк на текущий релиз. Git на сервере нет.
- nginx отдаёт сервису все домены сайтов.
- Имена переменных .env: NODE_ENV, PORT, INTERNAL_PORT, BIND_HOST, TRUST_PROXY, ADMIN_URL, PREVIEW_DOMAIN, DATA_DIR, SERVER_IPV4, BOOTSTRAP_ADMIN_EMAILS, MIN_FREE_DISK_MB, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, LEADS_DB_URL, TRAFFIC_DB_URL.

**Связь с CRM косвенная.**
- **Формы.** `dist/forms/client/tilda-shim.js` подменяет на уровне XHR запросы Tilda на `forms.tildacdn.com/procces/` и шлёт их на свою эмуляцию `/_tilda/forms/procces/`. Webflow-формы уходят на `/_wf/form`.
  - Заявки сохраняются в своей БД.
  - Дальше их доставляет outbox `dist/forms/delivery.js`: Telegram `sendMessage` и/или JSON-webhook `form_submission` с HMAC-подписью `X-Alpi-Signature(-V2)`. До 8 попыток, пауза растёт от 30 с до 6 ч.
  - Pipedrive в этой цепочке нет.
- **Лид-скрипт ALPI.** Формы `form.injection-form` обслуживает отдельный «ALPI lead script». Он хранится во вкладке Scripts админки, а не в коде. Скрипт шлёт поля в CRM через приём заявок сервиса `webhooks`. Комментарий в `dist/forms/client/forms-js.js:51-54`.
- **Статусы CRM.**
  - `dist/leads/sync.js` раз в `LEADS_SYNC_MINUTES` (по умолчанию 5 мин) копирует лиды из Postgres приёма заявок (`LEADS_DB_URL`).
  - Он же читает файл состояния `.lead-recovery-state.json`. Его пишет `webhooks/scripts/lead-recovery.js` (cron каждые 15 мин).
  - Статусы `in_crm/received/sent/failed/pending/unknown` хранятся с деталью вида «персона #N, сделка #N». Парсер — `dist/leads/crm.js`.

**Что нужно от новой CRM.** Напрямую ничего. Нужно, чтобы приём заявок (`webhooks`) по-прежнему писал статус доставки лида и ID контакта и сделки. Если файл состояния или его формат поменяется, надо поправить `leads/crm.js`.

---

## 2. support-form: передача клиента из саппорта в отдел продаж

**Что делает.** Внутренняя форма для менеджеров саппорта.
- Менеджер ищет клиента по телефону или email и видит его сделки и текущий пакет.
- Затем создаёт новую сделку «Консультація» в воронке ALPI с задачей менеджеру отдела продаж, заметкой и сообщением в Telegram.
- В админке ведутся список менеджеров саппорта и история передач. Передачу можно переписать на другого менеджера.
- В журнале `data/handoffs.jsonl` 89 передач с 21.09.2026.

**Как запускается.**
- pm2 `support-form`, `dist/server.js`, Node + Hono.
- Снаружи через nginx: `<host>/support-form/`, `/support` переадресует туда же.
- Вход через Google OAuth, запасной вход по паролю (переменная `FORM_PASSWORD`). Cron нет, работает по событию.
- Последние коммиты: 2026-10-13 «Админ может переписать заявку…», 2026-09-28, 2026-09-21. pm2 работает с 2026-10-13 без рестартов.

**Имена переменных окружения.**
- Pipedrive: PIPEDRIVE_DOMAIN, PIPEDRIVE_API_TOKEN, PIPEDRIVE_CLIENT_PIPELINE_IDS, PIPEDRIVE_DEAL_PIPELINE_ID, PIPEDRIVE_DEAL_STAGE_ID, PIPEDRIVE_DEAL_OWNER_ID, PIPEDRIVE_DEAL_TITLE, PIPEDRIVE_SUPPORT_MANAGER_FIELD_KEY, PIPEDRIVE_PACKAGE_FIELD_KEY, PIPEDRIVE_ACTIVITY_TYPE, PIPEDRIVE_NEW_DEAL_CUSTOM_FIELDS.
- Остальное: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TELEGRAM_THREAD_ID, TELEGRAM_MENTIONS, FORM_PASSWORD, TIMEZONE, DATA_DIR, ADMIN_EMAILS, PUBLIC_BASE_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET.

**Настройки по `.env.example`, по смыслу совпадают с боевыми.**
- Воронки истории клиента: 3 (ALPI) и 7 (Платформа, допродажи).
- Новая сделка создаётся в воронке 3, этап 16 «Новий лід». Название: `{client}. Платформа ALPI (Консультація)`.
- Тип задачи `nova_ugoda1`, в интерфейсе — «КОНСУЛЬТАЦІЯ».
- Владелец сделки и новых контактов — один фиксированный пользователь Pipedrive (`PIPEDRIVE_DEAL_OWNER_ID`). Дальше сделку распределяет отдел продаж.

### Вызовы Pipedrive (`src/pipedrive.ts`, база `https://franch.pipedrive.com`)
| Метод и путь | Строка | Зачем |
|---|---|---|
| GET `/api/v2/persons/search?term&fields=email\|phone&exact_match&limit=20` | 196 | поиск клиента. По email точный (`exact_match=true`). По телефону — по последним 9 цифрам (`exact_match=false`), затем фильтр `samePhone` в `src/phone.ts` |
| GET `/api/v2/persons/{id}` | 204 | получить контакт (404 → null) |
| POST `/api/v2/persons` | 212 | создать контакт: name, owner_id, emails[{value,primary,label:'work'}], phones[{value в E.164,primary,label:'mobile'}] |
| GET `/api/v2/deals?person_id&limit=100&sort_by=update_time&sort_direction=desc` | 224 | сделки клиента, затем фильтр по воронкам 3 и 7 |
| POST `/api/v2/deals` | 231 | создать сделку: title, owner_id, person_id, pipeline_id, stage_id, custom_fields |
| PATCH `/api/v2/deals/{id}` | 245 | сменить поле «Менеджер саппорту» при переназначении |
| POST `/api/v1/notes` | 250 | закреплённая заметка в сделку (`pinned_to_deal_flag=1`). Комментарий в коде: «Notes have no v2 endpoint yet» |
| GET `/api/v1/notes?deal_id&limit=100` | 254 | заметки сделки (при переназначении) |
| PUT `/api/v1/notes/{id}` | 259 | переписать имя менеджера в заметке |
| POST `/api/v2/activities` | 263 | задача: subject, type, owner_id, deal_id, participants[{person_id,primary}], due_date, note, done=false |
| GET `/api/v1/users` | 277 | имена владельцев и active_flag (кэш 10 мин) |
| GET `/api/v2/pipelines` | 278 | названия воронок (кэш 10 мин) |
| GET `/api/v2/stages?limit=500` | 279 | названия этапов (кэш 10 мин) |
| GET `/api/v2/dealFields/{field_code}` | 188 | варианты enum-поля (кэш 10 мин) |
| POST `/api/v2/dealFields/{field_code}/options` | 284 | добавить вариант (нового менеджера саппорта) |
| GET `/api/v2/dealFields?limit=500&cursor` | `scripts/setup-pipedrive.ts:23` | разовая настройка: найти поле |
| POST `/api/v2/dealFields` | `scripts/setup-pipedrive.ts:43` | разовая настройка: создать enum-поле «Менеджер саппорту» |

**Пользовательские поля сделки.**
- `bc2166c8…` — «Менеджер саппорту». Enum, пишется при создании сделки и при переназначении. Варианты — имена менеджеров саппорта, новые добавляются через API.
- `b7434f78…` — «Пакет». Enum, только чтение: пакет последней выигранной сделки.
- `6b4eb990…` — «Відділ продажів». Значение 191 — первый отдел продаж («ВП_1_<менеджер>»).
- `faedbe44…` — «Первичное касание», значение "2".
- Последние два задаются через `PIPEDRIVE_NEW_DEAL_CUSTOM_FIELDS`.

**Логика и дедупликация** (`src/handoff.ts`).
- Контакт ищется по email и/или телефону (стр. 143-156).
- Если найдено больше одного, ответ 409 со списком кандидатов. Менеджер выбирает нужного.
- Если не найдено, контакт создаётся, но только при валидном телефоне.
- **Каждая передача создаёт новую сделку.** Существующие не обновляются (стр. 218, 267).
- Повтор той же передачи в течение 10 минут возвращает прежний результат. Ключ: менеджер + контакты + продукт (стр. 226-232).
- После создания сделки сбои заметки, задачи или Telegram становятся предупреждениями, а не ошибкой (стр. 276-339).

**Ошибки и лимиты** (`src/pipedrive.ts:105-145`).
- Таймаут 20 с.
- При 429 до 3 попыток с учётом `Retry-After`.
- Сетевые ошибки повторяются только для GET. POST не повторяется: запись могла дойти.

**Вебхуков от Pipedrive не принимает.**

**Что ещё задействовано.** Telegram Bot API (уведомление в группу или тему с упоминанием менеджера отдела продаж), Google OAuth (вход), локальные `data/handoffs.jsonl` и `data/managers.json`.

**Что нужно в API новой CRM.**
- Поиск контактов по email (точный) и по подстроке цифр телефона. Лучше сразу нормализованный поиск по телефону.
- Создание контакта с несколькими email и телефонами и владельцем.
- Список сделок контакта с фильтром по воронке, сортировкой по `update_time`, статусами open/won/lost.
- Создание сделки (воронка, этап, владелец, контакт, пользовательские поля) и частичное обновление пользовательских полей.
- Заметки к сделке: создать, закрепить, получить список, отредактировать.
- Задачи: тип, владелец, срок, сделка, участник-контакт.
- Справочники: пользователи с признаком активности, воронки, этапы.
- Пользовательское enum-поле сделки с API добавления вариантов.
- Ссылки на карточки `/deal/{id}`, `/person/{id}`.
- Токен с доступом ко всем контактам. Обработка 429 с `Retry-After`.

---

## 3. tilda-script: старый приёмник заявок с сайтов, остановлен

**Состояние.**
- pm2 `tildascript` в статусе **stopped**. Создан 2026-04-29, рестартов 0, `counts.json` последний раз менялся 29.04.2026.
- Его порт и адрес `<host>/hooks/` теперь обслуживает сервис `webhooks`.
- Первый коммит `webhooks` сделан тоже 2026-04-29. В `webhooks/src/routes/` есть все те же маршруты: `/lead`, `/webhook`, `/webhook1`–`/webhook6`, `/webhook-conf2026`, `/manychatWebhook*`, `/webhookadquiz`, `/webhook-weblium-franch`, `/webhookref`, `/webhook-note`, `/weblium-webhook`.
- Значит, логика tilda-script **перенесена в `webhooks`**, а tilda-script — неактивный предшественник. Коммит от 2026-11-09 только вынес ключи из кода.
- Ниже — что делает код. Это эталон бизнес-логики, которую `webhooks`, скорее всего, повторяет. Сам `webhooks` описан отдельно (webhooks-leads.md).

**Как запускался.** Express, один файл `index.js` на 2840 строк. Имена секретов: TELEGRAM_BOT_TOKEN, PIPEDRIVE_API_TOKEN, SENDPULSE_CLIENT_ID, SENDPULSE_CLIENT_SECRET, LEAD_KEY_SECRET, LEAD_TOKEN_SECRET (`index.js:2`).

### Вызовы Pipedrive (API v1, база `https://franch.pipedrive.com/v1`, `?api_token=`)
| Метод и путь | Строка | Зачем |
|---|---|---|
| GET `/persons/search?term={email}&fields=email` | 329 | поиск по email. Берётся **первый** найденный, без проверки точного совпадения |
| GET `/persons/search?term={phone}&fields=phone` | 342 | поиск по очищенному телефону (`cleanPhoneNumber`, стр. 151) |
| POST `/persons` | 308 | создать контакт: name, phone[{value,primary}], email[{value,primary}] |
| GET `/persons/{id}/deals?status=all_not_deleted` | 357, 372 | сделки контакта. Берётся последняя по `update_time` в нужной воронке |
| POST `/deals` | 383, 424, 464, 1614 | создать сделку (поля ниже), `visible_to=2` |
| GET `/deals/{id}` | 510 | прочитать историю UTM и URL перед дописыванием |
| PUT `/deals/{id}` | 477, 538, 587, 1626 | обновить этап, статус (переоткрыть lost), название, UTM, историю |
| POST `/notes` | 552 | заметка в сделку (поля формы, ответ в боте) |
| POST `/activities` | 565 | задача «Перезвонить клиенту», type `call`, user_id — владелец сделки, срок — завтра |

**Логика по маршрутам.** Все маршруты — POST; GET на `/webhook*` возвращает 404.
- `/lead/token` (683) и `/lead` (703): приём с сайтов ALPI. Проверяются Origin, одноразовый HMAC-токен, ключ `x-lead-key` и UA. Лимит: 3 запроса за 2 мин и 20 в час. Заявка пересылается на `/webhook3` и `/webhook4`. Если оба упали, в Telegram уходит «LEAD ПОТЕРЯН».
- `/webhook3` (2050): основной приём Tilda для ALPI и Creaitors. Воронка 3, этап 16.
  - Тип формы (formtype) определяется по списку URL страниц.
  - Для консультационных URL всегда создаётся новая сделка с «Відділ продажів» = 191.
  - Для остальных: если последняя сделка в воронке 3 won или lost, создаётся новая. Иначе дополняется открытая (title «(оновлена)», UTM, история) и добавляется заметка.
- `/webhook2` (2600): страницы ALPI на сайте «Франч» («пряма заявка», «Відділ продажів» = 191, всегда новая сделка), вебинары и страницы эфиров. Воронка 3, этап 16.
- `/webhook1` (2719), `/manychatWebhookFranch` (926), `/webhook-weblium-franch` (1332): **воронка 1 (Франч)**, этап 8.
  - Последняя сделка won — новая «(из выиграно)» и задача владельцу.
  - Lost — сделка переоткрывается (`status: open`), title «(из проиграно)», ставится задача.
  - Open — сделка обновляется «(обновленная)», ставится задача.
  - На этапах 16 и 17 UTM не перезаписываются.
  - Пишутся GA `client_id` и `session_id`.
- `/webhook-conf2026` (770): регистрации на конференцию. Воронка 3, этап 16, затем вызов `/webhook5` (SendPulse).
- `/manychatWebhookAlpi` (867): ManyChat → воронка 3, этап 16, та же схема.
- `/manychatWebhook` (1064): бот ManyChat. Всегда новая сделка в воронке 3, этап 16, «КОНСУЛЬТАЦІЯ». Название и поля зависят от `type` (independent, flagman, platform, certificate, advent…).
- `/webhookadquiz` (1252): квизы AdsQuiz → SendPulse + Pipedrive.
- `/webhookref` (1399), `/webhook6` (1461): воронка 3, этап 16.
- `/webhook-note` (1513): найти контакт, взять последнюю сделку в воронке 3, добавить заметку «Відповідь у боті: …».
- `/weblium-webhook` (1539): сайт на Weblium.
  - Страницы оплаты: новая сделка в **воронке 4, этап 25** «(сторінка оплати)».
  - Иначе обновляется последняя сделка в воронке 3, а если её нет — в воронке 4: поля referer, utm и дата запроса.
- `/webhook4` (1711), `/webhook5` (1641): только SendPulse (адресные книги по URL). Pipedrive не трогают.
- `/webhook` (2795): старый Tilda. Всегда новая сделка в воронке 3, этап 16.

**Пользовательские поля сделки.** Человеческих названий в коде нет, кроме двух (они известны из support-form). Ниже — по смыслу записываемого значения.
| Ключ | Значение |
|---|---|
| `91f064b2…` | utm_content |
| `e97cf069…` | formtype (тип формы или источника) |
| `555a7f71…` | utm_source |
| `b6b2c9ba…` | utm_campaign |
| `e1f6e3e9…` | utm_medium |
| `b5c92382…` | utm_term |
| `5cefea59…` | URL страницы заявки |
| `4d2a28c4…` | история URL (через `;`) |
| `4904b6e9…` | история UTM (`makeUtmHistoryString`, стр. 130) |
| `b8655f26…` | дата и время заявки (ISO) |
| `faedbe44…` | «Первичное касание» ("1" или "2") |
| `6b4eb990…` | «Відділ продажів» (enum, 191 — первый отдел продаж) |
| `b82f52b5…` / `7ab53ba2…` / `b306c562…` | gclid / wbraid / gbraid |
| `98d1a981…` / `2c9e6bb1…` / `d97f264e…` | fbclid / fbp / fbc |
| `0e9e1fba…` | referrer |
| `24c98e3d…` | visit_time |
| `d0988cc3…` | user_agent |
| `dc642333…` | subscriber_id (ManyChat) |
| `b066bfab…` / `332314b2…` | GA client_id / session_id |
| `10215133…` | ниша (форма «Консультация») |
| `a60001b7…` / `cea80810…` / `ef692e24…` | referer / utm_source / utm_term (Weblium, воронка 4) |
| `2cfc73b0…` | дата последнего запроса (Weblium) |

**Воронки и этапы.**
- 1 — Франч, этап 8.
- 3 — ALPI, этапы 16 «Новий лід» и 17.
- 4 — Weblium, этап 25.

**Ошибки и лимиты.**
- Повторов запросов к Pipedrive нет.
- При 401 или 403 в Telegram уходит алерт «токен протух» (`checkPipedriveAuthError`, стр. 605), не чаще раза в 30 мин.
- При падении обработчика в Telegram уходит «LEAD ПОТЕРЯН» с телом заявки.
- Если `/webhook1`–`/webhook5` молчат 2 часа, в Telegram уходит предупреждение.
- Ограничение частоты есть только на `/lead` и `/webhook-conf2026`.

**Вебхуков от Pipedrive не принимает.**

**Что ещё задействовано.** SendPulse (OAuth и адресные книги), Telegram, Tilda, Weblium, AdsQuiz, ManyChat.

**Что нужно в API новой CRM (то же нужно и `webhooks`).**
- Поиск контакта по email и телефону с нормализацией.
- Создание контакта.
- Сделки контакта по воронке со статусом и `update_time`.
- Создание сделки примерно с 25 пользовательскими полями атрибуции (UTM, click-id, GA id, URL, история).
- Чтение и запись полей сделки, смена этапа, переоткрытие lost, смена названия.
- Заметки. Задачи с типом `call` на владельца сделки.
- `visible_to` (видимость для владельца и группы).
- Справочник enum «Відділ продажів».

---

## 4. manychat-gs-script: Pipedrive не трогает

**Что делает.** ManyChat присылает `{user_id, bot}`. Сервис добавляет `user_id` в лист Google Sheets этого бота, если его там ещё нет. Листов пять, по одному на бота.

**Как запускается.**
- pm2 `manychat-gs-script`, **online**, пересоздан 2026-11-09. Express, снаружи через nginx `<host>/manychat-id-webhook`.
- Ключ сервисного аккаунта Google лежит в отдельном файле. Путь к нему — в переменной `GOOGLE_SA_KEY_FILE`.
- Коммиты: 2026-02-18 init, 2026-11-09 вынос ключа.
- Дедупликация: перед добавлением читается колонка A (`index.js:44-54`). Повторов нет.

**Что нужно от новой CRM.** Ничего.
