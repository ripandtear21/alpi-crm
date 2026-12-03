# Модель: владелец-ключ и встроенные фильтры у сохранённых фильтров, таблица «Обране»

Type: task
Status: open
Risk: high
Blocked by: —
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 4, 5); .scratch/crm-filters/spec.md («Модель данных», «Решено без владельца — подтвердить»); начинать после ручной приёмки crm-tasks/13 (номер другого эпика в Blocked by не читается — см. spec.md, первый абзац)

## Что сделать

Новая миграция и типы — без API и экранов:

1. `saved_filter`:
   - `owner_id` — необязательный; новые столбцы `api_key_id uuid` (составной внешний ключ `(project_id, api_key_id)` на `api_key`), `builtin_key text` (`check` по списку `open_without_tasks|lost|stale|older_than_3_months`), `source_pipedrive_id integer`, `updated_by text` (пользователь), `updated_by_api_key_id uuid`;
   - ограничение «ровно один владелец»: из `owner_id`, `api_key_id`, `builtin_key` задан ровно один;
   - встроенный — только `visibility = 'project'`; фильтр ключа — `personal` или `project`;
   - уникальность `(project_id, entity, builtin_key)` и `(project_id, entity, source_pipedrive_id)` там, где значение задано;
   - индекс для поиска по названию в проекте и сущности (`lower(name)`);
   - права роли приложения на новые столбцы (образец — grant в `packages/db/migrations/0014_saved_filters.ts:171`).
2. `filter_favorite` — `id`, `project_id`, `user_id`, `kind` (`filter|user|team`), `saved_filter_id`, `target_user_id`, `team_id`, `sort`, `created_at`; по `kind` задана ровно одна цель; составные ключи `(project_id, …)` на `saved_filter`, `team` (каскадное удаление вместе с целью) и участника проекта; уникальность `(project_id, user_id, kind, цель)`. RLS `project_isolation` (образец — `0014_saved_filters.ts:165-170`), `grant select, insert, update, delete` роли приложения.
3. Типы таблиц — `packages/db/src/schema.ts`.
4. Общие константы и типы в новом `packages/shared/src/saved-filters/`: ключи встроенных фильтров, виды «Обране», тип ответа фильтра для `/v1/filters` (тикет 04 дополнит), экспорт из `packages/shared/src/index.ts`. `packages/shared/src/filters/**` не править — его меняет тикет 02 этой же волны.

## Where in code

- `packages/db/migrations/**` — новая миграция
- `packages/db/src/schema.ts` — `SavedFilterTable` (новые столбцы), `FilterFavoriteTable`
- `packages/db/src/project-isolation.test.ts` — `filter_favorite` в проверке «у каждой таблицы с `project_id` есть RLS» и в записи в чужой проект
- `packages/db/src/*.test.ts` — тест ограничений рядом с тестами миграций
- `packages/shared/src/saved-filters/**` — новое
- `packages/shared/src/index.ts` — экспорт

## Done when

- [ ] Миграция применяется на чистую базу и на базу с фильтрами старого вида (они остаются с `owner_id`), и откатывается.
- [ ] Тест изоляции: строка «Обране» и фильтр ключа проекта A не видны в контексте B без фильтра в коде; «Обране» проекта B со ссылкой на фильтр, команду или пользователя проекта A отклоняется базой.
- [ ] Тест ограничений: фильтр без владельца или с двумя владельцами, встроенный с `visibility = 'personal'`, фильтр ключа с `team`, повтор `builtin_key` в проекте и сущности, повтор `source_pipedrive_id` — отказ базы; удаление фильтра и команды уносит их строки «Обране».
- [ ] Тест красный на мутанте: если у `filter_favorite` снять политику RLS, тест изоляции падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — RLS, составные ключи, владелец-ключ.

## Результат
