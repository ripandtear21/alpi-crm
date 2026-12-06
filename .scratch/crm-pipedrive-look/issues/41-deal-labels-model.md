# Метки сделок: таблицы, RLS и справочник /v1/deal-labels

Type: task
Status: done 2026-12-06T05:37Z
PR: #230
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
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts apps/api/src/deal-labels/deal-labels.test.ts` exit 0 · mac - · 3e3b7740486e44547d3715cd95099f425f6b615d
  - evidence: review pass · PR #230 · - - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7
- [ ] Тест справочника на embedded PostgreSQL: администратор создаёт, переименовывает, меняет цвет и порядок, удаляет метку; занятое название — `409`; 101-я метка — `422`; менеджер без права «воронки» — `403`; удаление снимает метку со сделок и пишет запись в журнал.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deal-labels/deal-labels.test.ts` exit 0 · mac - · 3e3b7740486e44547d3715cd95099f425f6b615d
  - evidence: review pass · PR #230 · - - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7
- [ ] Тест ключом (образец — `apps/api/src/deals/api-key.test.ts`): `GET /v1/deal-labels` — `200`; `POST`, `PATCH`, `DELETE` ключом — `403 API_KEY_NOT_ALLOWED`; ключ проекта B меток проекта A не видит.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deal-labels/deal-labels.test.ts` exit 0 · mac - · 3e3b7740486e44547d3715cd95099f425f6b615d
  - evidence: review pass · PR #230 · - - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7
- [ ] Ограничение базы: связь без автора или с двумя авторами не вставляется.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 3e3b7740486e44547d3715cd95099f425f6b615d
  - evidence: review pass · PR #230 · - - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7
- [ ] `GET /v1/openapi.json` описывает `GET /v1/deal-labels`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deal-labels/deal-labels.test.ts` exit 0 · mac - · 3e3b7740486e44547d3715cd95099f425f6b615d
  - evidence: review pass · PR #230 · - - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47609317504 · ci - · 1798f3e6a1193ded7aa56ced18e78603a6d3b5f7

Проверка: max-review и линза безопасности (`security`) — новые таблицы, RLS, составные ключи.

## Результат

- Миграция `packages/db/migrations/0050_deal_labels.ts`: `deal_label` (уникальный индекс `deal_label_name_key` по `(project_id, lower(name))`, проверки `deal_label_name_valid` и `deal_label_color_values`) и `deal_label_link` (первичный ключ `(deal_id, label_id)`, составные ключи `deal_label_link_deal_fkey`, `deal_label_link_label_fkey`, `deal_label_link_api_key_fkey`, проверка `deal_label_link_one_author`); RLS `project_isolation` на обеих; права роли приложения — по списку столбцов, связь без правки.
- Справочник `apps/api/src/deal-labels/deal-labels.ts`, описание `GET` — `apps/api/src/deal-labels/openapi.ts`; общие типы и 8 цветов — `packages/shared/src/deal-labels.ts`.
- Предел 100 меток держит API под рекомендательной блокировкой проекта (`pg_advisory_xact_lock`) на время транзакции создания. Повтор названия, в том числе при гонке двух запросов, — нарушение индекса `deal_label_name_key` (23505), ответ `409 LABEL_NAME_TAKEN`.
- `deal_label.created_by` может быть пустым: автор не пользователь (перенос из Pipedrive, `crm-pipedrive-sync/24`). Принято оркестратором.
- Отступление от пункта 4 «Что сделать»: кроме `deal_label.created|updated|deleted` журнал пишет `deal_label.reordered` на `PUT /v1/deal-labels/order` (`details.after.ids`), как соседние справочники (типы задач, причины проигрыша); решение оркестратора по ранней проверке.
- Ключи 8 цветов (`green`, `blue`, `red`, `yellow`, `orange`, `purple`, `pink`, `gray`) — принято без владельца, подтвердить.
- Долг для тикета 42: внешний ключ `deal_label_link_api_key_fkey` без `on delete` — удаление ключа API, у которого есть связи меток (например, ключ seed), упрётся в него.
- Вне перечня файлов, с разрешения оркестратора (красный CI, раунд 1): `apps/api/src/deals/deals.test.ts` — тест отката 0010_deals первым откатывает 0050_deal_labels: `deal_label_link` ссылается на `deal` составным ключом, без этого `drop table deal` отказывал.
