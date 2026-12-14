# Code story — crm-pipedrive-sync 19: История сделок из changelog Pipedrive: изменения полей и этапы с исходным временем и автором

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Зеркало Pipedrive переносило сделки только в их текущем виде: прошлое сделки (кто и когда менял сумму, этап, поля) оставалось в Pipedrive. Лента карточки была пустой до перехода, а фильтры «Етап — був» и «увійшов на етап» (`crm-filters/15`) не находили старые сделки. Решение владельца 2026-12-04 (ADR 0008): история изменений сделок переносится с исходным временем и автором. Роль приложения не может удалять строки `change_log` и писать в `deal_stage_entry` — замену делают функции базы.
- Требование: [Что сделать](../issues/19-deal-history.md#что-сделать)

## 2. Функции истории пишут только в своём проекте зеркала и только из синхронизации

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:45-84` · key lines: 46, 51, 58, 66, 74, 78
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
      -- Проект, вышедший из зеркала (переход, тикет 22), ведёт CRM: его историю и входы в этапы
      -- Pipedrive больше не переписывает.
      if not exists (
        select from public.project p where p.id = v_project and p.pipedrive_mirror
      ) then
        raise exception 'проект % не в зеркале Pipedrive', v_project
          using errcode = 'insufficient_privilege';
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

- Что делает: общие проверки обеих функций `security definer`. Вызов разрешён только в транзакции `withSyncProject` (флаг `app.sync_source`). Проект берётся только из `app.project_id` и должен быть в зеркале. Строк — не больше 10 000. Сделка должна принадлежать текущему проекту и иметь ссылку Pipedrive; её строка блокируется до конца транзакции.
- Почему здесь: функции работают с правами владельца и обходят RLS (защиту строк по проекту), поэтому изоляцию проектов держат только эти проверки. Требования перечислены в тикете (п. 2). Проверку зеркала добавил круг 1 ревью: проект может выйти из зеркала (тикет 22), пока идёт ночной запуск.
- Без него: вызов из любого кода приложения или с id сделки чужого проекта переписал бы чужую историю. Задача, начатая до перехода, стёрла бы входы в этапы, которые CRM записала после него. Мутанты «без флага», «без проверки проекта» и «без проверки зеркала» роняют тесты `history.test.ts`.
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: проверка ссылки Pipedrive не отличает основную ссылку от слитой. Это делает `history.ts` (`dealCopies`, `pipedriveIds`) до вызова.

## 3. Пометку «из Pipedrive» ставит только функция

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:87-104` · key lines: 89, 93, 100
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

- Что делает: добавляет столбец `source`. Табличное право `INSERT` роли приложения заменено правом по столбцам — всем, кроме `source`.
- Почему здесь: тикет требует, чтобы права роли не расширялись. Почему сужено именно `INSERT`, в тикете не записано: это решение реализации, оно вынесено в «Решено без владельца».
- Без него: код приложения мог бы вставить строку с `source = 'pipedrive'`, и откат её бы не тронул — так правку можно было бы спрятать от отката.
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: список столбцов берётся на момент миграции. Столбец, добавленный позже, получит право только через `GRANT` своей миграции.

## 4. Вход в этап строится по каждой стороне смены отдельно

Code: `apps/api/src/pipedrive-sync/history.ts:312-342` · key lines: 315, 317, 318, 340, 342
```ts
    const at = entry.at.toISOString()
    // Входы в этапы — по каждой стороне отдельно: этап, удалённый в Pipedrive или из воронки
    // другого проекта, не выбрасывает вход в сопоставленный этап другой стороны.
    if (field === 'stageId' && before !== after) {
      stages.push({
        before: typeof before === 'string' ? before : null,
        after: typeof after === 'string' ? after : null,
        at,
      })
    }
    if (before === undefined || after === undefined) {
      skip('unmapped_value')
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      skip('same_value')
      continue
    }
    rows.push({
      occurred_at: at,
      actor_id: entry.actor === null ? null : (actors.get(entry.actor) ?? null),
      field,
      before,
      after,
    })
  }
  // Первый этап — до первой смены, со временем создания сделки; затем каждая смена.
  const entriesOut: StageEntry[] = []
  const first = stages[0]?.before
  if (first) entriesOut.push({ stage_id: first, entered_at: deal.createdAt.toISOString() })
  for (const s of stages) if (s.after) entriesOut.push({ stage_id: s.after, entered_at: s.at })
```

- Что делает: смена этапа запоминается до проверки «обе стороны сопоставлены». Сама строка истории со стороной без пары пропускается, а вход в сопоставленный этап остаётся.
- Почему здесь: тикет, п. 3 — по входам в этапы работают условия «етап — був» и «увійшов на етап». Ошибку нашёл круг 1 ревью: смена 12 → удалённый этап → 11 теряла вход в 12.
- Без него: сделка, проходившая через этап, удалённый в Pipedrive, не находится фильтром «Етап — був 12» (мутант роняет `history.test.ts`).
- Требование: [Что сделать, п. 3](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: время пребывания на несопоставленном этапе не хранится: вход в него просто пропущен.

## 5. Отказ по одной сделке не останавливает загрузку

Code: `apps/api/src/pipedrive-sync/history.ts:754-780` · key lines: 759, 760, 772, 777
```ts
      let failure: string | null = null
      try {
        const outcome = await processDeal(ctx, client, dealId, result)
        result.deals[outcome] = (result.deals[outcome] ?? 0) + 1
      } catch (error) {
        if (isFatal(error)) throw error
        failure = failureCode(error)
      }
      const key = String(dealId)
      if (failure !== null) {
        // Отказ по этой сделке — в итоге и на повтор следующим запуском (этот её больше не
        // берёт), не больше HISTORY_MAX_ATTEMPTS раз.
        const code = failure
        result.failed.push({ entity: 'deal', id: dealId, code })
        await updateState(db, (s) => ({
          ...finish(s, null),
          failures: {
            ...s.failures,
            [key]: { code, attempts: (s.failures[key]?.attempts ?? 0) + 1 },
          },
        }))
      } else {
        await updateState(db, (s) => {
          const { [key]: _written, ...failures } = s.failures
          return { ...finish(s, null), failures }
        })
      }
```

- Что делает: ошибка базы, ответ Pipedrive или другая ошибка по одной сделке записывается в итог с кодом (`DB_<SQLSTATE>`, `HTTP_<код>`, `ERROR`) и в `failures` состояния. Запуск идёт к следующей сделке. Следующий запуск повторяет сделку, пока попыток меньше `HISTORY_MAX_ATTEMPTS` (3). Удачная запись снимает отказ. Запуск обрывают только ошибки из `isFatal`: остановка расхода, 401, 429 без конца, сеть и соединение с базой.
- Почему здесь: круг 1 ревью — сделка с ошибкой базы (например, 22P05 от U+0000 в старом значении) вставала первой в очередь, и каждую ночь задача падала на ней же. U+0000 теперь убирает `fetchChangelog`.
- Без него: одна плохая сделка навсегда останавливает загрузку истории. Мутанты «любая ошибка обрывает запуск» и «без предела попыток» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: классификация «сбой соединения» по коду ошибки (`isFatal`) проверена только на кодах базы из теста. Потерю соединения тест не воспроизводит.

## 6. История и опрос делят один лимит запросов токена

Code: `apps/api/src/pipedrive-filters/client.ts:121-145` · key lines: 127, 134, 136, 141
```ts
export function createRateGate(
  requestsPerSecond = PIPEDRIVE_REQUESTS_PER_SECOND,
): PipedriveRateGate {
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
    throw new PipedriveError('requestsPerSecond — положительное число')
  }
  const interval = 1000 / requestsPerSecond
  let last: number | null = null
  // Очередь ожидающих: каждый следующий ждёт предыдущего, поэтому два клиента не выходят разом.
  let tail: Promise<void> = Promise.resolve()
  return {
    rateLimited: false,
    slot(sleep, now) {
      const mine = tail.then(async () => {
        if (last !== null) {
          const wait = last + interval - now()
          if (wait > 0) await sleep(wait)
        }
        last = now()
      })
      tail = mine.catch(() => undefined)
      return mine
    },
  }
}
```

- Что делает: общий для клиентов одного токена порядок запросов и признак «последний ответ — 429». `pipedriveClients` (`jobs.ts`) отдаёт его всем клиентам задач синхронизации процесса. Опрос, сверка, перечитывание и история вместе делают не больше 10 запросов в секунду. Своих запросов у истории — не больше 5 в секунду. `403` после `429` любого клиента — блокировка для всех.
- Почему здесь: spec.md, «Лимиты API»: всплеск не больше 10 в секунду, у опроса и сверки приоритет. Ревью круга 1 предложило два варианта. Выбран общий ограничитель, а не блокировка синхронизации: опрос и сверка при занятой блокировке пропускают запуск. Решение записано в «Решено без владельца».
- Без него: 5 запросов истории плюс 10 опроса дают 15 в секунду. Опрос принял бы `403` после `429` истории за отказ по одной записи. Мутанты «без общего gate» и «признак 429 свой у клиента» роняют `jobs.test.ts` и `client.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: порядок общий только в одном процессе. Второй процесс с задачами Pipedrive делил бы лимит Pipedrive без него.

## 7. Опрос ставит изменённые сделки на повтор

Code: `apps/api/src/pipedrive-sync/poll.ts:497-507` · key lines: 504, 507
```ts
    // История сделок (тикет 19): сделка не старше курсора, уже пройденная историей, — на повтор;
    // до сохранения курсора: падение между ними не теряет постановку (опрос перечитает сделки).
    const since = cursors.get('deal') ?? new Date(0)
    await queueDealHistory(
      opts.db,
      deals.flatMap((raw) => {
        const at = updateTime(raw)
        return at !== null && at >= since ? (recordId(raw) ?? []) : []
      }),
    )
    await done('deal', deals, result)
```

- Что делает: сделки, изменённые не раньше курсора опроса, попадают в очередь повтора ночной задачи до сохранения курсора. Сделка, изменённая в ту же секунду, что курсор, тоже ставится. `queueDealHistory` (`history-state.ts`) берёт только уже пройденные сделки (до остальных проход дойдёт сам) и держит очередь не длиннее 1000. Сверка так же ставит переписанные ею сделки (`reconcile.ts`).
- Почему здесь: тикет, п. 4 — «сделки, изменённые после их прохода, — в очередь на повтор». Бриф волны — «опрос и сверку расширить точкой, без копии прохода».
- Без него: история сделки, изменённой после прохода, отставала бы от Pipedrive навсегда. Мутанты «опрос не ставит», «сверка не ставит», «> вместо >=», «ставятся и непройденные» и «без предела очереди» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: порядок «постановка до сохранения курсора» тестом не проверен — падение между ними тест не воспроизводит. Сделка ровно на курсоре ставится каждым опросом; повтор её changelog стоит 20 токенов за ночь.

## 8. Откат не считает перенесённые строки правками после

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
- Риски и пробелы test-ов: то же условие стоит в запросах первых значений и правок после создания; мутантом проверен только этот запрос.

## 9. Отчёт отката называет перенесённую историю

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
- Риски и пробелы test-ов: экран отчёта (веб) показывает `detail` только у отказа, поэтому строка видна как «Не скасовується» без пояснения. Это вне маршрута тикета.

## 10. Что сознательно не меняли

- Лента карточки (`apps/api/src/timeline/timeline.ts`) не правилась: она читает `change_log` без условия на `source` и сортирует по времени, поэтому перенесённая история уже видна тем же видом.
- Роль приложения не получила `DELETE` на `change_log` и записи в `deal_stage_entry` — тест базы это проверяет.
- Задача истории не берёт общую блокировку синхронизации: приоритет опроса держит общий порядок запросов (шаг 6). Сделка пишется своей транзакцией.
- Отложено в новый тикет (ревью круга 1): общее преобразование полей сделки для `deals.ts` и `history.ts`, денежные поля и `*_until` в changelog v1, доля от `x-daily-requests-left`, история проектов, загруженных после конца прохода.

## 11. Как проверено

- `pnpm vitest run` по `history.test.ts`, `jobs`, `history/**`, `pipedrive-filters/**`, `project-isolation.test.ts`, `poll.test.ts`, `reconcile.test.ts`, `fields.test.ts`, `entities.test.ts` — exit 0, 23 файла, 398 тестов.
- `pnpm vitest run` по `pipedrive-sync/**`, `timeline`, `deals`, `cli`, `filters/stage-history.test.ts`, `config.test.ts` — exit 0, 46 файлов, 746 тестов.
- Круг 1: 16 мутантов в копии дерева (проверка зеркала в функции, список проектов перед сделкой, отказ по сделке, предел попыток, U+0000, цепочка этапов, `MAX_AMOUNT`, копии до запроса, регистр email, ровно 100 страниц, `done`/`total`, «только пройденные», предел очереди, `>=` в опросе, общий gate в `jobs.ts`, общий признак 429) — каждый роняет свой тест. Первый круг: 8 мутантов, все красные.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему ночная задача, начатая до перехода проекта на CRM, не сотрёт входы в этапы, которые люди записали после перехода?
   - Ответ: функции базы отказывают, если проект транзакции уже не в зеркале. Задача перед каждой сделкой заново читает список проектов зеркала.
   - Строки: `packages/db/migrations/0061_pipedrive_deal_history.ts:45-84`
2. Почему сделка с ошибкой базы больше не останавливает загрузку истории каждую ночь?
   - Ответ: ошибка не из `isFatal` становится отказом по этой сделке с кодом. Запуск идёт дальше, а сделка повторяется не больше трёх запусков.
   - Строки: `apps/api/src/pipedrive-sync/history.ts:754-780`
3. Почему приоритет опроса обеспечен общим ограничителем запросов, а не блокировкой синхронизации?
   - Ответ: при занятой блокировке опрос и сверка пропускают запуск. Общий порядок запросов оставляет им не меньше половины лимита токена и общий признак 429.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:121-145`
