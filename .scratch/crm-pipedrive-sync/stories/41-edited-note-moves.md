# Code story — crm-pipedrive-sync 41: Заметка, исправленная в CRM, переезжает вместе со сделкой

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 41 · PR: - · Language: ru

## 1. Что было не так

Сделка в Pipedrive ушла в другой проект, а её заметку до этого исправили в CRM. Версия Pipedrive была старше правки, поэтому синхронизация отвечала «без изменений». Заметка оставалась у прежней копии сделки в корзине и через 30 дней стиралась. С задачей было то же. Строка товаров и участник в новом проекте теряли то, что задали в CRM, а удалённые там появлялись снова. Файлы за сделкой не ехали.
- Требование: [Что сделать](../issues/41-edited-note-moves.md#что-сделать)

## 2. Более новая живая копия

Code: `apps/api/src/pipedrive-sync/trash-links.ts:128-139` · key lines: 134, 136
```ts
export function latestCopy<Row extends Pick<CopyState, 'updated_at' | 'deleted_at'>>(
  seen: readonly { projectId: string; row: Row | null }[],
  version: Date,
): { projectId: string; row: Row } | null {
  let latest: { projectId: string; row: Row } | null = null
  for (const { projectId, row } of seen) {
    if (row === null || row.deleted_at !== null) continue
    const than = latest?.row.updated_at ?? version
    if (isNewer(new Date(row.updated_at), than)) latest = { projectId, row }
  }
  return latest
}
```

- Что делает: среди копий записи во всех проектах находит живую и более новую, чем версия Pipedrive; из нескольких — самую позднюю.
- Почему здесь: правило одно для задач и заметок, а в этом файле уже лежат общие правила о копиях.
- Без него: правленая копия считалась бы просто «более новой», и переезд на ней останавливался бы.
- Требование: [Что сделать, п. 1 и 2](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: отметки правки в CRM нет у всех видов, поэтому опоздавшая версия перевозит и копию, которую никто не правил. Это записано в «Результате» и проверено в `notes.test.ts`.

## 3. Заметка уезжает такой, какой её оставили

Code: `apps/api/src/pipedrive-sync/notes.ts:739-776` · key lines: 755, 763, 766, 773
```ts
async function crmVersion(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  row: NoteRow,
): Promise<{ pd: PdNote; carried: CarriedNote } | null> {
  const number = async (entity: TargetKind, id: string | null) =>
    id === null ? null : ((await pipedriveIds(trx, entity, [id])).get(id) ?? null)
  const deal = await number('deal', row.deal_id)
  const lead =
    deal === null &&
    row.deal_id !== null &&
    pd.leadPipedriveId !== null &&
    (await findLinked(trx, 'lead', pd.leadPipedriveId)) === row.deal_id
      ? pd.leadPipedriveId
      : null
  const source = await pendingSourceHtml(trx, pd.pipedriveId, row)
  const version: PdNote = {
    ...pd,
    dealPipedriveId: deal,
    leadPipedriveId: lead,
    personPipedriveId: await number('contact', row.contact_id),
    organizationPipedriveId: await number('organization', row.organization_id),
    content:
      source === null || source.stale ? await withPipedriveImages(trx, row.text) : source.content,
    updatedAt: new Date(row.updated_at),
  }
  if (!attached(version)) return null
  const edited = row.edited_by === null ? { edited_at: null, edited_by: null } : row
  return {
    pd: version,
    carried: {
      projectId,
      edited: { edited_at: edited.edited_at, edited_by: edited.edited_by },
      pinnedAt: row.pinned_at,
    },
  }
}
```

- Что делает: собирает из копии CRM версию заметки: текст, время, закрепление, отметку «исправлена» и номера Pipedrive записей, к которым заметка привязана. По этим номерам дальше находится новый проект.
- Почему здесь: дальше работает прежний путь записи (`placeNote`, `writeNote`) с его очисткой текста и проверкой прав; второго пути записи нет.
- Без него: текст человека остался бы в корзине прежнего проекта.
- Требование: [Что сделать, п. 1](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: картинка, загруженная в CRM, не едет; заметка из одной такой картинки остаётся на месте с проблемой `NOTE_TEXT_INVALID`. Своего теста на это нет.

## 4. Задача

Code: `apps/api/src/pipedrive-sync/tasks.ts:561-638` · key lines: 592, 610, 631, 635
```ts
async function crmVersion(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdTask,
  row: TaskRow,
): Promise<{ pd: PdTask; carried: CarriedTask } | null> {
  const date = (column: 'start_date' | 'end_date') =>
    sql<string | null>`to_char(${sql.ref(column)}, 'YYYY-MM-DD')`.as(column)
  const task = await trx
    .selectFrom('task')
    .select([
      'type_id',
      'subject',
      date('start_date'),
      'start_time',
      date('end_date'),
      'end_time',
      'busy',
      'note',
      'location',
      'owner_id',
      'deal_id',
      'done_at',
      'done_by',
      'result',
    ])
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  const { type_id, owner_id, deal_id, ...values } = task
  const deals = await pipedriveIds(trx, 'deal', deal_id === null ? [] : [deal_id])
  const deal = deals.get(deal_id ?? '') ?? null
  if (deal === null && (deal_id !== null || pd.dealPipedriveId !== null)) return null

  const contacts = await trx
    .selectFrom('task_contact')
    .select('contact_id')
    .where('task_id', '=', row.id)
    .execute()
  const contactIds = contacts.map((contact) => contact.contact_id)
  const persons = [...(await pipedriveIds(trx, 'contact', contactIds)).values()]
  const organization = row.organization_id
  const organizations = await pipedriveIds(
    trx,
    'organization',
    organization === null ? [] : [organization],
  )
  // Основная персона — первой: по ней выбирается проект задачи без сделки.
  const main = pd.personPipedriveIds[0]
  persons.sort((a, b) => Number(b === main) - Number(a === main))
  if (deal === null && persons.length === 0 && organizations.size === 0) return null

  const type = await trx
    .selectFrom('external_link')
    .select('external_id')
    .where('entity_type', '=', 'task_type')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', type_id)
    .executeTakeFirst()
  return {
    pd: {
      ...pd,
      dealPipedriveId: deal,
      personPipedriveIds: persons,
      organizationPipedriveId: organizations.get(organization ?? '') ?? null,
      updatedAt: new Date(row.updated_at),
      unmapped: await unmappedSection(trx, pd.pipedriveId),
    },
    carried: {
      projectId,
      typePipedriveId: type?.external_id ?? null,
      ownerId: owner_id,
      priority: row.priority,
      // shortcut: дата и время едут как есть, when у проектов зеркала разойдутся часовые пояса
      // (project.timezone) — пересчитать.
      values,
    },
  }
}
```

- Что делает: то же для задачи: её поля, люди, организация, тип и ответственный. Если сделку задачи завели в CRM или задачу от сделки отвязали, отвечает null, и задача остаётся на месте.
- Почему здесь: рядом с записью задачи, которая принимает этот результат.
- Без него: перенесённый срок или отметка «выполнена» пропали бы вместе с задачей.
- Требование: [Что сделать, п. 2](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: часовой пояс проектов считается одинаковым. Люди и типы, созданные в CRM, не едут.

## 5. Строка товаров: правка или удаление

Code: `apps/api/src/pipedrive-sync/deal-products.ts:481-515` · key lines: 493, 497, 500, 501
```ts
function crmVersion(
  item: PdDealProduct,
  copies: Iterable<readonly [string, CrmLines]>,
  projectId: string | null,
): PdDealProduct | null {
  const key = String(item.pipedriveId)
  let edited: { projectId: string; line: CrmLine; at: Date } | null = null
  let removedAt: Date | null = null
  for (const [copyProject, { rows, removed }] of copies) {
    const line = rows.get(key)
    const at = line && new Date(line.updatedAt)
    const than = edited?.at ?? item.updatedAt
    if (line && at && than !== null && isNewer(at, than)) {
      edited = { projectId: copyProject, line, at }
    }
    const gone = removed.get(key)
    if (gone && (removedAt === null || isNewer(gone, removedAt))) removedAt = gone
  }
  const version = edited?.at ?? item.updatedAt
  if (removedAt !== null && (version === null || !isNewer(version, removedAt))) return null
  if (edited === null || edited.projectId === projectId) return item
  const { line, at } = edited
  return {
    ...item,
    productPipedriveId: Number(line.productPipedriveId ?? item.productPipedriveId),
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice),
    discount: Number(line.discount),
    discountType: line.discountType,
    tax: Number(line.tax),
    taxMethod: line.taxMethod,
    comment: line.comment,
    updatedAt: at,
  }
}
```

- Что делает: сравнивает строку Pipedrive со строками у всех копий сделки. Позже правка в CRM — строка получает её значения и время. Позже удаление — строки не будет.
- Почему здесь: строки пишутся отдельно от сделки, и только здесь видны и ответ Pipedrive, и копии.
- Без него: скидка и цена, которые согласовал менеджер, в новом проекте сменились бы на значения Pipedrive.
- Требование: [Что сделать, п. 2 и 3](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: удалённая строка не возвращается и без переезда, это шире тикета. Удаление помнит история прежней копии сделки, через 30 дней её стирает корзина.

## 6. Участник: последняя правка

Code: `apps/api/src/pipedrive-sync/deal-participants.ts:442-464` · key lines: 456, 457, 461
```ts
async function handEdits(
  trx: Transaction<Database>,
  dealId: string,
): Promise<Map<string, HandEdit>> {
  const list = (column: string) => sql`jsonb_array_elements(
    case jsonb_typeof(${sql.ref(column)}) when 'array' then ${sql.ref(column)} else '[]'::jsonb end
  )`
  const { rows } = await sql<HandEdit & { contact: string }>`
    select distinct on (contact) contact, at, stays, role from (
      select c.occurred_at as at, c.id, e.contact, e.stays, e.role
      from change_log c cross join lateral (
        select coalesce(a.value, b.value) ->> 'contactId' as contact,
          a.value is not null as stays, a.value ->> 'role' as role
        from ${list('c.before')} b
          full join ${list('c.after')} a on a.value ->> 'contactId' = b.value ->> 'contactId'
        where a.value is distinct from b.value
      ) e
      where c.entity_type = 'deal' and c.entity_id = ${dealId}::uuid and c.field = 'participants'
    ) change
    order by contact, at desc, id desc
  `.execute(trx)
  return new Map(rows.map(({ contact, ...edit }) => [contact, { ...edit, at: new Date(edit.at) }]))
}
```

- Что делает: читает историю сделки и для каждого контакта берёт последнюю правку: остался ли он в сделке и с какой ролью.
- Почему здесь: у участника нет ни времени, ни отметки удаления; о них знает только история сделки.
- Без него: роль терялась бы, а убранный участник появлялся бы в новом проекте.
- Требование: [Что сделать, п. 2 и 3](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: история прежней копии стирается вместе с ней через 30 дней.

## 7. Файл едет внутри хранилища

Code: `apps/api/src/pipedrive-sync/files.ts:759-786` · key lines: 771, 779, 780, 784
```ts
async function moveFile(ctx: FilesContext, left: LeftFile): Promise<'moved' | null> {
  const copies = await liveCopies(ctx, 'deal', left.dealPipedriveId)
  const home = await chooseProject(
    ctx.db,
    copies.map((c) => c.projectId),
  )
  const copy = copies.find((c) => c.projectId === home)
  if (!copy) return null
  const there = await withSyncProject(ctx.db, copy.projectId, async (trx) => {
    const id = await findLinked(trx, 'file', left.pipedriveId)
    const row = id === null ? null : await fileRow(trx, id)
    if (id === null || row === null) return false
    if (row.deleted_at !== null && !trashedBySomeone(row)) {
      await trx.updateTable('file').set(OUT_OF_TRASH).where('id', '=', id).execute()
    }
    return true
  })
  if (!there) {
    const target = { ...copy, column: 'deal_id' as const }
    const content =
      'key' in left.content ? await copyContent(ctx, copy, left.content) : left.content
    const outcome = await writeFile(ctx, target, left, content, left.authorId, true)
    if (outcome !== 'written' && 'key' in content) await ctx.storage.delete(content.key)
    if (outcome === 'no_target' || outcome === 'no_mirror') return null
  }
  await withSyncProject(ctx.db, left.projectId, (trx) => trashRow(trx, 'file', left.id))
  return 'moved'
}
```

- Что делает: копирует содержимое под ключ нового проекта, пишет файл к живой копии сделки и последним шагом убирает прежний в корзину. Файл там уже есть — второй не создаётся, а удалённый в CRM остаётся удалённым.
- Почему здесь: файлы переносит фоновая задача, а не опрос; там же лежат запись файла и обработка отказов.
- Без него: файлы сделки оставались бы у прежней копии и стирались бы с ней.
- Требование: [Что сделать, п. 2](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: процесс оборвался между копией содержимого и записью в базу — в хранилище остаётся лишний объект, это прежний долг тикета 20. Задача файлов выключена — файлы не едут.

## 8. Системная строка истории — не правка

Code: `apps/api/src/pipedrive-sync/trash-links.ts:173-190` · key lines: 183
```ts
export async function restoreEdited(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  version: Date,
): Promise<boolean> {
  const { rows } = await sql<{ at: Date | null }>`
    select max(occurred_at) as at from change_log
    where entity_type = ${entity} and entity_id = ${id}::uuid and source is null
      and field <> 'deletedAt' and occurred_at > ${version}
      and num_nonnulls(actor_id, actor_api_key_id, actor_intake_source_id) > 0
  `.execute(trx)
  const at = rows[0]?.at
  if (!at) return false
  await trx.updateTable(entity).set(OUT_OF_TRASH).where('id', '=', id).execute()
  await applySourceTimes(trx, entity, id, { updated_at: at })
  return true
}
```

- Что делает: ищет правку в CRM только среди строк истории с автором: человек, ключ API или источник регистраций.
- Почему здесь: находка управляющей сессии после #517. Когда стирают организацию, её сделка получает строку истории без автора.
- Без него: сделка, возвращённая из корзины прежней версией Pipedrive, осталась бы без данных этой версии.
- Требование: [Результат](../issues/41-edited-note-moves.md#результат)
- Риски и пробелы test-ов: проверено на сделке в `returned-parties.test.ts`; у контакта и организации код тот же.

## 9. Что сознательно не меняли

- Заметки, задачи, файлы, строки и участники, созданные в CRM, остаются у прежней копии сделки. Менять ли это, решает управляющая сессия.
- Более новая версия Pipedrive ложится поверх правки, как и раньше.
- Строки из полей брони и пакетов всегда приводятся к полям сделки.
- Права проектов, защита строк, миграции и события прежние.

## 10. Как проверено

Тесты написаны, но локально не запускались: по условию поручения они идут только в CI. Результата CI на момент записи нет.

## Проверить себя

1. Менеджер исправил заметку, а потом её изменили и в Pipedrive. Какой текст будет в новом проекте?
   - Ответ: из Pipedrive: его версия новее, и `latestCopy` не находит копии новее неё. Текст человека 30 дней лежит в корзине с прежней копией.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:128-139`
2. Почему прежний файл уходит в корзину последним?
   - Ответ: обрыв до этого шага оставит его живым, и следующий запуск доделает переезд; иначе файл остался бы только в корзине.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:759-786`
3. Почему удалённая в CRM строка товаров может появиться снова?
   - Ответ: её изменили в Pipedrive позже удаления, или прежнюю копию сделки с историей уже стёрла корзина.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:481-515`
