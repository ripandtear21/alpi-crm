# Каталог интеграций с Pipedrive и готовность API alpi-crm

Снимок 2026-12-04, сделан с наших серверов только чтением; приватные данные убраны.

Чем заменить каждый вызов Pipedrive из раздела 2.1 — шпаргалка [docs/setup/integrations-api.md](../../setup/integrations-api.md).

Осмотрены два сервера: сервер A (сервисы Pipedrive) и сервер B (сервисы «Франча»). Значения ключей не открывались. Подробности по каждому сервису лежат в отчётах групп в той же папке: [webhooks-leads.md](webhooks-leads.md), [sites-forms.md](sites-forms.md), [payments.md](payments.md), [calls-webinars-bots.md](calls-webinars-bots.md), [analytics-kwiga.md](analytics-kwiga.md), [franch-server.md](franch-server.md).

alpi-crm сверялся по `origin/main` (коммит `0ac62f1`, 04.12.2026). Источники: код `apps/api/src/**`, `packages/shared/src/**`, `packages/db/src/schema.ts`, спецификации `.scratch/crm-api/spec.md`, `.scratch/crm-intake/spec.md`, `.scratch/crm-build/map.md`, `docs/setup/alpi-start-fields.md`. Ключу API открыты только маршруты, объявленные через `keyRoute` (`apps/api/src/openapi/openapi.ts`). Остальные отвечают ключу 403 `API_KEY_NOT_ALLOWED` (`apps/api/src/middleware/api-key.ts`). Все пути ниже даны без префикса `/api`, как в коде: снаружи это `/api/v1/...`.

Аккаунт Pipedrive один: `franch.pipedrive.com`. В нём живут и «Франч» (воронка 1), и ALPI (воронки 3, 4, 7). В alpi-crm это будут два разных проекта с отдельными ключами, а переезд «Франча» по карте идёт после MVP (`.scratch/crm-build/map.md`, «Out of scope»).

---

## 1. Все интеграции

Важность для бизнеса оценена мной: **К** — критично (без сервиса теряются лиды или деньги), **В** — высокая, **С** — средняя, **Н** — низкая или сервис не работает.

| # | Сервис | Сервер | Для чего | Что делает в Pipedrive | Вебхуки из Pipedrive | Активен | Важность |
|---|---|---|---|---|---|---|---|
| 1 | webhooks | сервер A | Главный приёмник заявок: Webflow, Tilda, сайт «Франча» (`<host>`), Weblium, ManyChat, Calendly, franch-calendar. Параллельно SendPulse, Telegram, ManyChat | Персоны: поиск по email и телефону, создание. Сделки: список сделок персоны, создание, чтение, изменение (этап, переоткрытие, UTM, метка 66). Заметки: создание, закреплённые, открепление. Задачи: проверка открытых, создание «Перезвонить клиенту» и «Повторна угода». Пользователи, организации. Cron lead-recovery через v2 search | нет | да, коммит 02.12, cron каждые 15 и 5 мин | **К** |
| 2 | lead-distributor | сервер A | По будням в 09:00 распределяет лиды воронки «Франч» между менеджерами | Этапы, сделки этапа (open), пользователи, задачи сделки и collection, перенос задач, задачи на вернувшиеся сделки, смена владельца сделки | нет | да, 04.12 назначено 29 | **К** (Франч) |
| 3 | identity-bridge | сервер A | Хранит визиты и заявки сайтов в Postgres `leads_db`, отдаёт ManyChat. По нему lead-recovery сверяет, дошла ли заявка | не вызывает | нет | да | С |
| 4 | redirect-database | сервер A | UTM, fbp, fbc по короткому ID (SQLite) для ManyChat | не вызывает | нет | да | С |
| 5 | fbsender | сервер A | Событие Lead в Meta CAPI | не вызывает | нет | процесс online, вызовов нет с 05.11 | Н |
| 6 | alpi-sites | сервер A | Формы Tilda и Webflow → Telegram или webhook. Показывает статус CRM из файла `.lead-recovery-state.json`, который пишет webhooks | не вызывает (косвенно через webhooks) | нет | да | С |
| 7 | support-form | сервер A | Передача клиента из саппорта в продажи (вход через Google) | v2: поиск персоны, персоны, сделки (список, создание, PATCH), задачи, воронки, этапы, dealFields и их опции. v1: заметки (в том числе закреплённые), пользователи. Каждая передача создаёт новую сделку (воронка 3, этап 16) | нет | да, журнал обновлён 03.12 | **В** |
| 8 | tilda-script | сервер A | Старый приёмник заявок | Персоны, сделки (won → новая, lost → переоткрыть), заметки, задачи, около 25 полей атрибуции | нет | **остановлен** с 29.04.2026, маршруты переехали в webhooks | Н |
| 9 | manychat-gs-script | сервер A | user_id из ManyChat → Google Sheets | не вызывает | нет | да | Н |
| 10 | paymentwebpage (PaymentForm) | сервер A | Центральный вход оплат: контакт, сделка «Оплата», won, сумма, пакет, Kwiga, Sheet «Клиенты», Telegram, допродажа в воронку 7 | Поиск персоны (телефон, потом email), создание персоны, сделки персоны, создание сделок, изменение (этап, won, сумма, «Пакет», Telegram, флаги 121/171, дата брони), заметки, задача «Допродаж». Каждые 5 минут опрос `GET deals?status=won` | нет (опрос) | да, коммит 18.11 | **К** |
| 11 | wayforpay-paymentsys | сервер A | Колбэки WayForPay (13 мерчантов) и оплаты alpi.academy | не вызывает. Пишет в CRM через paymentwebpage `submit-data` | нет | да, коммит 13.11 | **К** (косвенно) |
| 12 | franch-wayforpay | сервер A | WayForPay → Telegram → Pipedrive, воронка 1 | Поиск и создание персоны, сделки персоны, создание и изменение сделок (этап 8, «Оплатил»), товар 36 в сделку, заметки | нет | почти нет: 1 запрос с 09.11 | Н |
| 13 | zenedu-orders-script | сервер A | Заказы Zenedu → Sheet и Pipedrive | Поиск персоны, сделки персоны, изменение сделки, заметки | нет | **не работает**: Zenedu 404, последний заказ 08.03.2025 | Н |
| 14 | payment-link-creator-bot | сервер A | Telegram-бот, счета WayForPay | не вызывает | нет | да | Н (для CRM) |
| 15 | payment-accept-bot | сервер A | Доступ в Kwiga и оплата в PaymentForm | не вызывает. Отправка в PaymentForm по `http://<host>` получает 301 и, видимо, не доходит | нет | простаивает с 09.11 | Н |
| 16 | actum | сервер A | Отдельное Next.js-приложение | не вызывает | нет | да | — |
| 17 | auto-call-alpi | сервер A | Каждый день в 18:30 обзвон регистраций ALPI через Keycall | Только чтение: `GET /v1/deals` по всей базе с сортировкой по `update_time`, users/me, воронки, этапы. Поля «Дата/Время регистрации», телефон контакта из сделки | нет | да, Keycall в боевом режиме | **В** |
| 18 | webinar_auto_parser | сервер A | Зрители Webinar-Stars → Pipedrive, Google Sheets, Telegram | Поиск персоны (email, телефон), создание, сделки персоны, создание и изменение сделок (этап, статус, владелец, около 25 полей), заметки | нет | да, cron 23:00 и каждые 15 мин | **К** |
| 19 | ref-tgbot | сервер A | Реферальная программа: бот, админка выплат, форма | Только чтение: сделки воронки 3 по фильтру 253 раз в час, одна сделка по запросу. Поле `b6b2c9…` | нет | да, коммит 02.12 | **В** |
| 20 | conf-ref-bot | сервер A | Реферальный бот Conf 2025 | Только чтение: `GET /v1/deals?filter_id=590681` без пагинации | нет | кампания закончилась, данные с 13.12.2025 не менялись | Н |
| 21 | conf2026-bot | сервер A | Бот конференции 2026 | не вызывает | нет | да | Н (для CRM) |
| 22 | webinarstars_rep_bot | сервер A | Отчёты Webinar-Stars в Telegram | не вызывает | нет | да | Н |
| 23 | analytic-table-upload | сервер A | Сделки → Google Sheets «ВИГРУЗКА (СРМ)» раз в 2 часа (около 25,5 тыс. сделок) | Только чтение: `GET /v1/deals?filter_id=735`, UTM, форма, вебинар, дата регистрации | нет | да | **В** (отчёты) |
| 24 | pipedrive-database-upload | сервер A | Сделки → MySQL `pipedrive_db.Deals` 4 раза в сутки (около 53,2 тыс.) | Только чтение: `GET /v1/dealFields` (подписи опций), `GET /v1/deals?filter_id=101073` и `=420`, около 13 полей | нет | да | **В** (отчёты) |
| 25 | ga-pipedrive-webhook | сервер A | Конверсия `valid_lead` в GA4, когда сделка впервые попадает на этап 36, 2, 3, 9 или 7 | API не вызывает | **да**: вебхук v2 «изменение сделки» (`previous.stage_id`, `custom_fields`) на `http://<host>/webhookGoogleAnalytics` | да, но из ~27,7 тыс. вебхуков в GA ушло 66 событий | С |
| 26 | pipelines-counter | сервер A | Счётчики `{pipeline, stage}` → Google Sheets | API не вызывает | да, POST от автоматизации Pipedrive (вероятно) | **остановлен** с 06.10.2026 | Н |
| 27 | kwiga-dashboard | сервер A | Дашборд Kwiga | не вызывает | нет | да | — |
| 28 | kwiga-onboarding | сервер A | Бот Kwiga | не вызывает | нет | да | — |
| 29 | franch-calendar | сервер B | Запись на встречи «Франча» (замена Calendly) | Не вызывает напрямую: шлёт `booking.*` в webhooks `/meetWebhookFranch`, а webhooks ставит метку 66 и закреплённую заметку | нет | да, коммит 04.12 | **В** (Франч) |
| 30 | franch-aitel | сервер B | AI-обзвон сделок из фильтра (Newo, Zadarma) | Фильтры, воронки, этапы, сделки по фильтру, закрытая активность-звонок, заметка | нет | процесс online, данные с 07.08 не менялись | Н |
| 31 | transcribe-franch | сервер B | Разбор звонков Unitalk КЦ «Франча»: расшифровка, LLM, заметка, поля | Сделки (v1 и v2), активности, recents, поиск персоны по телефону, персоны, сделки персоны, заметки, ручной PUT 21 поля (только воронка 1) | **да**: `updated.activity` | да, около 36 разборов в день | **В** (Франч) |
| 32 | transcribe-alpi | сервер B | То же для ALPI: поля пишутся в сделку автоматически | То же, плюс v2 сделки по person_id, v2 поиск персоны, v2 активности по `updated_since`, выгрузка по фильтру, автоматический PUT 10 полей | **да**: `updated.activity` | да, около 150 разборов в день, самая большая нагрузка | **К** |
| 33 | franch-platform | сервер B | Конструктор лендингов, заявки в свою Postgres | не вызывает | нет | да | — |
| — | tgindealscript.js (в paymentwebpage) | сервер A | Разовый скрипт: поле Telegram из Sheet в сделки | `PUT /deals/{id}`, отдельный токен T2 | нет | ручной | Н |

Итог: из 33 сервисов Pipedrive API вызывают 16, плюс ручной скрипт tgindealscript. Реально работают 11: webhooks, lead-distributor, support-form, paymentwebpage, auto-call-alpi, webinar_auto_parser, ref-tgbot, analytic-table-upload, pipedrive-database-upload, transcribe-franch и transcribe-alpi. Ещё пять не работают или простаивают: tilda-script, zenedu, franch-wayforpay, franch-aitel и conf-ref-bot. Вебхуки Pipedrive принимают три работающих сервиса: ga-pipedrive-webhook, transcribe-franch и transcribe-alpi. Ещё два зависят от Pipedrive косвенно, через webhooks и paymentwebpage: wayforpay-paymentsys и franch-calendar.

Токены: два значения на весь аккаунт. Общий токен лежит в 10 файлах (`PIPEDRIVE_API_TOKEN`, у webinar_auto_parser `PIPEDRIVE_TOKEN`) и делит одну дневную квоту (2,7 млн, на вечер 03.12 оставалось около 2,35 млн). Второй токен — у `tgindealscript` и `PIPEDRIVE_API_TOKEN_EXAMPLE` в ref-tgbot. Отдельно не проверено: совпадают ли с ними `PIPEDRIVE_API_KEY` lead-distributor и токен franch-aitel.

---

## 2. Сводка операций Pipedrive API

### 2.1. Вызовы API (метод и путь → сервисы)

Не работающие сервисы помечены †: tilda-script, zenedu, conf-ref-bot, franch-aitel, franch-wayforpay.

**Контакты (persons)**

| Вызов | Сервисы |
|---|---|
| `GET /v1/persons/search?term=&fields=email\|phone[&exact_match]` | webhooks, paymentwebpage, webinar_auto_parser, transcribe-franch, tilda-script†, franch-wayforpay†, zenedu† |
| `GET /api/v2/persons/search` | webhooks (lead-recovery), support-form, transcribe-alpi (по последним 9 цифрам) |
| `POST /v1/persons` | webhooks, paymentwebpage, webinar_auto_parser, tilda-script†, franch-wayforpay† |
| `GET/POST /api/v2/persons`, `GET /api/v2/persons/{id}` | support-form, transcribe-franch, transcribe-alpi |
| `GET /v1/persons/{id}/deals?status=…` | webhooks, lead-distributor, paymentwebpage, webinar_auto_parser, transcribe-franch, tilda-script†, franch-wayforpay†, zenedu† |
| `GET /api/v2/deals?person_id=[&status=open]` | transcribe-alpi, support-form |

**Сделки (deals)**

| Вызов | Сервисы |
|---|---|
| `POST /v1/deals` (воронка, этап, статус, владелец, метка, поля) | webhooks, paymentwebpage, webinar_auto_parser, tilda-script†, franch-wayforpay† |
| `POST /api/v2/deals` | support-form |
| `GET /v1/deals/{id}`, `GET /api/v2/deals/{id}` | webhooks, lead-distributor, paymentwebpage, ref-tgbot, transcribe-franch, transcribe-alpi, tilda-script† |
| `PUT /v1/deals/{id}`: этап, статус (won, open), владелец, сумма, метка, поля | webhooks, lead-distributor, paymentwebpage, webinar_auto_parser, transcribe-franch, transcribe-alpi, tgindealscript, tilda-script†, franch-wayforpay†, zenedu† |
| `PATCH /api/v2/deals/{id}` | support-form |
| `GET /v1/deals?stage_id=&status=open` | lead-distributor |
| `GET /v1/deals?status=won&sort=won_time DESC` (опрос) | paymentwebpage |
| `GET /v1/deals?status=all_not_deleted&sort=update_time DESC` (вся база) | auto-call-alpi |
| `GET /v1/deals?filter_id=…` (фильтры 735, 101073, 420, 590681 и фильтры aitel и transcribe) | analytic-table-upload, pipedrive-database-upload, transcribe-alpi (скрипт), conf-ref-bot†, franch-aitel† |
| `GET /v1/pipelines/3/deals?filter_id=253` | ref-tgbot |
| `POST /v1/deals/{id}/products` | franch-wayforpay† |

**Заметки (notes)**

| Вызов | Сервисы |
|---|---|
| `POST /v1/notes` (к сделке или к персоне, HTML, `pinned_to_deal_flag`) | webhooks, paymentwebpage, webinar_auto_parser, support-form, transcribe-franch, transcribe-alpi, tilda-script†, franch-wayforpay†, zenedu†, franch-aitel† |
| `GET /v1/notes?deal_id=&pinned_to_deal_flag=1` | webhooks (Calendly, meet), support-form |
| `PUT /v1/notes/{id}` (открепить или перезаписать) | webhooks, support-form, transcribe-* (ручной скрипт) |

**Задачи (activities)**

| Вызов | Сервисы |
|---|---|
| `POST /v1/activities` / `POST /api/v2/activities` | webhooks, lead-distributor, paymentwebpage, support-form, tilda-script†, franch-aitel† (закрытая «звонок») |
| `GET /v1/deals/{id}/activities?done=0` | webhooks, lead-distributor |
| `GET /v1/activities/collection` (курсор) | lead-distributor |
| `PUT /v1/activities/{id}` (сменить исполнителя) | lead-distributor |
| `GET /v1/activities/{id}` | transcribe-franch, transcribe-alpi |
| `GET /v1/recents?items=activity&since_timestamp=` | transcribe-franch, transcribe-alpi |
| `GET /api/v2/activities?person_id=&updated_since=`, `GET /v1/activities?type=call` | transcribe-alpi |

**Справочники**

| Вызов | Сервисы |
|---|---|
| `GET /v1/users`, `/v1/users/me` | webhooks, lead-distributor, support-form, auto-call-alpi |
| `GET /v1/pipelines`, `GET /v1/stages`, v2 аналоги | lead-distributor, auto-call-alpi, support-form, webinar_auto_parser, paymentwebpage (скрипты), franch-aitel† |
| `GET /v1/filters?type=deals` | franch-aitel† |
| `GET /v1/dealFields`, `GET /api/v2/dealFields/{code}` | pipedrive-database-upload, support-form; разово paymentwebpage `getids.js` и transcribe |
| `POST /api/v2/dealFields/{code}/options` | support-form |
| `GET /v1/organizations/search?exact_match`, `POST /v1/organizations` | webhooks (Calendly, meet) |

Итого около 40 разных вызовов. Ядро, без которого не работает ни один живой поставщик данных, — 12 вызовов: поиск персоны, создание персоны, сделки персоны, создание сделки, чтение сделки, изменение сделки, список сделок по фильтру, создание заметки, создание задачи, задачи сделки, пользователи, воронки и этапы.

### 2.2. Вебхуки Pipedrive

| Событие | Кто принимает | Зачем |
|---|---|---|
| Изменение сделки, формат v2 (`updated.deal` / `change.deal`) с `previous.stage_id` и `custom_fields` | ga-pipedrive-webhook | Переход на этапы 36, 2, 3, 9, 7 → `valid_lead` в GA4. 99,8 % вебхуков лишние |
| `updated.activity` (две подписки) | transcribe-franch, transcribe-alpi | Сигнал «Unitalk дописал звонок в активность». Тело не читается, всё перечитывается через API |
| POST `{pipeline, stage}`, вероятно из автоматизации Pipedrive | pipelines-counter (остановлен) | Счётчики в Sheets |

Сами сервисы ловят изменения опросом: paymentwebpage (выигрыши каждые 5 минут), ref-tgbot (раз в час), auto-call-alpi, выгрузки аналитики.

---

## 3. Что есть в API alpi-crm

### 3.1. Что уже готово (main, 04.12.2026)

- **Ключи API проекта:** роль, отзыв, перевыпуск, `Authorization: Bearer alpi_…`. Файлы `apps/api/src/api-keys/routes.ts` и `apps/api/src/middleware/api-key.ts`. Ключей можно выпустить сколько угодно, по одному на интеграцию.
- **Общие правила:** ошибки RFC 9457, курсоры (`limit` до 200), `Idempotency-Key` у POST и PATCH (24 часа), 600 запросов в минуту на ключ с 429 и `Retry-After`. Описание `/v1/openapi.json` и `/v1/docs`. Файлы `apps/api/src/openapi/openapi.ts`, `apps/api/src/http/idempotency.ts`, `packages/shared/src/http.ts`.
- **События:** вебхуки подписаны по Standard Webhooks, доставка «хотя бы один раз», повторы около 3 суток, журнал, ручной повтор и догоняющая отправка с даты. Каталог: `deal.created`, `deal.stage_changed` (from/to), `deal.won`, `deal.lost`, `deal.reopened`, `deal.owner_changed`, `deal.archived`, `deal.unarchived`, `deal.merged`, `deal.unmerged`, `contact.created`, `contact.possible_duplicate`, `contact.merged`, `contact.unmerged`, `registration.created`, `task.created`, `task.updated`, `task.completed`, `task.deleted`, `operation.undone`. Файлы `packages/shared/src/events/index.ts`, `apps/api/src/events/*`. Адреса настраиваются только из интерфейса: `apps/api/src/webhook-endpoints/routes.ts`.
- **Приём регистраций** по ключу источника: `POST /api/intake/registrations` и `POST /api/intake/webinar-views`. В том же запросе находит или создаёт контакт, кладёт регистрацию в открытую сделку воронки источника или создаёт новую на первом этапе. Повтор `event_id` ничего не создаёт. Метки (UTM, клик-ID, fbp, fbc, форма, вебинар, URL, referrer, user_agent, время) хранятся в регистрации, остальное в `extra`. Файлы `apps/api/src/intake/auth.ts`, `apps/api/src/openapi/intake.ts`, `packages/shared/src/intake/registration.ts`.

### 3.2. Сопоставление операций

**Есть** — тот же смысл, другой путь и формат. **Иначе** — сделать можно, но по-другому или в несколько запросов. **Нет** — ключом сейчас не сделать.

| Операция Pipedrive | alpi-crm | Статус | Что добавить или поменять |
|---|---|---|---|
| `persons/search` по email (exact) | `GET /v1/contacts?email=` — `apps/api/src/contacts/openapi.ts` (`searchContactsRoute`) | есть | Совпадение точное, без учёта регистра. Контакт вне охвата роли приходит как `outOfScope`, поэтому ключу нужна роль с охватом «все» |
| `persons/search` по телефону (нечёткий, по последним 9 цифрам) | `GET /v1/contacts?phone=` — там же | иначе | Номер приводится к E.164, номер без кода считается украинским. Поиск по хвосту из 9 цифр не нужен для UA, но иностранные номера без кода найдутся не так, как в Pipedrive |
| `POST /v1/persons` | `POST /v1/contacts` — там же | есть | У контакта нет владельца (`owner_id` Calendly — id пользователя Pipedrive — негде хранить). При необходимости добавить |
| `GET /v2/persons/{id}` | `GET /v1/contacts/{id}` | есть | — |
| `GET /persons/{id}/deals?status=all_not_deleted` | `GET /v1/deals?contact=<id>&status=any[&pipeline=]` — `apps/api/src/deals/openapi.ts` (`listDealsRoute`) | есть | Фильтр по воронке работает на сервере, в отличие от Pipedrive |
| `POST /v1/deals` | `POST /v1/deals` (контакт существующий или новый в том же запросе) | иначе | Статус при создании не задаётся: won делается вторым запросом `/win`. **Правило «одна открытая сделка контакта в воронке»: вторая — 409 `OPEN_DEAL_EXISTS`.** Сервисы, которые «всегда создают новую сделку» (support-form, manychatWebhook, «Оплата» и дубль допродажи в paymentwebpage), должны сначала искать открытую. (Правило и `409` — отменено 2026-12-23, тикет crm-deals/17: `POST /v1/deals` всегда создаёт новую сделку.) Назначить владельца ключом можно только с правом «передача сделок» |
| `PUT /deals/{id}` поля, название, сумма, валюта | `PATCH /v1/deals/{id}` с `custom: {код: значение}` | есть | Поля передаются по коду (не по 40-символьному ключу), варианты — по UUID |
| `PUT /deals/{id}` `{stage_id}` | `POST /v1/deals/{id}/stage` | иначе | Отдельное действие, требует заполнения обязательных полей этапа (422) |
| `PUT /deals/{id}` `{status:'won'}` | `POST /v1/deals/{id}/win` | иначе | Отдельное действие |
| `PUT /deals/{id}` `{status:'open'}` (переоткрыть проигранную) | `POST /v1/deals/{id}/reopen` | иначе | При второй открытой сделке в воронке — 409 (отменено 2026-12-23, тикет crm-deals/17: открывается всегда) |
| `PUT /deals/{id}` `{user_id}` | `POST /v1/deals/{id}/owner` | иначе | Нужно право «передача сделок» |
| Перенос в другую воронку | `POST /v1/deals/{id}/move` | есть | — |
| `PUT /deals/{id}` `{label}` (метка 66 «Назначена встреча») | — | **нет** | Меток сделок в CRM нет. Нужно либо поле (вариант или да/нет «Зустріч призначена»), либо метки. Для «Франча», после MVP |
| `GET /deals/{id}`, `/v2/deals/{id}` | `GET /v1/deals/{id}` | есть | Слитая сделка — 404 `DEAL_MERGED` с id оставшейся |
| `GET /deals?filter_id=` | `GET /v1/deals?filter_id=` (как в Pipedrive) — `apps/api/src/saved-filters/openapi.ts`, `filters/compile.ts` | есть | ID фильтров станут UUID. Фильтры Pipedrive переносит тикет `crm-filters/09` (open). У перенесённых есть `saved_filter.source_pipedrive_id` (`packages/db/src/schema.ts:709`), но искать по нему через API нельзя. Можно добавить `?source_pipedrive_id=` или вести таблицу соответствия |
| `GET /pipelines/3/deals?filter_id=` | `GET /v1/deals?pipeline=&filter_id=` | есть | — |
| `GET /deals?stage_id=&status=open` | `GET /v1/deals?stage=&status=open` | есть | — |
| `GET /deals?status=won&sort=won_time` (опрос выигрышей) | событие `deal.won` или `GET /v1/deals?status=won&filter={wonAt gte …}` | есть | Опрос заменяется событием |
| `GET /deals?sort=update_time DESC` по всей базе, `updated_since` | `GET /v1/deals?filter={"and":[{"field":"updatedAt","op":"gte",…}]}`, `status=any` | иначе | Сортировки по `updatedAt` и `wonAt` нет: сейчас только `title`, `amount`, `createdAt`, `stageChangedAt` (`apps/api/src/deals/board.ts:376`). Тикет `crm-filters/24` (open) добавляет сортировки. Нужно проверить, что `updatedAt` туда войдёт |
| Телефон и имя контакта в списке сделок (auto-call-alpi, выгрузки) | в строке списка только `contactName` | **нет** | Добавить `include=contact` (телефоны, email) в `GET /v1/deals`, иначе выйдет по запросу на каждую сделку |
| `POST /deals/{id}/products`; «Пакет» по решению — товар в сделке | `POST /v1/deals/{id}/products` — `apps/api/src/deals/deals.ts:1418` | **нет для ключа** | Строки товаров доступны только сессии. «Пакет» в CRM — товар, а не поле (`docs/setup/alpi-start-fields.md`, раздел 3). Без этого paymentwebpage не запишет пакет. Открыть ключу строки товаров и список каталога товаров |
| `POST /v1/notes` к сделке или персоне | `POST /v1/deals/{id}/notes`, `POST /v1/contacts/{id}/notes` — `apps/api/src/notes/openapi.ts` | есть | Простой текст до 20 000 символов: HTML сервисов (transcribe, paymentwebpage) нужно переводить в текст (отменено 2026-12-24, 13.0.5, тикет crm-deals/24: HTML до 100 000 символов, таблицы сохраняются). Лимита в 100 заметок нет |
| `GET /notes?pinned_to_deal_flag=1`, `PUT /notes/{id}` (закрепить, открепить) | `GET/PATCH/DELETE /v1/deals/{id}/notes[/{noteId}]` | иначе | Закрепления нет. Нужен Calendly и meet «Франча» (после MVP) и support-form. Добавить флаг `pinned` или хранить встречу в полях |
| `POST /v1/activities` (задача) | `POST /v1/tasks` — `apps/api/src/tasks/openapi.ts` | есть | `ownerId` ключу обязателен. Тип — UUID из `GET /v1/task-types` (вместо `call`, `task`, `nova_ugoda1`) |
| Закрытая активность «звонок» (aitel) | `POST /v1/tasks` + `POST /v1/tasks/{id}/complete` | иначе | Два запроса. Звонки как сущность — эпик Unitalk (после запуска) |
| `GET /deals/{id}/activities?done=0` | `GET /v1/tasks?deal=&done=false` | есть | — |
| `GET /activities/collection` (курсор) | `GET /v1/tasks` с курсором, `owner`, `from/to`, `done` | есть | Фильтры задач (`filter`, `filter_id`) — тикет `crm-filters/17` (open) |
| `PUT /activities/{id}` (передать исполнителю) | `PATCH /v1/tasks/{id}` `{ownerId}` | есть | — |
| `GET /activities/{id}`, `recents?items=activity`, `v2/activities?updated_since` (звонки Unitalk) | `GET /v1/tasks/{id}`; звонков нет | **нет** | Звонков Unitalk в CRM нет до эпика Unitalk (`.scratch/crm-build/issues/10-unitalk-epic-scope.md`, после запуска). До него transcribe-* берут звонки из истории Unitalk и пишут заметку через CRM |
| `GET /v1/users`, `/users/me` | `GET /v1/users` (id, имя, команда, `active`), `GET /v1/teams` — `apps/api/src/members/directory.ts` | есть | `users/me` для ключа не нужен: проверка ключа — любой запрос |
| `GET /v1/pipelines`, `/v1/stages` | `GET /v1/pipelines` (с этапами), `GET /v1/pipelines/{id}/stages`, `GET /v1/lost-reasons` — `apps/api/src/pipelines/openapi.ts` | есть | ID — UUID. Числовые 1, 3, 4, 7, 8, 16, 21, 24, 25, 34, 36, 54… переводятся таблицей соответствия в конфиге сервиса |
| `GET /v1/filters?type=deals` | `GET /v1/filters?type=deals` — `apps/api/src/saved-filters/openapi.ts` | есть | — |
| `GET /v1/dealFields`, `/v2/dealFields/{code}` (коды, типы, подписи вариантов) | `GET /v1/fields` — `apps/api/src/fields/fields.ts` | **нет для ключа** | Только сессия. Нужен ключу хотя бы на чтение: коды, типы, варианты (id и подпись). Без него pipedrive-database-upload не расшифрует варианты, а сервисам придётся держать UUID вариантов в конфиге |
| `POST /v2/dealFields/{code}/options` (support-form) | `POST /v1/fields/{id}/options` | **нет для ключа** | «Менеджер саппорту» в CRM — поле типа «пользователь», варианты добавлять не нужно. Можно не открывать |
| `organizations/search` (exact), `POST /organizations` | `GET /v1/organizations?name=` (содержит), `POST /v1/organizations` | иначе | Поиск по вхождению, точное совпадение проверяется на стороне сервиса |
| Регистрации списком за период (UTM и метки для аналитики) | `GET /v1/registrations/{id}`, `/v1/deals/{id}/registrations`, `/v1/contacts/{id}/registrations` — `apps/api/src/registrations/openapi.ts` | **нет** | UTM, клик-ID, GA client_id, форма и вебинар в CRM лежат в регистрации, а не в полях сделки. Выгрузкам нужен `GET /v1/registrations?from=&to=&cursor` (или `updated_since`) с id сделки и контакта |
| Приём заявки (webhooks, webinar_auto_parser, tilda) | `POST /api/intake/registrations`, `POST /api/intake/webinar-views` | иначе, лучше | Заменяет связку «найти персону → найти сделку → создать/обновить → заметка» одним запросом. Не делает задач, не пишет поля сделки и не меняет этап (ADR 0003). Это делает автоматизация по событию `registration.created` |
| Опрос изменений сделки, вебхук «изменение сделки» с `previous.stage_id` | `deal.stage_changed` (`from`, `to`) | есть | Событие тонкое: поля (GA client_id, utm_medium) нужно дочитать запросом. Адрес принимается только `https://` и не во внутренней сети, а GA-сервис сейчас слушает `http://<host>`. Фильтра подписки по этапам нет, но лишних событий будет мало: приходят только смены этапа |
| Событие «поля сделки изменены» (`updated.deal` целиком) | — | **нет** | В каталоге нет `deal.updated` и `contact.updated`. Сейчас никому из живых сервисов не нужно. Понадобится, если появятся подписчики на поля |
| `updated.activity` (Unitalk) | `task.updated`; `call.completed` — эпик Unitalk | **нет до Unitalk** | см. звонки выше |
| Вход оплат с контрактом `submit-data` | — | **нет (по решению)** | WayForPay — внешняя интеграция (`.scratch/crm-build/map.md`, решение 02.12). paymentwebpage остаётся хабом оплат и пишет в CRM ключом. Поля оплат («оплачено через форму» 121, «Бронь» 171, «Дата брони», «Оплатил») по решению не заводятся: «это платёж». Куда класть факт оплаты, нужно решить (поле, товар или заметка) |
| Пакетная запись, «найти или создать» | `Idempotency-Key`, приём регистраций | иначе | Пакетных запросов нет. При 600 запросах в минуту на ключ не требуются |
| Внешние ID записей (Pipedrive id ↔ CRM UUID) | таблица `external_link` (`packages/db/src/schema.ts:141`) | **нет в API** | Таблица есть, API нет. Для переходного периода и будущего импорта полезен `GET /v1/deals?external=pipedrive:<id>` |

### 3.3. Что добавить в CRM (по важности)

1. **Открыть ключу метаданные полей:** `GET /v1/fields?entity=deal|contact` с кодами, типами, вариантами (UUID и подпись) и группами в пределах прав роли. Нужно всем, кто пишет поля, и выгрузкам.
2. **Открыть ключу строки товаров сделки и каталог товаров:** «Пакет» — товар (paymentwebpage, franch-wayforpay).
3. **Список регистраций за период** с курсором: аналитика, GA client_id, «Дата и время регистрации» для auto-call-alpi.
4. **Контакт в строке списка сделок** (`include=contact`: телефоны, email): auto-call-alpi, выгрузки.
5. **Сортировка `updatedAt` и `wonAt`** в `GET /v1/deals`: проверить в тикете `crm-filters/24`.
6. **Решить метки сделок и закреплённые заметки:** понадобятся «Франчу», не ALPI.
7. **Решить, где хранить оплату** (флаги 121/171, дата брони): владелец решил «это платёж», но платежей в CRM нет.
8. **Поиск фильтра и записи по ID Pipedrive** (`source_pipedrive_id`, `external_link`) на переходный период.
9. По желанию: событие `deal.updated` с именами изменённых полей, фильтр подписки по этапу.

### 3.4. Слой, совместимый с Pipedrive, или переписывание сервисов

**Путь А — слой совместимости в CRM** (например `/pd/v1/...`). Повторяет около 40 используемых вызовов: те же пути, конверт `{success, data, additional_data.pagination}`, `?api_token=`. Чтобы сервисы переключились сменой адреса и токена, слою придётся:

- выдавать **числовые id** вместо UUID для сделок, персон, организаций, заметок, задач, пользователей, воронок, этапов, фильтров и вариантов полей. Это постоянная таблица псевдонимов на каждую сущность, а id из Pipedrive уже лежат во внешних хранилищах (SQLite ref-tgbot и transcribe, Google Sheets «Клиенты», `upsell-poll-state.json`, `.lead-recovery-state.json`);
- принимать **40-символьные ключи полей** и числовые id вариантов, переводя их в коды и UUID. Часть полей поменяла тип (SQL: несколько вариантов → один, «Купівельний намір» → да/нет, «Менеджер саппорту» → пользователь), часть ушла в регистрацию или в товар («Пакет»), часть не заводится (UTM, оплаты);
- разбирать `PUT /deals/{id}` с перемешанными полями в отдельные действия CRM (этап, win, reopen, owner, поля) в правильном порядке, с откатом при ошибке посередине;
- повторять особенности Pipedrive, на которые опираются сервисы: нечёткий `persons/search`, формат `items[].item`, `pipeline_id`, который игнорируется, `recents`, `activities/collection`, `pinned_to_deal_flag`, `label`;
- отправлять исходящие вебхуки в форматах Pipedrive v1 и v2 (`updated.deal` с `previous`, `updated.activity`).

При этом слой **не избавляет от правок в сервисах**:
- правило одной открытой сделки (409) ломает логику «всегда новая сделка»; (отменено 2026-12-23, тикет crm-deals/17)
- на переходный период сервисам нужно искать в двух системах (старые сделки остаются в Pipedrive, `.scratch/crm-mvp/issues/13-parallel-with-pipedrive.md`);
- «Франч» живёт в другом проекте CRM и требует другого ключа;
- меток и закреплённых заметок в CRM нет.

Оценка: около 15–25 тикетов (примерно 25–40 человеко-дней), плюс постоянная поддержка второго API. Слой будет конфликтовать с принципами CRM (явные действия, ADR 0003, тонкие события, права роли ключа).

**Путь Б — переписать слой Pipedrive в каждом сервисе.** Почти у всех живых сервисов работа с Pipedrive собрана в одном модуле:
- `webhooks/src/services/pipedrive.js`;
- `lead-distributor/src/pipedrive.js`;
- `support-form/src/pipedrive.ts`;
- `transcribe-*/lib/pipedrive.ts` (один код на два сервиса);
- `webinar_auto_parser/lib/pipedrive.js`;
- `auto-call-alpi/src/pipedrive.js`.

Исключение — paymentwebpage: вызовы разбросаны по монолиту `public/index.js`.

Оценка по сервисам:

| Сервисы | Оценка |
|---|---|
| ga-pipedrive-webhook, ref-tgbot, analytic-table-upload, pipedrive-database-upload, auto-call-alpi (читатели) | 0,5–1 день каждый |
| support-form, webinar_auto_parser (на приём регистраций), transcribe-alpi и transcribe-franch (общий модуль), lead-distributor | 2–3 дня каждый |
| webhooks (большая часть уходит в `POST /api/intake/registrations` плюс автоматизация задач по `registration.created`), paymentwebpage (монолит, два источника на переходный период) | 4–6 дней каждый |

Итого около 25–35 человеко-дней на сервисы плюс 6–9 тикетов дополнений CRM из 3.3. Объём сопоставим с путём А, но результат чистый и не тянет второй API навсегда.

**Рекомендация: путь Б, с общим клиентом.** Одна небольшая библиотека `alpi-crm-client` (JS/TS), которую подключают все сервисы. В ней:
- функции `findContact`, `dealsOfContact`, `createDeal`, `setStage`, `win`, `reopen`, `setOwner`, `updateFields`, `addNote`, `createTask`, `listDeals(filter)`;
- повтор по 429 с `Retry-After` и `Idempotency-Key` на каждую запись;
- файл соответствия: числовые воронки и этапы Pipedrive → UUID, 40-символьные ключи полей → коды CRM, id вариантов → UUID вариантов;
- на переходный период режим «искать в обеих системах» для оплат и звонков.

Тогда переписывание сервиса сводится к замене его модуля `pipedrive.*` на вызовы клиента. Совместимый слой в CRM не нужен.

---

## 4. Пользовательские поля, которыми пользуются интеграции

Правило переноса: в CRM поле адресуется **кодом** (`custom: {код: значение}`), а вариант — **UUID варианта**. 40-символьный ключ Pipedrive в API не используется. Значит, нужен один файл соответствия «ключ Pipedrive → код CRM, id варианта Pipedrive → UUID варианта». Его собирают один раз из `GET /v1/dealFields` Pipedrive и `GET /v1/fields` CRM (после пункта 1 из 3.3), сверяя по названию, и раздают сервисам через общий клиент.

Куда уходит поле (по `docs/setup/alpi-start-fields.md` и спецификации приёма):
- **поле** — пользовательское поле сделки или контакта (код указан);
- **рег.** — поле регистрации приёма (`packages/shared/src/intake/registration.ts`) или её `extra`;
- **товар** — строка товара сделки;
- **платёж** — не заводится, решения нет;
- **Франч** — заводится при переезде «Франча»;
- **?** — уточнить.

### 4.1. Атрибуция и регистрация (пишут webhooks, tilda-script, webinar_auto_parser; читают выгрузки, оплаты, GA, боты)

| Ключ Pipedrive | Название | Кто пользуется | В CRM |
|---|---|---|---|
| `555a7f71…` | UTM source | webhooks, tilda, оплаты, выгрузки | рег. `utm_source` |
| `e1f6e3e9…` | UTM medium | то же, GA (выбор кабинета `edcom`) | рег. `utm_medium` |
| `b6b2c9ba…` | UTM campaign; у ref-tgbot и conf-ref-bot в нём chat id реферера | webhooks, tilda, оплаты, выгрузки, ref-tgbot | рег. `utm_campaign`. Реферал → **?** (отдельное поле «Реферер» или `extra`) |
| `91f064b2…` | UTM content | то же | рег. `utm_content` |
| `b5c92382…` | UTM term | то же | рег. `utm_term` |
| `35eff8ee…`, `7454f78b…`, `ab9c27d5…`, `1872d8b7…`, `ee5aee2b…` | UTM source, medium, **campaign**, term, content вебинарного парсера (второй набор UTM) | webinar_auto_parser | рег. (UTM просмотра или `extra`). Два разных поля «UTM campaign» (`ab9c27…` и `b6b2c9…`) при переносе разводятся |
| `06456730…` | utm_webinar | webinar parser, pipedrive_db | рег. `extra` |
| `4904b6e9…` | история UTM | webhooks, tilda | не нужна: каждая регистрация — своя запись |
| `5cefea59…` | URL страницы заявки | webhooks, tilda, оплаты, pipedrive_db | рег. адрес страницы |
| `4d2a28c4…` | история URL | webhooks, tilda | не нужна (регистрации) |
| `e97cf069…` | Форма (formtype) | webhooks, tilda, оплаты, выгрузки | рег. форма |
| `29a08b50…` | Название вебинара (системное) | webinar parser, оплаты, выгрузки | рег. вебинар |
| `81043fa9…`, `bf0724c7…`, `806a4b41…`, `794d49ac…` | Названия вебинаров (список), человеческое название, ID вебинара или отчёта | webinar parser | рег., `extra` |
| `b8655f26…` | Дата регистрации (по ней lead-distributor считает свежесть, auto-call выбирает окно) | webhooks, tilda, webinar parser, lead-distributor, auto-call, выгрузки | рег. «время регистрации у источника» + `createdAt` регистрации |
| `2f0b48c9…` | Время регистрации | webhooks, auto-call | рег. (то же время) |
| `b7983259…` | ad_id | webhooks | рег. `ad_id` |
| `b82f52b5…`, `7ab53ba2…`, `b306c562…` | gclid, wbraid, gbraid | webhooks, tilda | рег. |
| `98d1a981…`, `2c9e6bb1…`, `d97f264e…` | fbclid, fbp, fbc | webhooks, tilda | рег. |
| `b066bfab…`, `332314b2…` | GA client_id, session_id | tilda, webhooks; читает GA-сервис | рег. `extra` (в наборе полей их нет). Добавить в фиксированный набор, раз GA-конверсия от них зависит |
| `0e9e1fba…` | referrer | webhooks, tilda | рег. `referrer` |
| `24c98e3d…` | visit_time | webhooks | рег. `extra` |
| `d0988cc3…` | user_agent | webhooks | рег. `user_agent` |
| `dc642333…` | subscriber_id ManyChat | webhooks, webinar parser | внешний ID (не поле), `extra` или `external_link` |
| `86e3d46a…`, `e8f3227f…` | Город, Страна | webinar parser, оплаты (читают) | рег. `extra` (по решению — данные регистрации) |
| `5abb0767…`, `b1bef3fc…`, `c8df0a2f…`, `8d24d0ec…`, `32599853…`, `8bd2440a…`, `88688af6…` | ОС, устройство, вход и выход с эфира, минуты и % просмотра, кнопки | webinar parser | `POST /api/intake/webinar-views` (начал, вышел, минуты), остальное в `extra` просмотра |
| `10215133…`, `3c384a1a…` | ниша, кол-во точек (сайт «Франча» (`<host>`)) | webhooks | Франч |
| `a60001b7…`, `cea80810…`, `ef692e24…`, `2cfc73b0…` | weblium ref, source, term, дата запроса (воронка 4) | webhooks | рег. `extra`. Воронка 4 — **?** (есть ли она в стартовой настройке) |

### 4.2. Поля работы со сделкой ALPI

| Ключ Pipedrive | Название | Кто пользуется | В CRM |
|---|---|---|---|
| `06c3c27f…` | Уровень прогрева SQL (варианты 142–146, 284 = SQL2…SQL7); в pipedrive_db назван «QL» | webinar parser (пишет), pipedrive_db | поле `sql` (один вариант SQL1–SQL7) — **?** Сверить, тот ли это ключ, что «SQL» в разборе полей. «Рівень прогріву» по решению ушёл в регистрацию |
| `e6cfa976…` | Прогрев (warmup) | pipedrive_db (читает) | **?** |
| `6b4eb990…` | Відділ продажів (191 «ВП_1…», 192 «Реєстрації, які пропустили ефір») | webhooks, tilda, webinar parser, support-form | поле `viddil_prodazhiv` (2 варианта) |
| `faedbe44…` | Первичное касание (`1`, `2`, `4`) | webhooks, tilda, support-form, pipedrive_db | поле `pervynnyi_dotyk` (заведён только вариант «4»: добавить «1» и «2») |
| `bc2166c8…` | Менеджер саппорту | support-form | поле `menedzher_sapportu` (тип «пользователь»: значение — id участника) |
| `8f5e16bd…` | Якість ліда | transcribe-alpi (пишет), pipedrive_db | поле `yakist_lida` (один вариант B0/B1/B3/Не визначено). Причины B1 стали причинами проигрыша: transcribe-alpi нужна новая логика |
| `46250b2f…` | Тип клієнта | transcribe-alpi | поле `typ_kliienta` |
| `5dc6e83b…` | Професія клієнта | transcribe-alpi | поле `profesiia_kliienta` |
| `ccc7a822…` | Типаж ЦА | transcribe-alpi | поле `typazh_tsa` |
| `fa7b2789…` | Головний мотив в AI | transcribe-alpi | поле `holovnyi_motyv_v_ai` |
| `c6ec2382…` | Купівельний намір (494 Так / 495 Ні) | transcribe-alpi | поле `kupivelnyi_namir` (да/нет: тип изменился) |
| `b29394e8…` | Бар'єр | transcribe-alpi | поле `barier` |
| `98cd2c02…` | Пріоритет (P1–P3) | transcribe-alpi | поле `priorytet` |
| `0ea425db…` | Коментарі | transcribe-alpi, webinar parser | заметки сделки (по решению «Комментарии» → заметки) |
| `41a0cd33…` | Канал у месенджерах (общее с «Франчем») | transcribe-* | **?** (в стартовых полях ALPI нет) |
| `1f3cc0ee…` | Деталізація закриття | pipedrive_db (читает подписи) | поле `detalizatsiia_zakryttia` |
| `b7434f78…` | Пакет (enum, опции 124…558) | paymentwebpage (пишет и ищет бронь), support-form (читает), pipedrive_db | **товар** в сделке: каталог товаров = список пакетов. Нужен API товаров для ключа |
| `100f38c9…` | Telegram (сделки) | paymentwebpage, zenedu, tgindealscript | поле контакта `telegram` |
| `0b80a49e…` (опция 121), `995c31c1…` (опция 171), `109f3c6e…` | «оплачено через форму» (?), «Бронь» (?), Дата брони | paymentwebpage, zenedu | **платёж**: решения нет (см. 3.3, пункт 7) |
| `6b456f12…` | Оплатил | franch-wayforpay | платёж / Франч |
| `f8ee6bd3…` | Кваліфікація (Є бізнес / Працюю сам(а) / Бізнесу немає) | webhooks, lead-distributor | Франч (по решению владельца) |

### 4.3. Поля «Франча» (после MVP)

transcribe-franch пишет вручную 21 поле:
- Эксперт `1272450e…`;
- Hunter `aa0f3be3…`;
- Название компании `6b5652db…`;
- Направление бизнеса `3ba0ecd7…`;
- Доп. `b9838cda…`;
- Как давно работают `946618b5…`;
- К-во бизнес-юнитов `d0d756e5…`;
- Страна регистрации `eeb00354…`;
- Локация `c011a58f…`;
- Запросы на франшизу `b507fade…`;
- Обращался к конкурентам `924d119d…`;
- Первичный запрос `2d8ef298…`;
- Подготовка к встрече `ff7f06cc…`;
- Сайт `38215f0d…`;
- Соц. сети `23439d36…`;
- Кто в компании / Роль `b2b2ff0f…`;
- Комментарий `9e75f0e9…`;
- Приоритет `b1331f27…`;
- VIP `bdb68af1…`;
- Канал в мессенджерах `41a0cd33…`;
- Материалы перед встречей `db31a41b…`.

Кроме них:
- поле организации «Сайт» `631601c8…`;
- метка 66 «Назначена встреча»;
- «Кваліфікація» `f8ee6bd3…`.

Все они заводятся при переезде «Франча». Варианты «Эксперт» и «Hunter» — имена сотрудников: их делают полями типа «пользователь», как «Менеджер саппорту».

### 4.4. Что делать при переносе

1. Собрать **файл соответствия** `pipedrive-map.json`: ключ поля → код CRM или «рег./товар/платёж/нет»; id вариантов → UUID; числовые воронки и этапы → UUID; пользователи Pipedrive → id участников CRM. Делается один раз скриптом после пункта 1 из 3.3, сверка по названию, проверка глазами.
2. Решить вопросы со знаком **?**:
   - что такое `06c3c27…` и `e6cfa97…`;
   - куда класть реферера (`b6b2c9…` у ботов);
   - «Канал у месенджерах»;
   - воронку 4;
   - поля оплат;
   - варианты «Первинний дотик» 1 и 2.
3. Добавить GA client_id и session_id в фиксированный набор полей регистрации или договориться читать их из `extra`.
4. Помнить о смене типов (множественный → один вариант, вариант → да/нет, вариант с именами → пользователь): сервисам, которые пишут эти поля, нужна новая логика значений, а не только новые ключи.

---

## 5. Риски, порядок переключения, что не проверено

### 5.1. Риски

1. **Две системы на переходный период.** Новые сделки появляются в CRM, старые остаются в Pipedrive. Оплаты (paymentwebpage) и звонки (transcribe-*) приходят по клиентам из обеих. Без поиска «в обеих» оплата старого клиента создаст лишнюю сделку в CRM, а разбор звонка потеряется.
2. **Правило одной открытой сделки (409).** Ломает сценарии «всегда новая сделка»: support-form, `manychatWebhook`, консультации в webhook3, «Оплата» и дубль допродажи в paymentwebpage. Логику нужно переделать до переключения. — отменено 2026-12-23, тикет crm-deals/17: правила нет, «всегда новая сделка» работает.
3. **Числовые ID во внешних хранилищах:** SQLite ref-tgbot и transcribe, Google Sheets «Клиенты» (ссылки на сделки), `upsell-poll-state.json`, `.lead-recovery-state.json`, MySQL `pipedrive_db`, лист «ВИГРУЗКА (СРМ)». В CRM ID — UUID. Отчёты и формулы в Sheets, привязанные к числовым ID, сломаются.
4. **Атрибуция переезжает из полей сделки в регистрации.** Выгрузки аналитики, строка оплаты в Sheet и GA-конверсия читают UTM и client_id из сделки. В CRM их там нет, пока не появится список регистраций (3.3, пункт 3).
5. **«Пакет» стал товаром, а товары ключу закрыты.** Без этого paymentwebpage не переключить.
6. **CRM ничего не делает сама (ADR 0003).** Задачи «Перезвонить клиенту» и «Повторна угода», `touch`, «Відділ продажів» при приёме, назначение ответственного — всё это должна делать внешняя автоматизация по `registration.created`. Её нужно написать: это новый сервис или новый код в webhooks.
7. **Права ключа.** Роль с охватом «свои» или «команда» видит у ключа только общую очередь, а поиск контакта вне охвата отдаёт `outOfScope` без данных. Интеграциям нужна роль с охватом «все». Смена ответственного требует права «передача сделок».
8. **Вебхуки CRM только на `https://` и не во внутреннюю сеть.** ga-pipedrive-webhook слушает `http://<host>`, нужен адрес на `<host>` с TLS. События тонкие: на каждое нужен дочитывающий GET (в пределах 600 в минуту).
9. **Заметки — простой текст.** HTML-разборы transcribe и ссылки paymentwebpage нужно переформатировать.
10. **Лимит 600 запросов в минуту на ключ.** Лимит общий на все процессы одного ключа: выдавать ключ на каждый сервис. Счётчик пока в памяти одного процесса API.
11. **Нет звонков до эпика Unitalk.** transcribe-alpi (самая большая нагрузка) до него держится только на истории Unitalk. Если интеграция Unitalk с Pipedrive (активности со ссылкой на запись) выключится вместе с Pipedrive, сигнал `updated.activity` пропадёт.
12. **CRM пока не выложена.** Эпик запуска (`.scratch/crm-build/issues/12-launch-epic-scope.md`) не сделан. Боевого адреса, резервных копий и мониторинга ещё нет.
13. **Секреты и доступ.** В cron-скриптах сервера B секреты лежат в тексте; при переезде вынести. Эндпоинт fbsender без авторизации. У franch-wayforpay нет проверки подписи. При переезде вынести секреты и закрыть доступ.

### 5.2. Порядок переключения

0. **Подготовка в CRM** (до запуска ALPI):
   - пункты 1–5 из 3.3;
   - перенос фильтров Pipedrive (`crm-filters/09`) с таблицей «старый id фильтра → UUID» для 735, 101073, 420, 253;
   - ключ API на каждый сервис с ролью «все», источник регистраций на каждый поток приёма;
   - файл соответствия полей;
   - общий клиент `alpi-crm-client`.
1. **Читатели в тестовом режиме**, пока Pipedrive главный: analytic-table-upload, pipedrive-database-upload (пишут в отдельный лист или таблицу из CRM, сверка с Pipedrive), ref-tgbot, auto-call-alpi (сухой прогон без Keycall). Риск нулевой, зато проверяется API.
2. **День запуска ALPI, входящий поток** (одновременно, иначе лиды разъедутся):
   - webhooks, ALPI-маршруты (`/webhook2`, `/webhook3`, `/webhook6`, `/webhookref`, `/webhookadquiz`, `/manychat*`, `/webhook-conf2026`, `/webhook-note`) → `POST /api/intake/registrations`;
   - lead-recovery сверяет с CRM;
   - webinar_auto_parser → регистрации и `webinar-views`;
   - автоматизация задач по `registration.created`;
   - alpi-sites читает новый файл состояния.
3. **Сразу после:**
   - paymentwebpage, с поиском в обеих системах и событием `deal.won` вместо опроса;
   - support-form;
   - ga-pipedrive-webhook → `deal.stage_changed`, этапы по UUID;
   - auto-call-alpi и ref-tgbot на боевых данных CRM (плюс старые сделки из Pipedrive, пока они нужны).
4. **transcribe-alpi:** история Unitalk → поиск контакта по телефону в CRM → заметка и поля. Пока идёт переходный период, ищет в обеих системах.
5. **После MVP, проект «Франч»:**
   - webhooks, Франч-маршруты (`/webhook1`, `/manychatWebhookFranch`, `/webhook-weblium-franch`, `/meetWebhookFranch`, `/calendlyWebhookFranch`);
   - franch-calendar;
   - lead-distributor;
   - transcribe-franch;
   - franch-aitel и franch-wayforpay, если ещё нужны.

   Перед этим решить метки, закреплённые заметки и поля «Франча».
6. **Не переносить, а выключить:** tilda-script (остановлен), zenedu-orders-script, conf-ref-bot, pipelines-counter, payment-accept-bot (проверить, нужен ли), fbsender (проверить). tgindealscript не нужен: Telegram теперь поле контакта.

### 5.3. Что не удалось проверить

- Совпадают ли значения `PIPEDRIVE_API_KEY` (lead-distributor) и токена franch-aitel с общим токеном (сравнивались хеши только у части файлов).
- Названия опций 121 (`0b80a49e…`) и 171 (`995c31c1…`), имя воронки 4, названия этапов 36, 2, 3, 9, 7 (GA): в коде их нет, нужен `GET /v1/dealFields` и `/v1/stages` Pipedrive.
- Список вебхуков и автоматизаций в самом аккаунте Pipedrive. Подтверждены только две подписки `updated.activity`. Подписку GA (`updated.deal`) и источник POST для pipelines-counter я видел только со стороны приёмника.
- **Интеграции вне двух серверов:**
  - приложения Marketplace Pipedrive (в первую очередь Unitalk, который пишет активности звонков прямо в Pipedrive);
  - Zapier, Make, n8n;
  - прямые вызовы из ManyChat, Tilda, Calendly с другими токенами;
  - Google Sheets-скрипты.

  Инвентаризация их не покрывает. Это стоит проверить в настройках Pipedrive («Инструменты и приложения», «Вебхуки», «Автоматизации») и в списке токенов пользователей.
- alpi-crm: описание `/v1/openapi.json` не собиралось запуском, маршруты ключа взяты из `keyRoute` в коде. Войдут ли `updatedAt` и `wonAt` в сортировку тикета `crm-filters/24`, пока неизвестно. Нет ли у воронок стартовой настройки воронки 4 (Weblium), не проверено.
- Точные соответствия полей с **?** в разделе 4 (особенно `06c3c27…` против поля `sql` и `e6cfa97…`).
