# Модель: владелец-ключ и встроенные фильтры у сохранённых фильтров, фильтры задач, «Обране», закреплённые, срок неактивности этапа

Type: task
Status: done 2026-12-03T13:32Z
PR: #132
Branch: crm-filters/01
Risk: high
Blocked by: —
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 4, 5; ответы на вопросы спецификации 2, 5, 6); .scratch/crm-filters/spec.md («Модель данных»); docs/research/pipedrive-filters.md; начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами») (номер другого эпика в Blocked by не читается — см. spec.md, первый абзац)

## Что сделать

Новая миграция и типы — без API и экранов:

1. `saved_filter`:
   - `entity` — ещё и `tasks` (фильтры задач, ответ владельца 6; условия и API — тикет 17);
   - `owner_id` — необязательный; новые столбцы `api_key_id uuid` (составной внешний ключ `(project_id, api_key_id)` на `api_key`), `builtin_key text` (`check` по списку `open_without_tasks|lost|stale|older_than_3_months`), `source_pipedrive_id integer`, `updated_by text` (пользователь), `updated_by_api_key_id uuid`;
   - ограничение «ровно один владелец»: из `owner_id`, `api_key_id`, `builtin_key` задан ровно один;
   - встроенный — только `visibility = 'project'`; фильтр ключа — `personal` или `project`;
   - уникальность `(project_id, entity, builtin_key)` и `(project_id, entity, source_pipedrive_id)` там, где значение задано;
   - индекс для поиска по названию в проекте и сущности (`lower(name)`);
   - права роли приложения на новые столбцы (образец — grant в `packages/db/migrations/0014_saved_filters.ts:171`).
2. `filter_favorite` — `id`, `project_id`, `user_id`, `kind` (`filter|user|team`), `saved_filter_id`, `target_user_id`, `team_id`, `sort`, `created_at`; по `kind` задана ровно одна цель; составные ключи `(project_id, …)` на `saved_filter`, `team` (каскадное удаление вместе с целью) и участника проекта; уникальность `(project_id, user_id, kind, цель)`. RLS `project_isolation` (образец — `0014_saved_filters.ts:165-170`), `grant select, insert, update, delete` роли приложения.
3. `filter_pin` — закреплённые фильтры (ответ владельца 5): `id`, `project_id`, `user_id`, `saved_filter_id`, `sort`, `created_at`; составные ключи `(project_id, …)` на `saved_filter` (каскадное удаление) и участника проекта; уникальность `(project_id, user_id, saved_filter_id)`. RLS `project_isolation`, те же права роли приложения.
4. `stage.rotting_days integer` — срок неактивности этапа «Неактивна (днів)» (ответ владельца 2; таблица `stage` — `packages/db/migrations/0008_pipelines.ts:47-60`): `check` 1…3650, пусто — выключено. Настройку в API и на экране делает тикет 14, расчёт в фильтре — тикет 13.
5. Типы таблиц — `packages/db/src/schema.ts`.
6. Общие константы и типы в новом `packages/shared/src/saved-filters/`: ключи встроенных фильтров, виды «Обране», тип ответа фильтра для `/v1/filters` (тикет 04 дополнит), экспорт из `packages/shared/src/index.ts`. `packages/shared/src/filters/**` не править — его меняет тикет 02 этой же волны.

## Where in code

- `packages/db/migrations/**` — новая миграция
- `packages/db/src/schema.ts` — `SavedFilterTable` (новые столбцы), `FilterFavoriteTable`, `FilterPinTable`, таблица этапа (`rotting_days`)
- `packages/db/src/project-isolation.test.ts` — `filter_favorite` и `filter_pin` в проверке «у каждой таблицы с `project_id` есть RLS» и в записи в чужой проект
- `packages/db/src/*.test.ts` — тест ограничений рядом с тестами миграций
- `packages/shared/src/saved-filters/**` — новое
- `packages/shared/src/index.ts` — экспорт

## Done when

- [ ] Миграция применяется на чистую базу и на базу с фильтрами старого вида (они остаются с `owner_id`), и откатывается.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/saved-filters.test.ts packages/db/src/project-isolation.test.ts` exit 0 · mac - · b5f338cf28865e64d9801379c31c94b68bb371d4
  - evidence: review pass · PR #132 · - - · eae4d43140974135068597919a7f83cc114783f2
- [ ] Тест изоляции: строки «Обране», закреплённых и фильтр ключа проекта A не видны в контексте B без фильтра в коде; «Обране» и закреплённый фильтр проекта B со ссылкой на фильтр, команду или пользователя проекта A отклоняются базой.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · b5f338cf28865e64d9801379c31c94b68bb371d4
  - evidence: review pass · PR #132 · - - · eae4d43140974135068597919a7f83cc114783f2
- [ ] Тест ограничений: фильтр без владельца или с двумя владельцами, встроенный с `visibility = 'personal'`, фильтр ключа с `team`, повтор `builtin_key` в проекте и сущности, повтор `source_pipedrive_id`, `rotting_days` 0 и 4000 — отказ базы; фильтр с `entity = 'tasks'` сохраняется; удаление фильтра и команды уносит их строки «Обране» и закреплённых.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/saved-filters.test.ts` exit 0 · mac - · b5f338cf28865e64d9801379c31c94b68bb371d4
  - evidence: review pass · PR #132 · - - · eae4d43140974135068597919a7f83cc114783f2
- [ ] Тест красный на мутанте: если у `filter_favorite` снять политику RLS, тест изоляции падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 1 on the RLS mutant of filter_favorite, 3 tests red · mac - · b5f338cf28865e64d9801379c31c94b68bb371d4
  - evidence: review pass · PR #132 · - - · eae4d43140974135068597919a7f83cc114783f2
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47106858390 · ci - · eae4d43140974135068597919a7f83cc114783f2

Проверка: max-review и линза безопасности (`security`) — RLS, составные ключи, владелец-ключ.

## Результат

- Миграция `packages/db/migrations/0039_saved_filter_model.ts`: у `saved_filter` — сущность `tasks`, владелец-ключ (`api_key_id`) и встроенный ключ (`builtin_key`), «ровно один владелец», `source_pipedrive_id`, `updated_by` / `updated_by_api_key_id`, уникальности в проекте и сущности, индекс `lower(name)`; новые таблицы `filter_favorite` и `filter_pin` с RLS `project_isolation`; `stage.rotting_days` (1…3650). Откат удаляет фильтры ключей, встроенные и фильтры задач — схема 0014 их не вмещает; фильтры пользователей остаются.
- Типы — `packages/db/src/schema.ts`; общие константы и типы — `packages/shared/src/saved-filters/`.
- Тесты: ограничения, перенос старых фильтров и откат — `packages/db/src/saved-filters.test.ts`; изоляция и права роли приложения — `packages/db/src/project-isolation.test.ts`.
- Вне списка файлов, с разрешения оркестратора (ранняя проверка 2026-12-03): в списки миграций тестов `apps/api/src/task-types/task-types.test.ts`, `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts` добавлена только строка `0039_saved_filter_model`.
- Мутант (проверено один раз, 2026-12-03): в миграцию временно добавлены `drop policy project_isolation on filter_favorite` и `disable row level security`. `pnpm vitest run packages/db/src/project-isolation.test.ts` — exit 1, упали 3 теста: «каждая таблица с project_id под RLS» (filter_favorite без политики), «select * без where…» (`expected { table: 'filter_favorite', count: 6 } to deeply equal { …, count: 3 }`), «…со ссылкой на проект A — отказ базы» (вставка с project_id проекта A не отклонена политикой). Мутант убран.
