# Таблицы задач и типов задач с изоляцией проектов

Type: task
Status: claimed 2026-12-02T23:14Z
Branch: crm-tasks/01
Risk: high
Blocked by: —
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункты 2, 3, 13); .scratch/crm-tasks/spec.md («Модель данных», «Решено без владельца — подтвердить»); .scratch/crm-mvp/issues/08-activities.md

## Что сделать

Новая миграция и типы — без API и экранов:

1. `task_type` — `id`, `project_id`, `name` (1–80 символов), `icon` (ключ значка — ключи `icon_key` Pipedrive, см. `spec.md` «Стартовые типы задач»; `check` по списку), `sort` (int), `archived_at`, `created_at`; уникальность названия среди неархивных в проекте.
2. `task` — поля из `spec.md` («Модель данных»): `type_id`, `subject`, `start_date`, `start_time` (null — на день), `end_date`, `end_time`, `priority` (`low|medium|high` или null), `busy` (`busy|free`), `note`, `owner_id`, `deal_id`, `organization_id`, `done_at`, `done_by`, `result` (7 значений или null), `created_by`, `api_key_id`, `created_at`, `updated_at`, `deleted_at`. Проверки: конец не раньше начала; `end_time` только вместе с `start_time`; `result` только у выполненной; сделка, организация, тип и ответственный — из того же проекта (составные внешние ключи `(project_id, id)`, как у сделки в `packages/db/migrations/0010_deals.ts`).
3. `task_contact` — `project_id`, `task_id`, `contact_id`, первичный ключ `(task_id, contact_id)`.
4. RLS `project_isolation` на всех трёх таблицах (образец — `0010_deals.ts:268-274`), права роли приложения по списку колонок (образец — `DEAL_INSERTABLE` `0010_deals.ts:42`, `DEAL_UPDATABLE` `0010_deals.ts:61`, grant — `275-279`). Индексы из `spec.md`.
5. Общие константы в `packages/shared/src/tasks/` — значения `priority`, `busy`, `result`, набор значков; ими пользуются API и экраны.
6. `entity_type = 'task'` для `change_log` (ограничение `packages/db/migrations/0009_contacts.ts:144` его уже пускает — проверить тестом).

## Where in code

- `packages/db/migrations/**` — новая миграция
- `packages/db/src/schema.ts` — `TaskTypeTable`, `TaskTable`, `TaskContactTable`
- `packages/db/src/project-isolation.test.ts` — новые таблицы в проверке «у каждой таблицы с `project_id` есть RLS» (строка 457) и в записи в чужой проект (421)
- `packages/shared/src/tasks/**` — новое: константы и типы
- `packages/shared/src/index.ts` — экспорт
- `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts` — 0036_tasks в жёстких списках наката и отката (добавлено оркестратором после ранней проверки)

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
- [ ] Тест изоляции: задача, тип и связь с контактом проекта A не видны в контексте B без фильтра в коде; вставка задачи проекта B со сделкой, типом или ответственным проекта A отклоняется базой.
- [ ] Тест ограничений: конец раньше начала, `end_time` без `start_time`, `result` у невыполненной, неизвестный `priority` — отказ базы.
- [ ] Тест красный на мутанте: если у `task` снять политику RLS, тест изоляции падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

## Результат
