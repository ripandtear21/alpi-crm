# Метки сделок: таблицы, RLS и справочник /v1/deal-labels

Type: task
Status: claimed 2026-12-06T04:02Z
Branch: crm-pipedrive-look/41
Risk: high
Blocked by: —
Source: перенесён из `crm-integrations-api/06` (решение оркестратора 2026-12-04 по новому порядку эпиков: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → `crm-integrations-api`, решение владельца 2026-12-04; номер 06 в том эпике свободен); решение владельца 2026-12-04 (пункт 2 этого эпика — «карточка канбана и метки»; эпик `crm-integrations-api`, пункт 2 — метки для сервисов); .scratch/crm-pipedrive-look/spec.md («Модель данных» — метки; «Подтверждено владельцем 2026-12-04» — пределы и права справочника); docs/research/integrations/webhooks-leads.md и analytics-kwiga.md на ветке `docs/crm-integrations-api` (метка 66 «Назначена встреча», несколько меток у сделки); после эпика `crm-filters` (spec.md, первый абзац)

## Что сделать

1. Миграция (следующий свободный номер):
   - `deal_label`: `id`, `project_id`, `name` (1–50 символов, уникально в проекте без учёта регистра), `color` (8 цветов — список в `packages/shared/src/deal-labels.ts`), `position`, `created_at`, `updated_at`, `created_by`;
   - `deal_label_link`: `project_id`, `deal_id`, `label_id`, `created_at`, автор — `created_by` (пользователь) или `created_by_api_key_id` (ключ API), ровно одно — ограничением базы; первичный ключ `(deal_id, label_id)`; составные внешние ключи `(project_id, deal_id)` и `(project_id, label_id)`; удаление метки — каскадом;
   - RLS `project_isolation` на обеих таблицах, как в `packages/db/migrations/0001_project_isolation.ts`; права роли приложения.
2. Типы в `packages/db/src/schema.ts`; общие типы и цвета — `packages/shared/src/deal-labels.ts`.
3. Новый модуль `apps/api/src/deal-labels/` (образец — `apps/api/src/lost-reasons/lost-reasons.ts`), подключить в `apps/api/src/app.ts`:
   - `GET /v1/deal-labels` — `keyRoute` (сессией и ключом API), право «сделки: смотреть», порядок `position`;
   - `POST /v1/deal-labels`, `PATCH /v1/deal-labels/{id}`, `PUT /v1/deal-labels/order`, `DELETE /v1/deal-labels/{id}` — только сессия, право «воронки» (`pipelines`: создавать / изменять / удалять); `DELETE` — удаление настоящее, не в архив, ответ — число сделок, с которых метка снята;
   - пределы: 100 меток в проекте (`422 LABEL_LIMIT_REACHED`); занятое название — `409 LABEL_NAME_TAKEN`; нет метки — `404 LABEL_NOT_FOUND`.
4. Журнал проекта: `deal_label.created|updated|deleted` через `recordInRequest` (`apps/api/src/audit/record.ts`); коды и подписи — `packages/shared/src/audit.ts`, `apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/locales/{uk,ru}/audit.json`.
5. `GLOSSARY.md` — термин «Метка сделки» (текст — spec.md, «Термины»).

Интерфейса здесь нет: клиент и общие компоненты — тикет 01, экран настроек — 25.

## Where in code

- новая миграция в `packages/db/migrations/`, `packages/db/src/schema.ts`, `packages/db/src/project-isolation.test.ts`
- `apps/api/src/deal-labels/**` — новое
- `apps/api/src/app.ts`
- `packages/shared/src/deal-labels.ts` — новое, `packages/shared/src/index.ts`
- `packages/shared/src/audit.ts`, `apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/locales/uk/audit.json`, `apps/web/src/locales/ru/audit.json`
- `GLOSSARY.md`

## Done when

- [ ] Тест изоляции (`packages/db/src/project-isolation.test.ts`): метки и связи проекта A не видны в контексте B без фильтра в коде; связь с меткой чужого проекта не вставляется (составной ключ).
- [ ] Тест справочника на embedded PostgreSQL: администратор создаёт, переименовывает, меняет цвет и порядок, удаляет метку; занятое название — `409`; 101-я метка — `422`; менеджер без права «воронки» — `403`; удаление снимает метку со сделок и пишет запись в журнал.
- [ ] Тест ключом (образец — `apps/api/src/deals/api-key.test.ts`): `GET /v1/deal-labels` — `200`; `POST`, `PATCH`, `DELETE` ключом — `403 API_KEY_NOT_ALLOWED`; ключ проекта B меток проекта A не видит.
- [ ] Ограничение базы: связь без автора или с двумя авторами не вставляется.
- [ ] `GET /v1/openapi.json` описывает `GET /v1/deal-labels`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — новые таблицы, RLS, составные ключи.

## Результат
