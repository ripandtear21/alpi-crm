# Code story — crm-tasks 01: Таблицы задач и типов задач с изоляцией проектов

Kind: pr · Epic: crm-tasks · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

Задач в базе не было: ни типов задач, ни самих задач, ни связи задачи с людьми. Эпик задач (API, экраны, календарь, напоминания) строится на этих таблицах. Тикет заводит три таблицы под RLS, проверки данных в самой базе и общие константы в `@alpi/shared` — без API и экранов.
- Требование: [Что сделать](../issues/01-task-model-rls.md#что-сделать), [Модель данных (тикет 01)](../spec.md#модель-данных-тикет-01)

## 2. Изоляция проектов: RLS на трёх таблицах и права по спискам столбцов

Code: `packages/db/migrations/0036_tasks.ts:227-241` · key lines: 228, 230, 238, 239, 240, 241
```ts
  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  await sql`grant select on task_type to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TYPE_INSERTABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql.raw(`grant update (${TYPE_UPDATABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql`grant select, delete on task to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TASK_INSERTABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql.raw(`grant update (${TASK_UPDATABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql`grant select, insert, delete on task_contact to alpi_app`.execute(db)
```
- Что делает: на `task_type`, `task` и `task_contact` включает RLS с той же политикой `project_isolation`, что у сделки. Роль приложения `alpi_app` вставляет и правит задачу только по спискам столбцов: id, проект, автора и время создания она не задаёт и не меняет. Тип задачи она не удаляет, задачу удаляет (корзина, шаг 6), людей задачи заменяет удалением и вставкой.
- Почему здесь: тикет называет образец — `0010_deals.ts` (RLS, `DEAL_INSERTABLE`, `DEAL_UPDATABLE`, grant); ADR 0001 держит изоляцию проектов на RLS.
- Без него: задачи одного проекта были бы видны в другом, а API мог бы перенести задачу в чужой проект правкой `project_id`.
- Требование: [Done when](../issues/01-task-model-rls.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: тест сверяет точные списки прав на таблицы и столбцы через `aclexplode`. Два мутанта (без RLS у `task`; RLS без политики) красят тест изоляции — записано в «Результат» тикета.

## 3. Ссылки только внутри проекта: составные внешние ключи

Code: `packages/db/migrations/0036_tasks.ts:158-169` · key lines: 158, 160, 162, 164, 166, 168
```ts
      constraint task_type_fkey foreign key (project_id, type_id)
        references task_type (project_id, id),
      constraint task_owner_fkey foreign key (project_id, owner_id)
        references project_member (project_id, user_id),
      constraint task_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint task_organization_fkey foreign key (project_id, organization_id)
        references organization (project_id, id) on delete set null (organization_id),
      constraint task_api_key_fkey foreign key (project_id, api_key_id)
        references api_key (project_id, id),
      constraint task_deleted_by_api_key_fkey foreign key (project_id, deleted_by_api_key_id)
        references api_key (project_id, id)
```
- Что делает: тип, ответственный, сделка, организация, ключ API автора и ключ API, положивший задачу в корзину, ищутся по паре `(project_id, id)`. Задача проекта B со ссылкой на запись проекта A не найдёт пары и будет отклонена базой — даже если API забудет фильтр. Сделка удаляется окончательно — её задачи уходят каскадом; организация — у задачи обнуляется только `organization_id`.
- Почему здесь: тикет требует составные ключи «как у сделки в 0010_deals.ts»; ключ корзины `task_deleted_by_api_key_fkey` добавлен по ранней проверке, как `note_deleted_by_api_key_fkey` в 0034. Поведение при удалении сделки и организации — решение исполнителя, принятое ранней проверкой («Результат» тикета, «решено без владельца — подтвердить»).
- Без него: RLS прячет чужие строки при чтении, но проверка внешнего ключа идёт мимо RLS: обычный ключ `deal_id → deal(id)` пустил бы сделку проекта A в задачу проекта B.
- Требование: [Done when](../issues/01-task-model-rls.md#done-when), пункт 2
- Риски и пробелы test-ов: каждый ключ проверен вставкой или правкой из контекста B со ссылкой на A; мутанты «простой ключ вместо составного» у сделки, контакта и ключа корзины красят тест. Каскад при удалении сделки и обнуление организации проверены удалением служебной ролью, не через `purge_from_trash`.

## 4. Проверки задачи в базе

Code: `packages/db/migrations/0036_tasks.ts:145-157` · key lines: 146, 147, 148, 149, 151, 153, 155
```ts
      constraint task_result_values check (result in (${literals(RESULTS)})),
      constraint task_end_time_needs_start_time check (end_time is null or start_time is not null),
      constraint task_end_after_start check (
        end_date > start_date
        or (end_date = start_date and (end_time is null or end_time >= start_time))
      ),
      constraint task_result_only_done check (result is null or done_at is not null),
      constraint task_done_by_only_done check (done_by is null or done_at is not null),
      constraint task_one_creator check (num_nonnulls(created_by, api_key_id) = 1),
      constraint task_deleted_by_in_trash check (deleted_by is null or deleted_at is not null),
      constraint task_deleted_by_api_key_in_trash check (
        deleted_by_api_key_id is null or (deleted_at is not null and deleted_by is null)
      ),
```
- Что делает: конец не раньше начала (в один день — по времени, нулевая длительность допустима, на несколько дней время конца может быть раньше времени начала); `end_time` только со `start_time`; `result` и `done_by` только у выполненной; автор — ровно один из пользователя и ключа API; «кто удалил» — только у задачи в корзине и не вместе.
- Почему здесь: тикет перечисляет проверки в «Что сделать», пункт 2; «ровно один автор» и проверки корзины — решения сверх spec, записанные в «Результат».
- Без него: API любого будущего тикета (04, 05, 10) мог бы сохранить задачу, которая кончается раньше начала, или результат у невыполненной.
- Требование: [Done when](../issues/01-task-model-rls.md#done-when), пункт 3
- Риски и пробелы test-ов: каждая проверка — отказ по имени ограничения; рядом граничные случаи, которые база принимает. Проверки корзины тестируются правкой: вставить эти столбцы роль приложения не может. Списки `priority`, `busy`, `result` сверены с определением ограничения в базе, но не с константами `@alpi/shared` (пакет `@alpi/db` от него не зависит).

## 5. Тип задачи: название, значок, уникальность среди неархивных

Code: `packages/db/migrations/0036_tasks.ts:102-110` · key lines: 102, 103, 104, 108, 109
```ts
      unique (project_id, id),
      constraint task_type_name_valid check (btrim(name) <> '' and char_length(name) <= 80),
      constraint task_type_icon_values check (icon in (${literals(TYPE_ICONS)}))
    )
  `.execute(db)
  await sql`
    create unique index task_type_name_active on task_type (project_id, lower(name))
      where archived_at is null
  `.execute(db)
```
- Что делает: название от 1 до 80 символов, значок — один из 12 ключей `icon_key` Pipedrive. Действующее название уникально в проекте без учёта регистра; после архива оно освобождается. `unique (project_id, id)` — цель составного ключа задачи.
- Почему здесь: тикет, пункт 1: «уникальность названия среди неархивных в проекте», `check` значка по списку. Без учёта регистра — решение исполнителя, принятое ранней проверкой.
- Без него: два «Звонок 📞» в одном списке типов; значок, которого нет у клиента.
- Требование: [Что сделать](../issues/01-task-model-rls.md#что-сделать), пункт 1; [Стартовые типы задач](../spec.md#стартовые-типы-задач)
- Риски и пробелы test-ов: тест сверяет набор ключей в проверке с копией списка в тесте; `TASK_TYPE_ICONS` в `@alpi/shared` с ним автоматически не сверяется.

## 6. Корзина: история задачи уходит вслед за строкой

Code: `packages/db/migrations/0036_tasks.ts:204-225` · key lines: 209, 213, 215, 216, 223
```ts
  // История задачи уходит вслед за строкой: окончательное удаление из корзины, каскад при
  // окончательном удалении сделки и проекта. У роли приложения нет DELETE на change_log.
  await sql`
    create function task_history_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.change_log l
        where l.project_id = old.project_id
          and l.entity_type = 'task'
          and l.entity_id = old.id;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function task_history_purge() from public`.execute(db)
  await sql`
    create trigger task_history_purge after delete on task
      for each row execute function task_history_purge()
  `.execute(db)
```
- Что делает: после удаления строки `task` стирает её строки `change_log` с видом `task`. Функция — `security definer`: у роли приложения нет `DELETE` на `change_log`.
- Почему здесь: образец — `note_history_purge` (0034). Тикет 04 даёт окончательное удаление задачи из «Кошика», но миграций в его файлах нет — решение сверх spec, записано в «Результат».
- Без него: окончательно удалённая задача оставила бы историю без записи, и стереть её роль приложения не смогла бы.
- Требование: [Что сделать](../issues/01-task-model-rls.md#что-сделать), пункт 6
- Риски и пробелы test-ов: тест удаляет одну задачу и проверяет, что история соседней задачи на месте; мутант «чужой вид в условии» красит тест. `history_operation_record` триггер не трогает, как и у заметок.

## 7. Что сознательно не меняли

API, экраны и стартовый набор типов — тикеты 02, 04, 05 и 12. Ветку задач в `purge_from_trash` не добавляли: задача удаляется обычным `DELETE`, как заметка. Перенос задач при слиянии контактов и сделок (0026, 0027) и `CREATED_KINDS` отката (0031) не трогали. Вне исходной трассы: `0036_tasks` добавлена в жёсткие списки миграций в `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts` (разрешение оркестратора), а также в `apps/api/src/deals/deals.test.ts` (откат 0010 сначала откатывает 0036) и `apps/api/src/contacts/contacts.test.ts` (столбец `organization_id` теперь есть и у `task`) — эти два файла добавил исполнитель после красного `pnpm verify`.

## 8. Как проверено

`pnpm vitest run packages/db/src/project-isolation.test.ts` — exit 0, 40 тестов. `pnpm vitest run apps/api/src/deals/deals.test.ts apps/api/src/contacts/contacts.test.ts` — exit 0. Мутанты RLS у `task` — exit 1 (3 и 7 красных тестов). Восемь мутантов самопроверки (простой ключ у сделки, контакта и ключа корзины; без проверок конца, `end_time`, `result`, `priority`; триггер истории вхолостую) — каждый красит хотя бы один тест. `gate fast` — exit 0. `pnpm verify` — exit 0, 1644 теста.

## Проверить себя

1. Почему тест «задача B со сделкой проекта A» падает с ошибкой внешнего ключа, а не RLS?
   - Ответ: проверка внешнего ключа в PostgreSQL идёт мимо RLS. Вставку отклоняет составной ключ: пары (проект B, сделка A) в `deal` нет.
   - Строки: `packages/db/migrations/0036_tasks.ts:162-163`
2. Почему проверки `deleted_by` и `deleted_by_api_key_id` в тесте проверяются правкой, а не вставкой?
   - Ответ: этих столбцов нет в списке вставки роли приложения; вставка с ними отказала бы по правам раньше проверки.
   - Строки: `packages/db/migrations/0036_tasks.ts:238-240`
3. Что станет с историей задачи, если окончательно удалить сделку, к которой она привязана?
   - Ответ: задача уйдёт каскадом по `task_deal_fkey`, а триггер `task_history_purge` после удаления строки сотрёт её строки `change_log`.
   - Строки: `packages/db/migrations/0036_tasks.ts:162-163`, `packages/db/migrations/0036_tasks.ts:222-225`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 86243
> could not verify: мутанты самопроверки «чужой вид в условии триггера» и «простой ключ у сделки и контакта» не повторялись; счёт «7 красных» для мутанта «RLS без политики» не перепроверен.
