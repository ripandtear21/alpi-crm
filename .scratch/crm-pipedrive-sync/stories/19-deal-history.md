# Code story — crm-pipedrive-sync 19: История сделок из changelog Pipedrive: изменения полей и этапы с исходным временем и автором

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Зеркало Pipedrive переносило сделки только в их текущем виде: прошлое сделки (кто и когда менял сумму, этап, поля) оставалось в Pipedrive. Лента карточки была пустой до перехода, а фильтры «Етап — був» и «увійшов на етап» (`crm-filters/15`) не находили старые сделки. Решение владельца 2026-12-04 (ADR 0008): история изменений сделок переносится с исходным временем и автором. Роль приложения не может удалять строки `change_log` и писать в `deal_stage_entry` — замену делают функции базы.
- Требование: [Что сделать](../issues/19-deal-history.md#что-сделать)

## 2. Функции истории пишут только в своём проекте и только из синхронизации

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:44-75` · key lines: 45, 50, 57, 65, 69
```ts
const GUARDS = sql.raw(`
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'история Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      if p_items is null or jsonb_typeof(p_items) <> 'array' then
        raise exception 'ожидается массив строк' using errcode = 'invalid_parameter_value';
      end if;
      if jsonb_array_length(p_items) > ${MAX_ROWS} then
        raise exception 'больше ${MAX_ROWS} строк за вызов: %', jsonb_array_length(p_items)
          using errcode = 'program_limit_exceeded';
      end if;
      if exists (select from jsonb_array_elements(p_items) r where jsonb_typeof(r) <> 'object') then
        raise exception 'строка — не объект' using errcode = 'invalid_parameter_value';
      end if;
      perform 1 from public.deal d
        where d.id = p_deal_id and d.project_id = v_project
        for no key update;
      if not found or not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = 'deal' and l.source = 'pipedrive'
          and l.entity_id = p_deal_id::text
      ) then
        raise exception 'сделка % не связана с Pipedrive в текущем проекте', p_deal_id
          using errcode = 'insufficient_privilege';
      end if;
`)
```

- Что делает: общие проверки обеих функций `security definer`. Вызов только в транзакции `withSyncProject` (флаг `app.sync_source`); проект — только из `app.project_id`; не больше 10 000 строк; сделка должна быть сделкой текущего проекта со ссылкой Pipedrive, её строка блокируется до конца транзакции.
- Почему здесь: функции работают с правами владельца и обходят RLS — изоляцию проектов держат только эти проверки. Требования перечислены в тикете (п. 2).
- Без него: вызов из любого кода приложения или с id сделки чужого проекта переписал бы чужую историю. Мутанты «без флага» и «без проверки проекта» роняют тесты базы в `history.test.ts`.
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: проверка ссылки Pipedrive не различает основную и слитую ссылку — это делает `history.ts` (`pipedriveIds`) до вызова.

## 3. Пометку «из Pipedrive» ставит только функция

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:78-95` · key lines: 80, 84, 91
```ts
  await sql`
    alter table change_log add column source text
      constraint change_log_source_check check (source is null or source = 'pipedrive')
  `.execute(db)
  // Вставка роли приложения — все столбцы, кроме source (список — из каталога, чтобы не
  // разойтись со столбцами прежних миграций).
  await sql`revoke insert on change_log from alpi_app`.execute(db)
  await sql`
    do $$
    begin
      execute format('grant insert (%s) on change_log to alpi_app', (
        select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
        from information_schema.columns
        where table_schema = 'public' and table_name = 'change_log' and column_name <> 'source'
      ));
    end
    $$
  `.execute(db)
```

- Что делает: новый столбец `source`; табличное право `INSERT` роли приложения заменено правом по столбцам без `source`.
- Почему здесь: тикет требует, чтобы права роли не расширялись; почему сужено именно `INSERT` — не записано в тикете, это решение реализации.
- Без него: код приложения мог бы вставить строку с `source = 'pipedrive'`, и откат её бы не тронул — так можно было бы спрятать правку от отката.
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: список столбцов берётся на момент миграции; столбец, добавленный позже, получит право только своей миграцией.

## 4. Опрос ставит изменённые сделки на повтор

Code: `apps/api/src/pipedrive-sync/poll.ts:497-505` · key lines: 503
```ts
    // История сделок (тикет 19): сделка новее курсора, уже пройденная историей, — на повтор.
    const since = cursors.get('deal') ?? new Date(0)
    await queueDealHistory(
      opts.db,
      deals.flatMap((raw) => {
        const at = pdTime(String((raw as { update_time?: unknown }).update_time ?? ''))
        return at !== null && at > since ? (recordId(raw) ?? []) : []
      }),
    )
```

- Что делает: сделки, изменённые после прошлого опроса, попадают в очередь повтора ночной задачи; `queueDealHistory` берёт только уже пройденные (до них проход ещё дойдёт сам). Так же сверка ставит переписанные ею сделки (`reconcile.ts`).
- Почему здесь: тикет, п. 4 — «сделки, изменённые после их прохода, — в очередь на повтор»; бриф волны — «опрос и сверку расширить точкой, без копии прохода».
- Без него: история сделки, изменённой после прохода, навсегда отставала бы от Pipedrive. Мутанты «опрос не ставит» и «сверка не ставит» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 5. Откат не считает перенесённые строки правками после

Code: `apps/api/src/history/undo/engine.ts:456-464` · key lines: 460, 463
```ts
    join (
      select entity_id, field, max(${at('')}) as last_at
      from change_log
      where entity_type = ${type} and entity_id in (${inIds})
        and ${anyOf('operation_id', operationIds)} and source is null
      group by entity_id, field
    ) t on t.entity_id = c.entity_id and t.field = c.field
    where c.entity_type = ${type} and ${at('c.')} >= t.last_at and c.source is null
      and (c.operation_id is null or not ${anyOf('c.operation_id', operationIds)})
```

- Что делает: поиск «изменено после» смотрит только строки CRM. Строка Pipedrive, записанная ночью позже операции, не блокирует откат поля.
- Почему здесь: тикет, п. 5 — перенесённое прошлое не изменение в CRM (ADR 0008, «Consequences»).
- Без него: после ночной загрузки истории откат ключа API за период пропускал бы поле с причиной «змінено після» (мутант роняет `key-undo.test.ts`).
- Требование: [Что сделать, п. 5](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: то же условие стоит в запросах первых значений и правок после создания; мутант проверен только для этого запроса.

## 6. Отчёт отката называет перенесённую историю

Code: `apps/api/src/history/undo/engine.ts:591-603` · key lines: 591, 593, 598
```ts
  const imported = await pipedriveHistoryIn(trx, type, changedIds, operationIds)
  for (const plan of plans) {
    if (imported.has(plan.ref.entityId) && plan.items.every((i) => i.field !== null)) {
      plan.items.push(
        item(plan.ref, null, {
          outcome: 'skipped',
          reason: 'NOT_UNDOABLE',
          detail: PIPEDRIVE_HISTORY_DETAIL,
        }),
      )
    }
  }
  return plans
```

- Что делает: запись, у которой есть строки Pipedrive за время откатываемых операций, получает одну строку отчёта «не откатывается» с кодом `PIPEDRIVE_HISTORY`. Ограничение `history_undo_item_detail` расширено в миграции 0061.
- Почему здесь: тикет, п. 5 — «движок отката пропускает такие строки и называет их в отчёте».
- Без него: отчёт молчал бы о строках, которые откат сознательно не тронул (мутант роняет `key-undo.test.ts`).
- Требование: [Что сделать, п. 5](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: экран отчёта (веб) показывает `detail` только у отказа: строка видна как «Не скасовується» без пояснения — вне маршрута тикета.

## 7. Что сознательно не меняли

- Лента карточки (`apps/api/src/timeline/timeline.ts`) не правилась: она читает `change_log` без условия на `source` и сортирует по времени — перенесённая история уже видна тем же видом.
- Роль приложения не получила `DELETE` на `change_log` и записи в `deal_stage_entry` — тест базы это проверяет.
- Задача истории не берёт общую блокировку синхронизации: опрос и сверка идут первыми; сделка пишется своей транзакцией.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync apps/api/src/jobs apps/api/src/history packages/db/src/project-isolation.test.ts` — exit 0, 603 теста (после перебазирования на свежий main).
- `pnpm vitest run` по модулям, которые читают `change_log` и `deal_stage_entry` (сделки, контакты, задачи, слияния, корзина, приём, заметки, ключи API, поля, лента, дубли, фильтры, `members`) до перебазирования — 103 файла; два падения в списках ожиданий (расписание задач в `jobs.test.ts`, список функций Pipedrive в `project-isolation.test.ts`) исправлены, их повтор — exit 0.
- 8 мутантов в копии дерева (флаг синхронизации, проверка проекта, удаление только строк Pipedrive, доля бюджета, очередь опроса, очередь сверки, правки после в откате, строка отчёта) — каждый роняет `history.test.ts` или `key-undo.test.ts`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему строка истории Pipedrive, записанная ночью позже операции ключа, не мешает откатить этап этой операции?
   - Ответ: запрос «изменено после» берёт только строки с `source is null`, строка Pipedrive в нём не участвует.
   - Строки: `apps/api/src/history/undo/engine.ts:456-464`
2. Что помешает коду приложения в проекте B переписать историю сделки проекта A через функцию с правами владельца?
   - Ответ: функция берёт проект только из `app.project_id` и ищет сделку и её ссылку Pipedrive в этом проекте; не нашла — ошибка до любых изменений.
   - Строки: `packages/db/migrations/0061_pipedrive_deal_history.ts:44-75`
3. Почему сделка, изменённая в Pipedrive до того, как проход её прочитал, не ставится на повтор?
   - Ответ: `queueDealHistory` ставит только уже пройденные сделки; непройденную проход прочитает сам в её очередь.
   - Строки: `apps/api/src/pipedrive-sync/poll.ts:497-505`
