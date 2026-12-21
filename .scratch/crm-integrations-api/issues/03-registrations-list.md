# Регистрации за период: GET /v1/registrations с курсором

Type: task
Status: done 2026-12-21T22:33Z
PR: #372
Branch: crm-integrations-api/03
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — список регистраций за период); .scratch/crm-integrations-api/spec.md («API по пробелам», 03; «Решения агента, подтверждённые владельцем 2026-12-04» — период по `createdAt`); docs/research/integrations/catalogue.md (3.2 — «Регистрации списком за период», 5.1 риск 4); docs/research/integrations/analytics-kwiga.md (выгрузки читают UTM и дату регистрации); после эпика `crm-filters` (spec.md, первый абзац); после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. Миграция (следующий свободный номер): индекс `registration (project_id, created_at, id)`. Типы таблиц не меняются.
2. `GET /v1/registrations?from=&to=[&source=][&limit=&cursor=]` — `keyRoute` в `apps/api/src/registrations/openapi.ts`, обработчик в `registrations.ts`:
   - `from`, `to` — моменты ISO, промежуток `[from, to)` по `created_at` (время прихода в CRM); оба необязательны; `from` не раньше `to` — `400 INVALID_INPUT` с `path`;
   - `source` — uuid источника регистраций;
   - порядок `created_at` по возрастанию, затем `id`; курсор — значение и id последней строки; `limit` 1–200, по умолчанию 50; ответ `{ data, next_cursor }`;
   - строка — `RegistrationSchema`, как у `GET /v1/registrations/{id}`.
3. Видимость и персональные данные — те же правила, что у трёх прежних маршрутов (шапка `apps/api/src/registrations/registrations.ts`): только регистрации сделок в охвате чтения сделок роли; без сделки — только с охватом «все»; персональные данные пусты вне охвата контактов или без права «контакты: смотреть». Фильтр охвата — в SQL, а не после выборки (страница не должна быть короче из-за отброшенных строк).
4. Право — «сделки: смотреть».

## Where in code

- новая миграция в `packages/db/migrations/` (только индекс)
- `apps/api/src/registrations/**`
- `packages/db/src/project-isolation.test.ts` — новая миграция в списках миграций
- тесты рядом; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест на embedded PostgreSQL: 120 регистраций за три дня — выдача за сутки по 50 на страницу проходит все строки суток ровно один раз в порядке прихода; регистрация, пришедшая после первой страницы, попадает в конец выдачи.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] Тест охвата: ключ с охватом сделок «свои» видит только регистрации сделок общей очереди; регистрация без сделки — только с охватом «все»; роль без «контакты: смотреть» получает `name`, `phone`, `email`, `pageUrl`, `referrer` — `null`, `extra` — `{}`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] Тест изоляции: регистрации проекта A ключом проекта B не видны.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] `from` позже `to`, неверный `cursor`, `limit=500` — `400` с `path`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] План запроса на 10 000 регистраций использует новый индекс (`explain` в тесте или в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] `GET /v1/openapi.json` описывает маршрут.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations` exit 0 · mac - · 58d2b66c33e36b083a6242e6aaf90920f88bc0c9
  - evidence: review pass · PR #372 · - - · 7786cd624cad328f4f2fc83b0ea2695eafbae048
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50913666200 · ci - · 7786cd624cad328f4f2fc83b0ea2695eafbae048

Проверка: max-review и линза безопасности (`security`) — выгрузка персональных данных ключом, охват.

## Результат

**Сделано.** `GET /v1/registrations` для сессии и ключа API: `[from, to)` по `created_at`, `source`, порядок `created_at` и `id`, `limit` 1–200, `{ data, next_cursor }`. Строка — `RegistrationSchema`, как у `GET /v1/registrations/{id}`. Миграция `0062_registration_created_idx.ts` добавляет только индекс.

- **Охват и персональные данные** — теми же функциями, что у прежних трёх маршрутов (`selectVisible`, `visibleContacts`, `toView`). Охват сделок стоит в `WHERE`, страница не бывает короче из-за скрытых строк.
- **Курсор** хранит время до микросекунд (`isoMicros`): `Date` в JavaScript различает только миллисекунды, и следующая страница повторяла бы строки той же миллисекунды. Курсор привязан к порядку выдачи: курсор списков «новые сверху» здесь — `400`.
- **Моменты** `from` и `to` — с поясом, точность до миллисекунд, перед запросом приводятся к UTC. Дата без времени или без пояса — `400`.
- **Ошибки параметров** — `400 INVALID_INPUT` с `details.path` и `errors[].field`.
- Разбор курсора и сборка страницы теперь общие для трёх списков регистраций (`readCursor`, `pageOf`). Для списков сделки и контакта меняется одно: подделанный курсор с годом 0000 отвечает `400`.

**План запроса** (`explain analyze` ролью приложения, 10 000 регистраций за сутки, тестовая база): `Index Scan using registration_created_idx`, `Index Cond: ((project_id = …) AND (created_at >= …) AND (created_at < …))`, без сортировки; со второй страницы в условие индекса входит `ROW(created_at, id) > ROW(…)`. Худший случай — ни одна из 10 000 строк роли не видна, читаются все: около 11 мс.

**Решено без владельца, подтвердить: поздно зафиксированная регистрация.** `created_at` — начало транзакции приёма, а видна строка после фиксации. Приём ждёт блокировок контакта и сделки, поэтому строка с меньшим `created_at` может появиться после того, как курсор прошёл соседнюю с большим, и курсор её пропустит. Сервер этого не закрывает. Описание маршрута велит начинать следующую выгрузку с `from` на 10 минут раньше последнего полученного `createdAt` и отбрасывать повторы по `id`: это снижает риск пропуска, но не исключает его.

- Размер запаса обоснован слабо: **предела длительности транзакции приёма в коде нет** (`statement_timeout`, `lock_timeout` и `transaction_timeout` для приёма не заданы, `packages/db/src/index.ts`, `apps/api/src/intake/journal.ts`). Каждая регистрация — своя короткая транзакция, в том числе при повторном проведении журнала, поэтому 10 минут — запас с избытком, но не гарантия. Гарантию дал бы предел длительности транзакции приёма — это отдельный тикет.
- Другой путь — не отдавать регистрации последних минут — отклонён: пункт 1 «Done when» требует, чтобы новая строка сразу вставала в конец.

**Решено без владельца, подтвердить: контакт в корзине.** Данные контакта из корзины список отдаёт по прежнему правилу, как и три прежних маршрута регистраций. Вопрос владельцу отправлен.

**Долг** (по расширенному ревью):

- Цена страницы растёт с числом скрытых от роли строк периода: 200 000 скрытых — около 0,3–0,8 с (замер ревью). Предела длины периода и `statement_timeout` нет.
- Две функции `readCursor` с обратным смыслом `null` и `undefined`: `apps/api/src/registrations/registrations.ts` и `apps/api/src/history/routes.ts`. Свести к одной, а проверку года 0000 перенести в `validCursorValue` (`apps/api/src/filters/page.ts`).
- Миграция 0062 создаёт индекс без `concurrently`: на время создания запись в `registration` останавливается.

**Расхождение со спецификацией.** «Выгрузку можно продолжать с последнего курсора» верно, только пока `next_cursor` есть. На последней странице `next_cursor` — `null`, следующую выгрузку начинают с `from`. Это сказано в описании маршрута.

**Замечено вне тикета.** Подделанный курсор с годом 0000 роняет другие списки: проверено на базе, `GET /v1/deals`, `GET /v1/contacts/{id}/notes` и `GET /v1/contacts/{id}/timeline` отвечают `500 INTERNAL`. Причина — `validCursorValue` в `apps/api/src/filters/page.ts`. Данных ответ не раскрывает.
