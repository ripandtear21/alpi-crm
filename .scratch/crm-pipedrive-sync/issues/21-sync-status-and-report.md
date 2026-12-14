# Состояние синхронизации, проблемы и отчёт сверки для администратора

Type: task
Status: done 2026-12-14T04:37Z
PR: #361
Branch: crm-pipedrive-sync/21
Risk: high
Blocked by: 16
Source: .scratch/crm-pipedrive-sync/spec.md («API», «День перехода» — 0 расхождений и 0 блокирующих проблем); docs/research/pipedrive-sync.md (раздел 5, этапы 3 и 5 — отчёт расхождений)

## Что сделать

1. `apps/api/src/pipedrive-sync/status.ts` — по проекту: в зеркале ли, время последнего опроса, последней полной сверки, последнего события вебхука (когда эпик запуска включит приёмник); проблемы по кодам (блокирующие отдельно); отчёт последней сверки — число и сумма сделок по воронкам и этапам в CRM и в Pipedrive, строки с разницей; ход фоновой загрузки истории и файлов (сделано / всего).
2. `apps/api/src/pipedrive-sync/status-routes.ts` — `GET /v1/pipedrive-sync/status` и `GET /v1/pipedrive-sync/issues?code=&cursor=` (`spec.md`, «API»): только администратор проекта сессией; ключу API — `403 API_KEY_NOT_ALLOWED`; проблемы — только своего проекта и аккаунтные без проекта (`project_id is null`) — только администратору системы. Подключить в `apps/api/src/app.ts`, описать в OpenAPI.
3. Экран `apps/web/src/routes/settings/pipedrive-sync-page.tsx` (ссылка из настроек проекта, видна администратору): плашки «Зеркало: так/ні», времена, таблица сверки по воронкам и этапам с подсветкой разницы, список проблем с кодом и номером Pipedrive (ссылка на запись Pipedrive по номеру, без данных клиента), ход истории и файлов. uk/ru.
4. Предупреждение на экране: опроса не было больше часа; вебхук молчит больше суток при включённом вебхуке.

## Where in code

- `apps/api/src/pipedrive-sync/status.ts`, `status-routes.ts` (новое) и тесты
- `apps/api/src/app.ts`
- `apps/web/src/routes/settings/pipedrive-sync-page.tsx`, `pipedrive-sync-api.ts`, `fake-pipedrive-sync-api.ts` (новое) и тест
- `apps/web/src/router.tsx`, `apps/web/src/routes/settings/settings-page.tsx` (ссылка)
- `apps/web/src/locales/uk/settings.json`, `apps/web/src/locales/ru/settings.json`

## Done when

- [ ] Тест API: администратор проекта видит состояние и проблемы своего проекта; менеджер — `403`; ключ API — `403`; проблемы проекта B из контекста A не видны.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 6cb82c06b846c961f7e230f61516609eb7d8e15d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 64977cc06a8a6a2dc2cbc073cf07a4ebc989635a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 31585f5bf4fae912297d17014453379f35e21b0e
- [ ] Тест: отчёт сверки показывает разницу по этапу, где в CRM на одну сделку меньше, и пустую разницу, когда числа и суммы совпадают.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 6cb82c06b846c961f7e230f61516609eb7d8e15d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 64977cc06a8a6a2dc2cbc073cf07a4ebc989635a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 31585f5bf4fae912297d17014453379f35e21b0e
- [ ] Тест: в ответах нет имён, телефонов, email и названий записей — только id, коды и числа.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 6cb82c06b846c961f7e230f61516609eb7d8e15d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 64977cc06a8a6a2dc2cbc073cf07a4ebc989635a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts` exit 0 · mac - · 31585f5bf4fae912297d17014453379f35e21b0e
- [ ] Тест интерфейса: экран показывает разницу и блокирующие проблемы; предупреждение «опроса не было больше часа».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/pipedrive-sync-page.test.tsx` exit 0 · mac - · 6cb82c06b846c961f7e230f61516609eb7d8e15d
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/pipedrive-sync-page.test.tsx` exit 0 · mac - · 64977cc06a8a6a2dc2cbc073cf07a4ebc989635a
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/pipedrive-sync-page.test.tsx` exit 0 · mac - · 31585f5bf4fae912297d17014453379f35e21b0e
- [ ] `GET /v1/openapi.json` описывает оба маршрута.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts apps/api/src/http/http.test.ts` exit 0 · mac - · 6cb82c06b846c961f7e230f61516609eb7d8e15d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts apps/api/src/http/http.test.ts` exit 0 · mac - · 64977cc06a8a6a2dc2cbc073cf07a4ebc989635a
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/status-routes.test.ts apps/api/src/http/http.test.ts` exit 0 · mac - · 31585f5bf4fae912297d17014453379f35e21b0e
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49212993399 · ci - · 8813b509f6534b43b107a3bd99eab588905f99b1

Проверка: max-review и линза безопасности (`security`) — видимость проблем между проектами и ролями.

## Результат

- `apps/api/src/pipedrive-sync/status.ts` — `readSyncStatus`: зеркало (`project.pipedrive_mirror`); последний опрос — самое раннее `last_poll_at` курсоров сущностей загрузки, кроме `field` (описания полей опрос читает раз в час); последняя сверка и её отчёт — строка `reconcile` курсора (`backfill_state`, разбор zod: битая строка пропускается); последнее событие вебхука — самое позднее `pipedrive_inbox.received_at`. Предупреждения: `POLL_STALE` — проект в зеркале, а опроса не было или он старше часа (`POLL_STALE_MS`); `WEBHOOK_SILENT` — проект в зеркале, от вебхука было хоть одно событие, и последнее старше суток (`WEBHOOK_SILENT_MS`). Проблемы проекта по кодам (`open`, `blocking`). Отчёт сверки — только строки воронок, чей маршрут (`pipedrive_route`) ведёт в этот проект; у строки — id воронки и этапа Pipedrive, id воронки и этапа CRM по ссылкам проекта, валюта, число и сумма в обеих системах, `diff` (CRM минус Pipedrive) или `null`, когда числа и суммы совпадают; `differences` — число строк с разницей. Ход загрузки истории и файлов — `backfill_state` `{done,total}` курсоров `deal_history` и `file` (`BACKFILL_ENTITIES`). Администратору системы — часть `account`: проблемы аккаунта без проекта по кодам (`pipedrive_account_issues()`), строки воронок без маршрута, неудачные записи сверки (`failed`, первые 200) и их число (`failedTotal`); остальным `account: null`.
- `listIssues` — открытые проблемы проекта, новые сверху (`last_seen_at desc, id desc`), курсор — общие помощники `filters/page.ts` (сортировка `lastSeenAt:desc`, время до микросекунд и id; невозможная дата, чужой или испорченный курсор — `400 INVALID_INPUT`), `?limit=` и `?cursor=` — `PageQuerySchema` с общим пределом страницы `PAGE_LIMIT_MAX`; администратору системы — и проблемы аккаунта (`account: true`). Отбор по коду. Запросы сами ограничены проектом (`project_id = ...`) — вторая линия к политикам строк (тест на служебном подключении без политик).
- `apps/api/src/pipedrive-sync/status-routes.ts` — `GET /v1/pipedrive-sync/status` и `GET /v1/pipedrive-sync/issues?code=&cursor=&limit=` (`app.ts`, после источников регистраций): не администратор проекта (`is_admin` роли) — `403 PERMISSION_DENIED`; ключ API — `403 API_KEY_NOT_ALLOWED` при любой роли (маршруты без отметки `apiKeyRoute`); неверный курсор — `400 INVALID_INPUT`. В ответах — только id, коды, числа и время. В OpenAPI оба маршрута — со схемой безопасности `session` (cookie входа), не `bearer`; описание API (`openapi.ts`) и контракт `http.test.ts` («в описании только маршруты ключа») уточнены: маршруты со схемой `session` описаны и закрыты ключу.
- Экран `apps/web/src/routes/settings/pipedrive-sync-page.tsx` (`/settings/pipedrive-sync`, плитка «Синхронізація з Pipedrive» в настройках проекта — только администратору проекта): предупреждения, «Дзеркало: так/ні», времена опроса, сверки и вебхука; проблемы по кодам (блокирующие отдельно), список проблем с отбором по коду и «Показати ще», номер Pipedrive — ссылкой `https://app.pipedrive.com/<deal|person|organization|product>/<id>` (строка товара — на сделку; у других сущностей ссылки нет); таблица сверки с подсветкой строк с разницей, имена воронки и этапа — из воронок CRM проекта; ход истории и файлов; часть аккаунта — администратору системы. 403 — текст «нет доступа». uk/ru (`settings.json`). Стили — `pipedrive-sync.css` (новый файл вне списка тикета).
- Таблицы аккаунта (`pipedrive_cursor`, `pipedrive_inbox`) общие на все проекты (`spec.md`, «Модель данных»): проекту вне зеркала времена опроса, сверки и вебхука, отчёт сверки и ход загрузки не показываются (`null`); администратору системы — показываются.
- Экран: сумма строки отчёта с пустой валютой или с валютой не из валют CRM (`UNKNOWN_CURRENCY`, например `USDT`) — числом без знака валюты. Раньше `Intl` бросал `RangeError`, и экран не рисовался. Плитка в настройках спрашивает «администратор ли» (три запроса: доступ, участники, роли) только у пользователя с правом «пользователи и роли»: без этого права он точно не администратор, и запросов с ответом 403 нет.
- Долги волны (общий бриф волны 9), все закрыты тестом, который мутант делает красным:
  1. DL002 и DP001 (и DL001) видны администратору: отказ триггера записи сделки (`deals.ts`) и строк товаров (`deal-products.ts`) заводит блокирующую проблему в проекте записи (`withRejectedIssue`, `issues.ts`): `STAGE_DELETED`, `LOST_REASON_ARCHIVED`, `PRODUCT_ARCHIVED`; ошибка идёт дальше в итог (`failed`), как раньше. Закрывает её состоявшаяся запись в той же транзакции (`resolveRejected`) или уход сделки из проекта: `settleDeal` при проходе строк, а при удалении, объединении и переносе сделки — `resolveDealIssues` (`deals.ts`: `retireIn`, `trashLinked`, `mergeLinked`). Он закрывает и `PRODUCT_ARCHIVED` строк товаров сделки, потому что ночная сверка ушедшую сделку не перечитывает. `RECORD_TRIGGER_CODES` (`entities.ts`) теперь выводится из той же таблицы кодов. Тесты: `deals.test.ts` (DL002), `deal-products.test.ts` (PRODUCT_ARCHIVED), `issues.test.ts`.
  2. `MEMBER_NEEDS_REVIEW` (проблема проекта) — видит администратор проекта; `USER_KEEPS_ACCESS` (проблема аккаунта) — администратор системы (`status-routes.test.ts`).
  3. `docker-compose.yml` передаёт сервису `api` `PIPEDRIVE_API_TOKEN`, `PIPEDRIVE_SYNC_POLL_MINUTES`, `PIPEDRIVE_SYNC_RECONCILE_CRON`, `PIPEDRIVE_SYNC_BACKGROUND_SHARE` только подстановкой `${NAME:-}` из `.env`; тест `config.test.ts` сверяет список с переменными, которые читает `config.ts`. В `docs/setup/pipedrive-sync.md` — раздел «Опрос изменений и ночная сверка» (переменные, значения по умолчанию, где смотреть состояние).
  4. Итог сверки и неудачные записи: `reconcile.ts` сохраняет в `backfill_state` `failed` (сущность, id, код — первые `FAILED_IN_REPORT` = 200) и `failedTotal`; экран и API показывают отчёт администратору проекта, неудачные записи — администратору системы.
- Правки общих модулей (минимум для долгов): `issues.ts`, `entities.ts`, `deals.ts`, `deal-products.ts` (после тикета 27 — обёртка вокруг записи вместе со строками из полей), `reconcile.ts`, `openapi.ts`, `http.test.ts`, `config.test.ts`.
- Решено без владельца, подтвердить:
  - Администратор проекта — роль с `is_admin` (как у повтора регистраций); проблемы и строки аккаунта, неудачные записи сверки — только администратору системы.
  - «Последний опрос» — самое раннее время опроса сущностей (опрос, оборвавшийся посередине, не считается); описания полей не учитываются.
  - «Вебхук включён» — от него было хоть одно событие в `pipedrive_inbox`; до приёмника (эпик запуска) предупреждения о вебхуке нет.
  - Отчёт сверки проекта — по маршруту воронки; строки воронок без маршрута — администратору системы.
  - Ссылка на запись Pipedrive — `app.pipedrive.com/<сущность>/<id>`, без поддомена компании (его в CRM нет; что Pipedrive по такой ссылке открывает запись вошедшему пользователю, не проверено).
  - В OpenAPI маршруты только для сессии описаны со схемой `session` (cookie входа), ключу — 403. Это отменяет правило `.scratch/crm-api/spec.md:65` («описание API … описывает только маршруты, доступные ключу»); вопрос — владельцу в конце эпика.
- Контракт для тикетов 19 и 20 (история сделок и файлы): ход загрузки экран читает из `pipedrive_cursor.backfill_state` строк `deal_history` и `file` поля `done` и `total` (целые, не меньше 0; другие поля состояния не мешают). Строки нет или в ней нет обоих чисел — «нет данных». По решению оркестратора тикет 19 добавляет `done` и `total` в своё состояние `deal_history`.
- Не сделано: `pnpm verify` локально не запускался (правило владельца) — подтверждает CI PR. Снимков экрана нет: в «Done when» нет пункта о виде, экран проверен тестом интерфейса.
