# Code story — crm-pipedrive-sync 02: Модель синхронизации: флаг зеркала, маршрут воронок, курсоры, вебхуки, проблемы, несопоставленные значения, время из Pipedrive

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

В базе не было места для синхронизации с Pipedrive. Не было флага «проект в зеркале», маршрута воронки Pipedrive в проект, курсоров, входящих событий вебхука, проблем синхронизации и значений без пары в CRM. Тикетам записи (06–14) нужна единая точка для ссылок `external_link` и для проблем. Ещё два препятствия. Роль приложения не может вставить время записи из Pipedrive (`created_at`, `updated_at`, `stage_changed_at`). Триггер `deal_touch` (0040) сдвигал «Час оновлення» сделки при каждой заметке, в том числе перенесённой.
- Требование: [Что сделать](../issues/02-sync-model.md#что-сделать)
- Дополнение по решению оркестратора: миграция добавляет индекс `external_link_entity_idx` `(project_id, entity_type, source, entity_id)` — тикет 03 этой волны ищет номер Pipedrive по записи CRM на каждом ответе и странице списка (`pipedriveIds` в `apps/api/src/contacts/contacts.ts`), а уникальный ключ `external_link` начинается с `external_id` и такому поиску не помогает.

## 2. Проблемы синхронизации: только id и код, одна открытая на ключ

Code: `packages/db/migrations/0059_pipedrive_sync_model.ts:105-121` · key lines: 107, 109, 110, 119, 120
```ts
    create table pipedrive_issue (
      id uuid primary key default gen_random_uuid(),
      project_id uuid references project (id) on delete cascade,
      entity text not null check (entity ~ '^[a-z_]{1,50}$'),
      pipedrive_id text not null check (pipedrive_id ~ '^[0-9A-Za-z_:.-]{1,200}$'),
      code text not null check (code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
      blocking boolean not null default false,
      first_seen_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      resolved_at timestamptz
    )
  `.execute(db)
  await sql`
    create unique index pipedrive_issue_open_idx
      on pipedrive_issue (entity, pipedrive_id, code, project_id) nulls not distinct
      where resolved_at is null
  `.execute(db)
```
- Что делает: `project_id` может быть пустым — это проблема аккаунта (`NO_ROUTE`, `UNKNOWN_USER` до выбора проекта). Проверки строк пускают в `pipedrive_id` и `code` только латиницу, цифры и `_:.-`: имя или телефон туда не записать. Частичный уникальный индекс с `nulls not distinct` держит одну открытую проблему на `(entity, pipedrive_id, code, project_id)`, в том числе без проекта. Закрытые проблемы (`resolved_at`) остаются строками истории.
- Почему здесь: состав столбцов и уникальность названы в тикете, п. 1. Спецификация требует проблем «без названий, имён, телефонов — только id и код»; проверки строк — защита этого правила в базе, в тикете их нет.
- Без него: без `nulls not distinct` две открытые проблемы без проекта с одним ключом считались бы разными, и повторный `raiseIssue` плодил бы строки.
- Требование: [Что сделать, п. 1](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: формат `pipedrive_id` (`^[0-9A-Za-z_:.-]{1,200}$`) рассчитан на числа, хэш-ключи полей и `<ключ>:<id>`. Если у Pipedrive встретится id с другими символами, вставка проблемы упадёт на проверке.

## 3. RLS у проблем и несопоставленных значений; строки без проекта — только функциями аккаунта

Code: `packages/db/migrations/0059_pipedrive_sync_model.ts:193-210` · key lines: 197, 199, 203, 204
```ts
    create function public.pipedrive_account_issue_resolve(
      p_entity text, p_pipedrive_id text, p_code text
    ) returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_count integer;
    begin
      update public.pipedrive_issue i set resolved_at = now()
        where i.project_id is null and i.entity = p_entity and i.pipedrive_id = p_pipedrive_id
          and i.code = p_code and i.resolved_at is null;
      get diagnostics v_count = row_count;
      return v_count;
    end
    $$
  `.execute(db)
```
- Что делает: `pipedrive_issue` и `pipedrive_unmapped` под политикой `project_isolation`, как в 0001. Строку с `project_id is null` политика не показывает роли приложения и не даёт вставить. Такие строки пишут и читают три функции `security definer`: `pipedrive_account_issue_raise`, `pipedrive_account_issue_resolve` и `pipedrive_account_issues()`. Функции обходят RLS (владелец таблиц), поэтому в каждом запросе стоит `project_id is null`. `app.project_id` транзакции они не читают: внутри `withProject(A)` проблема аккаунта всё равно пишется без проекта.
- Почему здесь: тикет, п. 1 и 8. Правила функций — `search_path = pg_catalog, pg_temp`, таблицы со схемой, `EXECUTE` только у `alpi_app` — как в 0003_projects.
- Без него: без `i.project_id is null` закрытие проблемы аккаунта закрыло бы проблему с тем же ключом во всех проектах. Это первое замечание раннего ревью; тест «функции аккаунта трогают только строки без проекта» ловит такой мутант.
- Требование: [Что сделать, п. 1 и 8](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: таблицы аккаунта (`pipedrive_route`, `pipedrive_cursor`, `pipedrive_inbox`) без RLS, и роль приложения пишет их из любого проекта. У `pipedrive_route` есть `project_id`, поэтому тест «каждая таблица с project_id под RLS» теперь перечисляет её с `rls: false`. Ранняя проверка приняла это решение.

## 4. Время из Pipedrive: проверки до записи

Code: `packages/db/migrations/0059_pipedrive_sync_model.ts:267-314` · key lines: 267, 272, 276, 286, 296, 308
```ts
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'время Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      v_allowed := case p_entity ${allowed} else null end;
      if v_allowed is null then
        raise exception 'сущность % не принимает время Pipedrive', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      if p_times is null or jsonb_typeof(p_times) <> 'object' or p_times = '{}'::jsonb then
        raise exception 'пустой набор: % не принимает время Pipedrive без столбцов', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      for v_key in select k from jsonb_object_keys(p_times) as k loop
        if not (v_key = any (v_allowed)) then
          raise exception 'столбец %.% не принимает время Pipedrive', p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
        if jsonb_typeof(p_times -> v_key) <> 'string' then
          raise exception 'столбец %.% не принимает время Pipedrive: нужна строка времени',
            p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
      end loop;
      if not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = p_entity and l.source = 'pipedrive'
          and l.entity_id = p_id::text
      ) then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
      -- Имена столбцов — из белого списка (проверены выше) и всё равно через %I.
      select string_agg(format('%I = ($1 ->> %L)::timestamptz', k, k), ', ')
        into v_set
        from jsonb_object_keys(p_times) as k;
      execute format('update public.%I set %s where id = $2 and project_id = $3', p_entity, v_set)
        using p_times, p_id, v_project;
      get diagnostics v_count = row_count;
      if v_count = 0 then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
```
- Что делает: `pipedrive_apply_source_times(p_entity, p_id, p_times)` пишет время записи из Pipedrive. Перед записью идут проверки по порядку: флаг синхронизации, проект транзакции, сущность и столбцы из белого списка `SOURCE_TIMES`, ссылка `external_link` с `source = 'pipedrive'` в этом проекте, сама запись в этом проекте. Любая неудача — исключение, ничего не изменено. После `stage_changed_at` сделки функция ставит то же время последнему входу в текущий этап (`deal_stage_entry`). Триггер 0043 при вставке записал этот вход «сейчас».
- Почему здесь: тикет, п. 6. Белый список — столбцы `created_at`/`updated_at`/`stage_changed_at`, на которые у роли приложения нет права `INSERT`. Это сверено тестом с правами базы. `deal_product.created_at` роль вставляет сама, его в списке нет.
- Без него: без условия `project_id = $3` подложная ссылка в проекте A на сделку проекта B меняла бы время сделки B (тест «сделка другого проекта» ловит такой мутант).
- Требование: [Что сделать, п. 6](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: флаг `app.sync_source` защитой не является — его выставляет любая роль. Защита — проверка проекта и ссылки; это записано в комментарии миграции. Время контакта, организации, файла и задачи проверено только белым списком, без отдельного теста записи.

## 5. deal_touch пропускает транзакцию синхронизации

Code: `packages/db/migrations/0059_pipedrive_sync_model.ts:349-362` · key lines: 352, 353, 362
```ts
function dealTouch(skipSync: boolean) {
  const skip = skipSync
    ? sql`
      if current_setting('app.sync_source', true) = 'pipedrive' then
        return null;
      end if;`
    : sql``
  return sql`
    create or replace function public.deal_touch() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      deal_ids uuid[];
```
- Что делает: миграция пересоздаёт `deal_touch` тем же телом, что в 0040, но с проверкой в начале: при `app.sync_source = 'pipedrive'` триггер ничего не делает. Откат 0059 возвращает прежнее тело (`dealTouch(false)`).
- Почему здесь: тикет, п. 1. Спецификация: «`updated_at` сделки синхронизация пишет из Pipedrive».
- Без него: каждая перенесённая заметка ставила бы сделке «Час оновлення» = момент загрузки.
- Требование: [Что сделать, п. 1](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: тело 0040 скопировано в миграцию дважды (с проверкой и для отката). Правка `deal_touch` в будущей миграции должна учесть проверку флага.

## 6. Контекст записи синхронизации

Code: `apps/api/src/pipedrive-sync/context.ts:19-28` · key lines: 24, 25
```ts
export async function withSyncProject<T>(
  db: Kysely<Database>,
  projectId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  return withProject(db, projectId, async (trx) => {
    await sql`select set_config('app.sync_source', ${SYNC_SOURCE}, true)`.execute(trx)
    return fn(trx)
  })
}
```
- Что делает: `withSyncProject` — это `withProject` (RLS проекта) плюс `set_config('app.sync_source', 'pipedrive', true)` в той же транзакции. Настройка локальна: после транзакции соединение возвращается в пул без флага. Рядом лежит `applySourceTimes` — обёртка функции базы из шага 4. Его список столбцов `SOURCE_TIME_COLUMNS` тест сверяет с правами базы.
- Почему здесь: тикет, п. 3, называет файл и сигнатуру.
- Без него: тикетам записи пришлось бы самим ставить флаг, и легко забыть.
- Требование: [Что сделать, п. 3](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: not recorded.

## 7. Ссылки: link не перезаписывает, relink переводит

Code: `apps/api/src/pipedrive-sync/links.ts:75-143` · key lines: 91, 96, 131, 136
```ts
export async function link(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  entityId: string,
  pipedriveId: PipedriveId,
): Promise<void> {
  const externalId = String(pipedriveId)
  await trx
    .insertInto('external_link')
    .values({
      project_id: currentProject,
      entity_type: entityType,
      entity_id: entityId,
      source: PIPEDRIVE_SOURCE,
      external_id: externalId,
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'entity_type', 'source', 'external_id']).doNothing(),
    )
    .execute()
  const linked = await findLinked(trx, entityType, externalId)
  if (linked !== entityId) {
    throw new Error(
      `id Pipedrive ${entityType} ${externalId} уже связан с записью ${linked}; перевод ссылки — relink`,
    )
  }
}

/**
 * Переводит ссылку `pipedriveId` на запись `entityId` (объединение записей): строка ссылки
 * остаётся одна, меняется её запись. Ссылки не было — создаёт. Возвращает прежнюю запись
 * ссылки или `null`. Другие ссылки записи `entityId` не трогает: после перевода у неё может
 * быть несколько id Pipedrive.
 *
 * Перенесённая ссылка получает `created_at` = момент перевода. Номер Pipedrive у записи
 * показывается по самой ранней ссылке (`created_at`, затем меньший номер; тикет
 * crm-pipedrive-sync/03), и собственная ссылка записи должна остаться первой, а не ссылка
 * записи, которую Pipedrive удалил при объединении. `clock_timestamp()`, а не `now()`: и
 * собственная ссылка, созданная в той же транзакции (`now()` — её начало), остаётся раньше.
 */
export async function relink(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  entityId: string,
  pipedriveId: PipedriveId,
): Promise<string | null> {
  const externalId = String(pipedriveId)
  const previous = await pipedriveLinks(trx, entityType)
    .select(['id', 'entity_id'])
    .where('external_id', '=', externalId)
    .forUpdate()
    .executeTakeFirst()
  if (!previous) {
    await link(trx, entityType, entityId, externalId)
    return null
  }
  if (previous.entity_id !== entityId) {
    await trx
      .updateTable('external_link')
      .set({
        entity_id: entityId,
        created_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where('id', '=', previous.id)
      .execute()
  }
  return previous.entity_id
}
```
- Что делает: `link` вставляет ссылку в текущий проект (`app.project_id`) и при повторе новой строки не создаёт. Если id Pipedrive уже связан с другой записью — ошибка. `relink` переводит существующую строку ссылки на другую запись (или создаёт её) и возвращает прежнюю запись. Перенесённой ссылке `relink` ставит `created_at = clock_timestamp()`, и она идёт после собственной ссылки записи. Порядок аргументов у обеих функций одинаковый: `(trx, type, entityId, pipedriveId)`.
- Почему здесь: тикет, п. 4. Порядок аргументов `relink` выровнен с `link` по замечанию раннего ревью. Новое `created_at` — решение оркестратора после ревью PR #317. Тикет 03 показывает номер Pipedrive по самой ранней ссылке записи (`created_at`, затем меньший номер), и показан должен быть номер самой записи, а не номер записи, удалённой в Pipedrive при объединении. `clock_timestamp()`, а не `now()`: собственная ссылка, созданная в той же транзакции, получает `now()` — время начала транзакции — и остаётся раньше.
- Без него: `link` молча перезаписывал бы связь при ошибке сопоставления.
- Требование: [Что сделать, п. 4](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: `relink` не удаляет ссылок основной записи. После объединения у неё может быть несколько id Pipedrive: тест это показывает, у записи остаются 103 и 104. Тест «перенесённая relink ссылка идёт после собственной» проверяет порядок запросом по `created_at` и номеру: ссылка №200 записи идёт раньше перенесённой №100, хотя №100 связана раньше. Через `pipedriveIds` тикета 03 порядок не проверен: тикета 03 ещё нет в main.

## 8. Флаг зеркала ставит служебная роль

Code: `packages/db/src/project.ts:22-39` · key lines: 30, 31, 37
```ts
export async function setPipedriveMirror(
  serviceDb: Kysely<Database>,
  projectId: string,
  on: boolean,
): Promise<Selectable<ProjectTable>> {
  const row = await serviceDb
    .updateTable('project')
    .set({
      pipedrive_mirror: on,
      pipedrive_switched_at: on ? null : sql`now()`,
      updated_at: sql`now()`,
    })
    .where('id', '=', projectId)
    .returningAll()
    .executeTakeFirst()
  if (!row) throw new Error(`проекта ${projectId} нет`)
  return row
}
```
- Что делает: `setPipedriveMirror` ставит или снимает `pipedrive_mirror`. При снятии пишет `pipedrive_switched_at = now()`, при постановке очищает его. Нет проекта — ошибка. Роль приложения получает `permission denied for table project`: на `project` у неё только `select`.
- Почему здесь: тикет, п. 7, называет файл и роль. Очистка времени при постановке — решение исполнителя: «время выхода из зеркала» у проекта в зеркале не имеет смысла.
- Без него: флаг пришлось бы ставить SQL-ом руками в команде `load` и в день перехода.
- Требование: [Что сделать, п. 7](../issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: not recorded.

## 9. Что сознательно не меняли

- Права роли приложения на `project`, `deal`, `note` и другие таблицы не расширены: время пишет только функция из шага 4.
- Тело событий вебхука в `pipedrive_inbox` не хранится, только что перечитать (спецификация).
- Записи `emitEvent` и журнала изменений в этом тикете нет: их нет в объёме тикета.

## 10. Как проверено

- `pnpm vitest run packages/db/src/project-isolation.test.ts apps/api/src/pipedrive-sync/context.test.ts apps/api/src/pipedrive-sync/links.test.ts` — exit 0 (97 тестов).
- `pnpm vitest run packages/db/src apps/api/src/deals/updated-at-touch.test.ts` — exit 0 (13 файлов): откаты миграций и «Час оновлення» без флага.
- `gate fast` (lint, typecheck) — exit 0.
- 8 мутантов (флаг, ссылка, проект в update, белый список, `project_id is null` у функций аккаунта, `pipedrive_switched_at`, ошибка `link`, пропуск `deal_touch`) — каждый красный.

## Проверить себя

1. Почему функция `pipedrive_account_issue_resolve` проверяет `project_id is null`, хотя таблица под RLS?
   - Ответ: функция `security definer` выполняется владельцем таблиц, на него политика не действует. Без условия она закрыла бы проблемы с тем же ключом во всех проектах.
   - Строки: `packages/db/migrations/0059_pipedrive_sync_model.ts:203-205`
2. Что не даёт синхронизации проекта A поменять время сделки проекта B через подложную ссылку в A?
   - Ответ: `update` в функции идёт с условием `project_id = $3`, где `$3` — проект транзакции. Сделка B под это условие не подходит, ноль строк — исключение.
   - Строки: `packages/db/migrations/0059_pipedrive_sync_model.ts:308-314`
3. Почему флаг `app.sync_source` не защищает `pipedrive_apply_source_times`?
   - Ответ: настройку транзакции выставляет любая роль, в том числе роль приложения из любого кода. Защита — проверки проекта и ссылки pipedrive перед записью.
   - Строки: `packages/db/migrations/0059_pipedrive_sync_model.ts:296-303`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Оба пункта Act on прошлого вердикта (комментарий 7662042901) исправлены.
>
> Act on: ничего.
>
> Consider: ничего.
>
> Noted:
> - `.scratch/crm-pipedrive-sync/issues/02-sync-model.md:42-54` — evidence пунктов 1–7 указывают на 417b72d5, предка head; код после него не менялся (`git diff 417b72d5 HEAD -- apps packages` пуст). Пункт 8 подтвердит ci-check при слиянии.
> - `apps/api/src/pipedrive-sync/links.ts:136` — `relink` ставит перенесённой ссылке `created_at = clock_timestamp()`, поэтому собственная ссылка записи (default `now()`, `packages/db/migrations/0001_project_isolation.ts:71`) идёт первой даже в одной транзакции. Тикет 03 покажет номер оставшейся записи.
> - `apps/api/src/pipedrive-sync/links.test.ts:110-143` — тест на оба случая (разные транзакции и одна).
> - Цена: время первой привязки номера Pipedrive при переносе теряется.
>
> Проверено: vitest по 3 файлам (97 тестов) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0.
> Не удалось проверить: мутанты проверяющий не запускал (исполнитель запускал: оба красные); порядок через `pipedriveIds` тикета 03 — тикета 03 ещё нет в main.
>
> Review depth: low
> Review tokens: 41753
>
> Could not verify: мутанты проверяющий не запускал (исполнитель: оба красные); порядок через pipedriveIds тикета 03 проверен только чтением кода

Code: `.scratch/crm-pipedrive-sync/issues/02-sync-model.md:42-54` · key lines: 42

```md
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `withSyncProject` — новая заметка к сделке не меняет `deal.updated_at`; та же вставка через `withProject` без флага — меняет (триггер 0040 работает как раньше).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/context.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `link` дважды с тем же id Pipedrive — одна строка; `findLinked` в другом проекте — `null`; `relink` переводит ссылку на другую запись.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/links.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `raiseIssue` дважды — одна открытая проблема с обновлённым `last_seen_at`; `resolveIssue` закрывает её; то же для проблемы без проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/links.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест `pipedrive_apply_source_times`: у перенесённой сделки после вставки `created_at`, `updated_at`, `stage_changed_at` — из Pipedrive, строка `deal_stage_entry` текущего этапа — со временем из Pipedrive; у заметки — `created_at` из Pipedrive. Ошибка без изменений: без флага `app.sync_source`; сделка без ссылки `pipedrive`; сделка другого проекта; столбец вне белого списка.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/context.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: роль приложения не может напрямую вставить `deal.created_at` и изменить `project.pipedrive_mirror` (ошибка прав); `setPipedriveMirror` служебной ролью ставит и снимает флаг, снятие пишет `pipedrive_switched_at`.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
- [ ] Тест: `pipedrive_mirror` по умолчанию `false` у новых и существующих проектов.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 · mac - · 417b72d5f430aca6d8643dc3fee9a2d9571db226
```

Code: `apps/api/src/pipedrive-sync/links.ts:136-136` · key lines: 136

```ts
        created_at: sql`clock_timestamp()`,
```

Code: `packages/db/migrations/0001_project_isolation.ts:71-71` · key lines: 71

```ts
      created_at timestamptz not null default now(),
```

Code: `apps/api/src/pipedrive-sync/links.test.ts:110-143` · key lines: 110

```ts
  it('перенесённая relink ссылка идёт после собственной: самая ранняя ссылка записи — её номер', async () => {
    const { a } = sync.projects
    // Порядок показа номера в тикете 03: самая ранняя ссылка по created_at, затем меньший номер.
    const firstLinkOf = async (entityId: string) => {
      const rows = await sync.owner
        .selectFrom('external_link')
        .select('external_id')
        .where('entity_type', '=', 'deal')
        .where('source', '=', 'pipedrive')
        .where('entity_id', '=', entityId)
        .orderBy('created_at')
        .orderBy(sql`external_id::bigint`)
        .execute()
      return rows.map((r) => r.external_id)
    }

    // №100 связан раньше №200, но с записью, которую Pipedrive удалит при объединении.
    const merged = await sync.createDeal(a, 'Видалена в Pipedrive')
    const survivor = await sync.createDeal(a, 'Залишилась')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', merged, 100))
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', survivor, 200))
    await withSyncProject(sync.appDb, a.id, (trx) => relink(trx, 'deal', survivor, 100))
    expect(await firstLinkOf(survivor)).toEqual(['200', '100'])

    // Собственная ссылка, созданная в той же транзакции, что и перевод, — тоже первая.
    const merged2 = await sync.createDeal(a, 'Видалена 2')
    const survivor2 = await sync.createDeal(a, 'Залишилась 2')
    await withSyncProject(sync.appDb, a.id, (trx) => link(trx, 'deal', merged2, 110))
    await withSyncProject(sync.appDb, a.id, async (trx) => {
      await link(trx, 'deal', survivor2, 210)
      await relink(trx, 'deal', survivor2, 110)
    })
    expect(await firstLinkOf(survivor2)).toEqual(['210', '110'])
  })
```
