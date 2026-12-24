# Code story — crm-pipedrive-sync 43: Значение нового поля Pipedrive не теряется между опросами

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 43 · PR: - · Language: ru

## 1. Что было не так

Описания полей Pipedrive опрос читает раз в час и сразу считал их свежими. Проход обрывался до записи полей, и следующий час новое поле в CRM не появлялось. Сделка, изменённая в этот час, записывалась без его значения: оно ложилось в служебную таблицу `pipedrive_unmapped`, и дальше его никто не дописывал. Без обрыва случалось то же, если поле или его первое значение появлялись между двумя чтениями.
- Требование: [Что сделать](../issues/43-new-field-values.md#что-сделать)

## 2. Описания свежие, когда поля записаны

Code: `apps/api/src/pipedrive-sync/poll.ts:387-424` · key lines: 403, 418, 420, 423
```ts
export async function prepareContext(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
): Promise<{ ctx: LoadContext; writeFields: (() => Promise<EntityResult>) | null }> {
  const ctx = createLoadContext(opts.db, projects, async () => null)
  ctx.fresh = true
  const put = (lists: Partial<Record<ArchiveList, unknown[]>>) => {
    for (const [list, items] of Object.entries(lists)) ctx.setList(list as ArchiveList, items ?? [])
  }
  put(await entityDef('user').fetchAll(opts.client, ctx))
  put(await entityDef('dictionary').fetchAll(opts.client, ctx))
  const fields = entityDef('field')
  const cache = opts.fieldCache ?? newFieldCache()
  const now = opts.now()
  const fresh = cache.at !== null && now.getTime() - cache.at.getTime() < FIELDS_EVERY_MS
  if (!fresh) {
    cache.at = null
    const known = cache.lists.activity_fields ?? []
    cache.lists = await fetchFieldLists(opts.client, async (client) => {
      try {
        return await fetchTaskFields(client)
      } catch (error) {
        // Справочник нужен только важности задач: без него опрос и сверка идут дальше (тикет 35), а
        // стоящую важность не трогают (task-priority.ts).
        if (pipedriveEndsPass(error) || !refused(error)) throw error
        opts.log(`Справочник полей задач не прочитан: ${(error as Error).message}`)
        return known
      }
    })
  }
  for (const list of fields.lists) ctx.setList(list, cache.lists[list] ?? [])
  const writeFields = async () => {
    const result = await fields.write(ctx)
    cache.at = now
    return result
  }
  return { ctx, writeFields: fresh ? null : writeFields }
}
```

- Что делает: читает описания, а вызывающему отдаёт функцию записи полей. Время чтения запоминается только после неё.
- Почему здесь: по тикету описания считаются свежими только после записи в базу; прежде время ставилось в этой же функции.
- Без него: проход, оборванный тайм-аутом, прятал бы новое поле на час.
- Требование: [Что сделать, п. 1](../issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: обрыв проверен на тайм-ауте списка сделок; обрыв самой записи полей отдельным тестом не проверен.

## 3. Поле заводится и ради того, кто ждёт

Code: `apps/api/src/pipedrive-sync/fields.ts:449-467` · key lines: 454, 458, 463
```ts
async function waitingKeys(
  trx: Transaction<Database>,
  entity: FieldEntity,
  keys: readonly string[],
): Promise<Set<string>> {
  if (keys.length === 0) return new Set()
  const { rows } = await sql<{ key: string }>`
    select i.pipedrive_id as key from pipedrive_issue i
    where i.project_id = ${currentProject} and i.entity = ${ISSUE_ENTITY[entity]}
      and i.code = ${UNMAPPED_FIELD} and i.resolved_at is null
      and i.pipedrive_id = any(${keys}::text[])
      and exists (
        select 1 from ${unmappedRecords(entity)}
        where u.project_id = i.project_id and u.entity_type = any(${UNMAPPED_TYPES[entity]}::text[])
          and u.data -> ${CUSTOM_FIELDS_KEY}::text ? i.pipedrive_id and t.deleted_at is null
      )
  `.execute(trx)
  return new Set(rows.map((row) => row.key))
}
```

- Что делает: среди полей, которых в проекте ещё нет, находит те, чьё значение уже ждёт в живой записи.
- Почему здесь: прежде поле заводилось только по записям этого прохода, а курсор за это время уходил дальше.
- Без него: поле появилось бы только со следующей правкой в Pipedrive или ночью.
- Требование: [Что сделать, п. 2](../issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: число запросов к базе тестом не измеряется.

## 4. Значение ложится в запись

Code: `apps/api/src/pipedrive-sync/fields.ts:480-556` · key lines: 507, 511, 525, 528, 540, 555
```ts
async function fillWaiting(
  trx: Transaction<Database>,
  entity: FieldEntity,
  opened: OpenedFields,
): Promise<void> {
  const keys = [...opened.keys()]
  const optionLinks = await linkedIds(trx, 'field_option')
  const table = sql.table(entity)
  for (const type of UNMAPPED_TYPES[entity]) {
    let last: string | null = ''
    while (last !== null) {
      // `updated_at` — когда записаны значения версии: правки человека до неё их не отменяют.
      const { rows } = await sql<{
        id: string
        entity_id: string
        waiting: Record<string, unknown>
        record_id: string
        custom: Record<string, unknown>
        merged: boolean
        edited: string[]
      }>`
        select u.id, u.entity_id, u.data -> ${CUSTOM_FIELDS_KEY}::text as waiting,
          t.id as record_id, t.custom,
          exists (
            select 1 from external_link o
            where o.project_id = l.project_id and o.entity_type = l.entity_type
              and o.source = l.source and o.entity_id = l.entity_id and o.created_at < l.created_at
          ) as merged,
          array(
            select c.field::text from change_log c
            where c.project_id = u.project_id and c.entity_type = ${entity} and c.entity_id = t.id
              and c.source is null and c.field like 'custom.%' and c.occurred_at > u.updated_at
          ) as edited
        from ${unmappedRecords(entity)}
        where u.project_id = ${currentProject} and u.entity_type = ${type} and u.entity_id > ${last}
          and u.data -> ${CUSTOM_FIELDS_KEY}::text ?| ${keys}::text[]
        order by u.entity_id limit ${FILL_BATCH}
      `.execute(trx)
      const done: { id: string; rest: object; record: string; custom: object }[] = []
      for (const row of rows) {
        const custom: Record<string, FieldValue> = {}
        const settled = new Set<string>()
        for (const [key, field] of opened) {
          if (!(key in row.waiting)) continue
          const { code } = field
          if (!row.merged && !(code in row.custom) && !row.edited.includes(`custom.${code}`)) {
            const raw = row.waiting[key]
            const value = await convert(trx, key, field.type, raw, optionLinks, field.options)
            if (value === null) continue
            custom[code] = value
          }
          settled.add(key)
        }
        if (settled.size === 0) continue
        const rest = Object.entries(row.waiting).filter(([key]) => !settled.has(key))
        done.push({ id: row.id, rest: Object.fromEntries(rest), record: row.record_id, custom })
      }
      if (done.length > 0) {
        const values = JSON.stringify(done)
        await sql`
          update ${table} t set custom = v.custom || t.custom
          from jsonb_to_recordset(${values}::jsonb) as v(record uuid, custom jsonb)
          where t.id = v.record and v.custom <> '{}'::jsonb
        `.execute(trx)
        await sql`
          update pipedrive_unmapped u set data = case when v.rest = '{}'::jsonb
            then u.data - ${CUSTOM_FIELDS_KEY}::text
            else jsonb_set(u.data, array[${CUSTOM_FIELDS_KEY}::text], v.rest) end
          from jsonb_to_recordset(${values}::jsonb) as v(id uuid, rest jsonb)
          where u.id = v.id
        `.execute(trx)
      }
      last = rows.length < FILL_BATCH ? null : (rows.at(-1)?.entity_id ?? null)
    }
  }
  await closeFilled(trx, sql`and i.pipedrive_id = any(${keys}::text[])`)
}
```

- Что делает: в транзакции, где появилось поле или вариант, дописывает ждавшие значения и закрывает проблему `UNMAPPED_FIELD`. Заполненное или правленое в CRM не трогает.
- Почему здесь: в этот момент известны и поле, и все его варианты, а запросы к Pipedrive не нужны.
- Без него: ночная сверка завела бы поле, а запись той же версии пропустила бы.
- Требование: [Что сделать, п. 2–4](../issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: значение, которому и теперь нет места, ждёт дальше. Больше 500 ждущих записей тест не создаёт.

## 5. Поле лида, о котором CRM ещё не знает

Code: `apps/api/src/pipedrive-sync/leads.ts:188-213` · key lines: 195, 199, 204
```ts
export function leadCustomFields(
  raw: unknown,
  fields: ReadonlyMap<string, PdField>,
): Record<string, unknown> {
  if (!isObject(raw)) return {}
  if (isObject(raw.custom_fields)) return raw.custom_fields
  const out: Record<string, unknown> = {}
  const fieldType = (key: string) => {
    if (Object.hasOwn(raw, `${key}_currency`)) return 'monetary'
    return Object.hasOwn(raw, `${key}_until`) ? 'daterange' : ''
  }
  const late = Object.keys(raw).filter((key) => FIELD_KEY.test(key) && !fields.has(key))
  const known = [...fields].map(([key, field]) => [key, field.type] as const)
  for (const [key, type] of [...known, ...late.map((key) => [key, fieldType(key)] as const)]) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (type === 'monetary' && !isObject(value)) {
      out[key] = isEmpty(value) ? value : { value, currency: raw[`${key}_currency`] }
    } else if (type === 'daterange' && !isObject(value)) {
      out[key] = isEmpty(value) ? value : { value, until: raw[`${key}_until`] }
    } else {
      out[key] = value
    }
  }
  return out
}
```

- Что делает: замечает у лида поле без описания по виду ключа, а сумму и интервал дат — по соседнему ключу.
- Почему здесь: у лида API v1 свои поля лежат рядом с обычными, и раньше брались только описанные.
- Без него: значение не попало бы даже в служебную таблицу, и ждать было бы нечему.
- Требование: [Что сделать, п. 2](../issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: вид ключа взят из описаний Pipedrive и выдуманных данных; настоящий аккаунт не спрашивался.

## 6. Очищенный результат задачи

Code: `apps/api/src/pipedrive-sync/tasks.ts:678-691` · key lines: 686, 687
```ts
async function resultEdited(
  trx: Transaction<Database>,
  taskId: string,
  since: string,
): Promise<boolean> {
  const { rows } = await sql<{ edited: boolean }>`
    select exists (
      select 1 from change_log
      where entity_type = 'task' and entity_id = ${taskId}::uuid and field = 'result'
        and source is null and date_trunc('milliseconds', occurred_at) > ${since}::timestamptz
    ) as edited
  `.execute(trx)
  return rows[0]?.edited ?? false
}
```

- Что делает: отвечает, правили ли результат задачи в CRM после её переезда.
- Почему здесь: место названо в тикете (`tasks.ts:637`).
- Без него: результат, который человек поставил и очистил в другом проекте, сменился бы прежним при возврате сделки.
- Требование: [Что сделать, п. 5](../issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: правка видна по журналу изменений; запись мимо него не заметна.

## 7. Что сознательно не меняли

- Описания по-прежнему читаются раз в час, а неизвестное поле лишних чтений не вызывает.
- Предел ожидания ответа Pipedrive, изоляция проектов и миграции прежние.
- История сделок строк о поле, которого ещё не было, не дописывает.

## 8. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. На ветке bench новые тесты зелёные, а намеренные поломки кода они ловят. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Почему нельзя запоминать время описаний сразу после чтения?
   - Ответ: проход может оборваться до записи полей, и следующий решил бы, что писать нечего. Час новое поле не появлялось бы.
   - Строки: `apps/api/src/pipedrive-sync/poll.ts:387-424`
2. Менеджер очистил поле, пока вариант из Pipedrive ждал. Что окажется в поле, когда вариант появится?
   - Ответ: пусто. Строка журнала позже записи версии, значение не пишется и больше не ждёт.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:480-556`
3. Почему поле не заводится, если его значение ждёт только сделка в корзине?
   - Ответ: иначе в проекте появилось бы поле, у которого нет ни одного видимого значения. Условие смотрит только на живые записи.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:449-467`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Описания полей считаются свежими только после записи; значение нового поля или варианта дописывается в сделку, лид, контакт и организацию не позже ночной сверки; правка и очистка человеком целы.
> Act on: none
> CI: прогон 51671169642 на fc02eaaf — зелёный.
>
> Could not verify: больше 500 ждущих записей и время на полном объёме; дописывание одновременно с правкой человека — проверены чтением
> Consider: `apps/api/src/pipedrive-sync/fields.ts:525` — поле с кодом вроде `constructor` не получит значение, исправление в тикете 42; `poll.ts:403` — постоянная ошибка записи полей останавливает каждый опрос; `files.ts:478` — ссылка на файл сдвигает время ждущего значения
> Noted: каждый оборванный проход читает четыре списка описаний заново
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, scale 2026-12
> Review tokens: 348490

Code: `apps/api/src/pipedrive-sync/fields.ts:525-525` · key lines: 525

```ts
          if (!row.merged && !(code in row.custom) && !row.edited.includes(`custom.${code}`)) {
```
