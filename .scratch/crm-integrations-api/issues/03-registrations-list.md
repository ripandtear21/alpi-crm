# Регистрации за период: GET /v1/registrations с курсором

Type: task
Status: claimed 2026-12-21T21:00Z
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
- тесты рядом; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест на embedded PostgreSQL: 120 регистраций за три дня — выдача за сутки по 50 на страницу проходит все строки суток ровно один раз в порядке прихода; регистрация, пришедшая после первой страницы, попадает в конец выдачи.
- [ ] Тест охвата: ключ с охватом сделок «свои» видит только регистрации сделок общей очереди; регистрация без сделки — только с охватом «все»; роль без «контакты: смотреть» получает `name`, `phone`, `email`, `pageUrl`, `referrer` — `null`, `extra` — `{}`.
- [ ] Тест изоляции: регистрации проекта A ключом проекта B не видны.
- [ ] `from` позже `to`, неверный `cursor`, `limit=500` — `400` с `path`.
- [ ] План запроса на 10 000 регистраций использует новый индекс (`explain` в тесте или в «Результат»).
- [ ] `GET /v1/openapi.json` описывает маршрут.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — выгрузка персональных данных ключом, охват.

## Результат
