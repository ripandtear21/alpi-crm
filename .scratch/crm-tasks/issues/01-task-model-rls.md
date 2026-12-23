# Таблицы задач и типов задач с изоляцией проектов

Type: task
Status: done 2026-12-02T23:58Z
PR: #102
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
- `apps/api/src/deals/deals.test.ts` (откат 0010_deals: сначала `down` 0036_tasks — задачи ссылаются на deal), `apps/api/src/contacts/contacts.test.ts` (список таблиц со столбцом `organization_id` — плюс `task`) — добавлено исполнителем после красного `pnpm verify`, по образцу разрешения выше; подтвердить оркестратору

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 45f611881a3c35390b188665efa1d28fa95f8b9e
  - evidence: review pass · PR #102 · - - · fd2183a6ffa758380b238ce01e89b7987c116f5a
- [ ] Тест изоляции: задача, тип и связь с контактом проекта A не видны в контексте B без фильтра в коде; вставка задачи проекта B со сделкой, типом или ответственным проекта A отклоняется базой.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 45f611881a3c35390b188665efa1d28fa95f8b9e
  - evidence: review pass · PR #102 · - - · fd2183a6ffa758380b238ce01e89b7987c116f5a
- [ ] Тест ограничений: конец раньше начала, `end_time` без `start_time`, `result` у невыполненной, неизвестный `priority` — отказ базы.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 45f611881a3c35390b188665efa1d28fa95f8b9e
  - evidence: review pass · PR #102 · - - · fd2183a6ffa758380b238ce01e89b7987c116f5a
- [ ] Тест красный на мутанте: если у `task` снять политику RLS, тест изоляции падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · mutant without RLS on task: `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 1, 3 tests red · mac - · 45f611881a3c35390b188665efa1d28fa95f8b9e
  - evidence: review pass · PR #102 · - - · fd2183a6ffa758380b238ce01e89b7987c116f5a
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 45f611881a3c35390b188665efa1d28fa95f8b9e
  - evidence: review pass · PR #102 · - - · fd2183a6ffa758380b238ce01e89b7987c116f5a
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46996440982 · ci - · fd2183a6ffa758380b238ce01e89b7987c116f5a

## Результат

- Миграция `packages/db/migrations/0036_tasks.ts`: таблицы `task_type`, `task`, `task_contact`; RLS `project_isolation` на всех трёх; типы `TaskTypeTable`, `TaskTable`, `TaskContactTable` в `packages/db/src/schema.ts`.
- Составные внешние ключи `(project_id, …)`: `task_type_fkey`, `task_owner_fkey` (на `project_member`), `task_deal_fkey`, `task_organization_fkey`, `task_api_key_fkey`, `task_deleted_by_api_key_fkey`, `task_contact_task_fkey`, `task_contact_contact_fkey`.
- Проверки: `task_end_after_start` (конец не раньше начала; в один день `end_time >= start_time`, нулевая длительность допустима), `task_end_time_needs_start_time`, `task_result_only_done`, `task_done_by_only_done`, `task_priority_values`, `task_busy_values` (по умолчанию `busy`), `task_result_values`, `task_subject_valid` (1–255), `task_note_valid` (до 20 000; отменено 2026-12-24, 13.0.5, тикет crm-deals/24: до 100 000, миграция 0073), `task_type_name_valid` (1–80), `task_type_icon_values` (12 ключей), уникальный индекс `task_type_name_active`.
- Индексы: `task_owner_start_idx (project_id, owner_id, start_date)`, `task_deal_open_idx (project_id, deal_id) where done_at is null and deleted_at is null`, `task_trash_idx (project_id, deleted_at desc, id desc) where deleted_at is not null`, `task_contact_contact_idx (project_id, contact_id)`.
- Константы `packages/shared/src/tasks/index.ts`: `TASK_PRIORITIES`, `TASK_BUSY_VALUES`, `DEFAULT_TASK_BUSY`, `TASK_RESULTS` (`connected`, `voicemail`, `no_answer`, `completed`, `rescheduled`, `no_show`, `cancelled`), `TASK_TYPE_ICONS`, `MAX_TASK_TYPE_NAME_LENGTH` = 80, `MAX_TASK_SUBJECT_LENGTH` = 255, `MAX_TASK_NOTE_LENGTH` = 20 000 (отменено 2026-12-24, 13.0.5, тикет crm-deals/24: 100 000).
- `change_log` принимает `entity_type = 'task'` под ролью приложения — тест «change_log принимает entity_type 'task'…» в `packages/db/src/project-isolation.test.ts`.
- Мутант (проверено 2026-12-03, один прогон каждого): (1) у `task` не включена RLS и нет политики — `pnpm vitest run packages/db/src/project-isolation.test.ts` завершился с кодом 1, упали 3 теста: «каждая таблица с project_id под RLS…», «select * без where…» (`expected { table: 'task', count: 2 } to deeply equal { table: 'task', count: 1 }`) и «внутри withProject(A) нельзя записать строку задач в проект B…»; (2) RLS включена, политики у `task` нет — код 1, упали 7 тестов, среди них «select * без where…» (`count: 0` вместо 1). Мутанты откачены.

Решено без владельца — подтвердить (сверх `spec.md`, принято ранней проверкой):
- Корзина задач — как у заметок: столбцы `deleted_by` (пользователь) и `deleted_by_api_key_id` (ключ API того же проекта), только у задачи в корзине и не вместе; у `alpi_app` есть `DELETE` на `task`; триггер `task_history_purge` стирает историю задачи (`change_log`, вид `task`) вслед за строкой. Тикету 04 не нужна своя миграция для «Кошика».
- Окончательное удаление сделки удаляет её задачи (как заметки); удаление организации обнуляет `organization_id` задачи; удаление контакта удаляет его строку `task_contact`.
- Автор задачи — ровно один: `created_by` (пользователь) или `api_key_id` (ключ API).
- Название типа уникально без учёта регистра (`lower(name)`) среди неархивных типов проекта; тип не удаляется, только архив.
- `end_date` обязателен: у задачи на день он равен `start_date`.

