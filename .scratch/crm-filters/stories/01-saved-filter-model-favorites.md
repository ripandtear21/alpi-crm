# Code story — crm-filters 01: Модель: владелец-ключ и встроенные фильтры у сохранённых фильтров, фильтры задач, «Обране», закреплённые, срок неактивности этапа

Kind: pr · Epic: crm-filters · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

У сохранённого фильтра владелец мог быть только пользователем (`owner_id not null`), сущности — только сделки, контакты и организации. Для фильтров как в Pipedrive не хватало владельца-ключа API (тикет 04), встроенных фильтров, которые создаёт CRM (тикет 06), фильтров задач (тикет 17), id фильтра Pipedrive для повторного переноса (тикет 09), «Обране», закреплённых фильтров и срока неактивности этапа. Этот PR — только схема и типы: API и экраны делают следующие тикеты эпика.
- Требование: [Что сделать](../issues/01-saved-filter-model-favorites.md#что-сделать), [Модель данных](../spec.md#модель-данных-тикеты-01-23)

## 2. Владелец — ровно один, и у каждого вида свои границы видимости

Code: `packages/db/migrations/0039_saved_filter_model.ts:64-74` · key lines: 67, 69, 71
```ts
      add constraint saved_filter_builtin_key_values
        check (builtin_key in (${literals(BUILTIN_KEYS)})),
      add constraint saved_filter_one_owner
        check (num_nonnulls(owner_id, api_key_id, builtin_key) = 1),
      add constraint saved_filter_builtin_project
        check (builtin_key is null or visibility = 'project'),
      add constraint saved_filter_api_key_visibility
        check (api_key_id is null or visibility in ('personal', 'project')),
      add constraint saved_filter_pipedrive_id_positive check (source_pipedrive_id > 0),
      add constraint saved_filter_one_editor
        check (num_nonnulls(updated_by, updated_by_api_key_id) <= 1)
```
- Что делает: из `owner_id`, `api_key_id` и `builtin_key` задан ровно один. Встроенный фильтр — только с видимостью «проект». Фильтр ключа — «личный» или «проект», без команды. «Кто менял последним» — пользователь или ключ, не оба.
- Почему здесь: тикет требует «ровно один владелец» и правила видимости ограничением базы (пункт 1 «Что сделать»). Так API тикета 04 и перенос тикета 09 не могут записать фильтр без владельца или встроенный личный фильтр.
- Без него: строка без владельца не видна никому и не удаляется по правилам API. Личный встроенный фильтр или фильтр ключа с командой не подходят ни под одно правило видимости из спецификации.
- Требование: [Done when](../issues/01-saved-filter-model-favorites.md#done-when), пункт 3
- Риски и пробелы test-ов: каждое ограничение проверено отказом базы в `packages/db/src/saved-filters.test.ts`. Мутанты «`<= 1` вместо `= 1`», «встроенный без проверки видимости», «у ключа можно `team`» дают красные тесты. Список ключей встроенных повторён в тесте: `@alpi/db` не зависит от `@alpi/shared`.

## 3. Уникальность builtin_key и source_pipedrive_id — в пределах проекта и сущности

Code: `packages/db/migrations/0039_saved_filter_model.ts:76-84` · key lines: 77, 82
```ts
  await sql`
    create unique index saved_filter_builtin_once on saved_filter (project_id, entity, builtin_key)
      where builtin_key is not null
  `.execute(db)
  await sql`
    create unique index saved_filter_pipedrive_once
      on saved_filter (project_id, entity, source_pipedrive_id)
      where source_pipedrive_id is not null
  `.execute(db)
```
- Что делает: встроенный ключ и id фильтра Pipedrive не повторяются в одном проекте и одной сущности. В другом проекте и у другой сущности то же значение разрешено.
- Почему здесь: тикет просит уникальность `(project_id, entity, builtin_key)` и `(project_id, entity, source_pipedrive_id)` там, где значение задано. Повторный перенос не должен создавать дубль (spec, «Модель данных»). Общий фильтр Pipedrive без условия по воронке переносится в оба проекта (ответ владельца 9), поэтому `project_id` входит в ключ.
- Без него: повторный запуск переноса создал бы второй фильтр с тем же id Pipedrive. Без `project_id` в индексе перенос во второй проект получил бы отказ.
- Требование: [Модель данных](../spec.md#модель-данных-тикеты-01-23), [Done when](../issues/01-saved-filter-model-favorites.md#done-when), пункт 3
- Риски и пробелы test-ов: после ранней проверки тест вставляет то же значение во второй проект. Мутант «индекс без `project_id`» красный.

## 4. «Обране»: одна цель по виду, ссылки только на свой проект, каскад вместе с целью

Code: `packages/db/migrations/0039_saved_filter_model.ts:106-125` · key lines: 107, 116, 118, 120, 122, 124
```ts
      constraint filter_favorite_kind_values check (kind in (${literals(FAVORITE_KINDS)})),
      constraint filter_favorite_target check (
        (kind = 'filter' and saved_filter_id is not null
          and num_nonnulls(target_user_id, team_id) = 0)
        or (kind = 'user' and target_user_id is not null
          and num_nonnulls(saved_filter_id, team_id) = 0)
        or (kind = 'team' and team_id is not null
          and num_nonnulls(saved_filter_id, target_user_id) = 0)
      ),
      -- Пустые цели других видов равны друг другу: одна цель — одна строка у пользователя.
      constraint filter_favorite_target_once unique nulls not distinct
        (project_id, user_id, kind, saved_filter_id, target_user_id, team_id),
      constraint filter_favorite_user_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint filter_favorite_saved_filter_fkey foreign key (project_id, saved_filter_id)
        references saved_filter (project_id, id) on delete cascade,
      constraint filter_favorite_target_user_fkey foreign key (project_id, target_user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint filter_favorite_team_fkey foreign key (project_id, team_id)
        references team (project_id, id) on delete cascade
```
- Что делает: у строки ровно одна цель по `kind`. Каждая ссылка — составной ключ с `project_id`: фильтр, команда или пользователь другого проекта не подходят. Удаление цели уносит строку. `nulls not distinct` считает пустые столбцы равными, поэтому одна цель — одна строка у пользователя.
- Почему здесь: тикет перечисляет эти ключи и уникальность `(project_id, user_id, kind, цель)` (пункт 2 «Что сделать»). Для ссылки на фильтр у `saved_filter` добавлен `unique (project_id, id)` (строка 57).
- Без него: строка «Обране» проекта B могла бы указать на фильтр проекта A. Обычная уникальность пропустила бы повтор: в ней `NULL` не равен `NULL`.
- Требование: [Done when](../issues/01-saved-filter-model-favorites.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: отказ на чужой фильтр, команду и пользователя проверен под ролью приложения в `project-isolation.test.ts`. Мутанты «без `nulls not distinct`» и «без каскада от фильтра» красные. Удаление участника проекта каскадом не проверено: участников сейчас не удаляют, их отключают.

## 5. RLS и права роли приложения на новые таблицы

Code: `packages/db/migrations/0039_saved_filter_model.ts:158-166` · key lines: 159, 161, 165
```ts
  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
    await sql`grant select, insert, update, delete on ${sql.table(table)} to alpi_app`.execute(db)
  }
```
- Что делает: `filter_favorite` и `filter_pin` видны и пишутся только в контексте своего проекта. Роль приложения получает чтение, вставку, правку и удаление.
- Почему здесь: каждая таблица данных проекта — с RLS (ADR 0001, «Общие правила для всех тикетов» спецификации). Образец — `0014_saved_filters.ts:165-170`, его называет тикет.
- Без него: роль приложения видела бы строки «Обране» всех проектов.
- Требование: [Done when](../issues/01-saved-filter-model-favorites.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: мутант «у `filter_favorite` снята политика и RLS» дал 3 красных теста изоляции (записано в «Результат» тикета). На `saved_filter` и `stage` права выданы на всю таблицу раньше (0014, 0008). Тест проверяет `has_column_privilege` на новые столбцы.

## 6. Откат удаляет только то, что не вмещает схема 0014

Code: `packages/db/migrations/0039_saved_filter_model.ts:175-182` · key lines: 181
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table stage drop column rotting_days`.execute(db)
  for (const table of [...projectTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
  await sql`
    delete from saved_filter where owner_id is null or entity not in (${literals(ENTITIES_BEFORE)})
  `.execute(db)
```
- Что делает: перед возвратом `owner_id not null` и старого списка сущностей удаляет фильтры ключей, встроенные и фильтры задач. Фильтры пользователей по сделкам, контактам и организациям остаются.
- Почему здесь: тикет требует, чтобы миграция откатывалась. Без удаления `set not null` и новая проверка сущности упали бы на этих строках. Решение, что именно удалять, не записано в тикете; так же устроен откат `0023_note_api_key_author`.
- Без него: откат базы, где уже есть фильтр ключа или фильтр задач, падает.
- Требование: [Done when](../issues/01-saved-filter-model-favorites.md#done-when), пункт 1
- Риски и пробелы test-ов: тест отката в `saved-filters.test.ts` кладёт фильтры всех видов, откатывает до 0038 и проверяет: остался один фильтр пользователя, столбцы как в 0014, `owner_id` снова `NOT NULL`, `tasks` не принимается. Затем миграция применяется заново.

## 7. Что сознательно не меняли

- `apps/api/src/filters/saved.ts` не трогали: его нет в списке файлов тикета, маршрут заменяет тикет 04. Typecheck проходит. Пока фильтров ключей и встроенных нет, поведение старого маршрута не меняется.
- `packages/db/src/index.ts` не реэкспортирует новые типы таблиц (указание оркестратора).
- В тестах `apps/api` в списки миграций добавлена только строка `0039_saved_filter_model`, с разрешения оркестратора.

## 8. Как проверено

- `pnpm vitest run packages/db/src/saved-filters.test.ts packages/db/src/project-isolation.test.ts packages/shared/src/saved-filters/index.test.ts` — exit 0, 64 теста.
- `pnpm vitest run` на четырёх тестах миграций `apps/api` — exit 0, 14 тестов.
- Восемь мутантов миграции (один владелец, видимость встроенного и ключа, индексы без `project_id`, без `nulls not distinct`, без каскада, нижняя граница срока) — каждый даёт exit 1 в `saved-filters.test.ts`. Мутант RLS — exit 1 в тесте изоляции.
- `gate fast` — exit 0 (lint, typecheck).
- Полный `pnpm test` — 3 теста упали по тайм-ауту под нагрузкой (`seed.test.ts` «--reset…», два теста `apps/web`). По отдельности они проходят на этой ветке.

## Проверить себя

1. Почему `filter_favorite_target_once` объявлен с `nulls not distinct`?
   - Ответ: у каждой строки два из трёх столбцов цели пусты. В обычной уникальности `NULL` не равен `NULL`, и повтор той же цели прошёл бы. `nulls not distinct` считает пустые равными.
   - Строки: `packages/db/migrations/0039_saved_filter_model.ts:115-117`
2. Перенос кладёт один общий фильтр Pipedrive с тем же id в проекты ALPI и «Франч». Что этому даёт пройти, а повторному переносу в тот же проект — нет?
   - Ответ: `project_id` в уникальном индексе `saved_filter_pipedrive_once`: в разных проектах ключи разные, повтор в том же проекте и той же сущности получает отказ.
   - Строки: `packages/db/migrations/0039_saved_filter_model.ts:81-83`
3. Что происходит с фильтром ключа и фильтром задач при откате миграции и почему?
   - Ответ: они удаляются до возврата `owner_id not null` и старого списка сущностей: схема 0014 не вмещает фильтр без пользователя-владельца и сущность `tasks`.
   - Строки: `packages/db/migrations/0039_saved_filter_model.ts:180-182`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] .scratch/crm-filters/stories/01-saved-filter-model-favorites.md:3 — в заголовке Code story `PR: -` вместо #132; строки evidence ссылаются на b5f338c, после rebase патч совпадает с 2a95e7e (patch-id одинаковый).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 78479
>
> Не проверено: полный `pnpm test` локально я не запускал. Поэтому слова про 3 тайм-аута под нагрузкой (утверждение 8) не проверены. Полный прогон покрывает CI, задание `verify и build` — pass.

Code: `.scratch/crm-filters/stories/01-saved-filter-model-favorites.md:3-3` · key lines: 3

```md
Kind: pr · Epic: crm-filters · Ticket: 01 · PR: - · Language: ru
```
