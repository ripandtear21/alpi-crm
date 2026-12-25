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

Code: `apps/api/src/pipedrive-sync/notes.ts:766-804` · key lines: 782, 790, 793, 799, 801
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
  const { edited_by } = row
  return {
    pd: version,
    carried: {
      projectId,
      copies: sameContent(row, await readCarried(trx, 'note', pd.pipedriveId)),
      edited: { edited_by, edited_at: edited_by === null ? null : row.edited_at },
      pinnedAt: pinOf(row),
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

Code: `apps/api/src/pipedrive-sync/tasks.ts:582-668` · key lines: 613, 634, 661, 665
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
  const waiting = await readCarried(trx, 'task', pd.pipedriveId)
  const linked = (await pipedriveIds(trx, 'contact', contactIds)).values()
  const persons = [...new Set([...linked, ...(waiting?.persons ?? [])])]
  // Организацию, которую поставили в CRM, ожидаемая не заменяет.
  const organization =
    row.organization_id === null
      ? (waiting?.organization ?? null)
      : ((await pipedriveIds(trx, 'organization', [row.organization_id])).get(
          row.organization_id,
        ) ?? null)
  // Основная персона — первой: по ней выбирается проект задачи без сделки.
  const main = pd.personPipedriveIds[0]
  persons.sort((a, b) => Number(b === main) - Number(a === main))
  if (deal === null && persons.length === 0 && organization === null) return null
  // Результат, которого в этом проекте нет, едет дальше, пока выполнение то же.
  const lost = waiting?.result
  if (lost && !values.result && values.done_at && sameTime(new Date(values.done_at), lost.doneAt)) {
    values.result = lost.code
  }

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
      organizationPipedriveId: organization,
      updatedAt: new Date(row.updated_at),
      unmapped: await unmappedSection(trx, pd.pipedriveId),
    },
    carried: {
      projectId,
      copies: sameContent(row, waiting),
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
- Риски и пробелы test-ов: часовой пояс проектов считается одинаковым. Результата задачи может не быть в справочнике нового проекта: тогда поле пустое, а код ждёт в разделе `carried` и возвращается со сделкой. Люди и типы, созданные в CRM, не едут, но при возврате сделки прежняя копия выходит из корзины с ними (раздел 5).

## 5. Сделка вернулась

Code: `apps/api/src/pipedrive-sync/carried.ts:52-58` · key lines: 52, 57
```ts
export const sameContent = (
  row: { id: string; updated_at: Date | string },
  carried: Carried | null,
): string[] => {
  const same = carried !== null && sameTime(new Date(carried.version), row.updated_at)
  return [...new Set([...(same ? carried.copies : []), row.id])]
}
```

- Что делает: отвечает, у каких копий в корзине то же содержимое, что у этой. Копию не меняли с приезда — это прежние копии; меняли — только она сама.
- Почему здесь: правило одно для задачи и заметки; память о прежних копиях лежит рядом, в разделе `carried`.
- Без него: на обратном пути прежняя копия переписалась бы обеднённой и потеряла бы тип, людей и картинку, заведённые в CRM.
- Требование: [Результат](../issues/41-edited-note-moves.md#результат)
- Риски и пробелы test-ов: копию в другом проекте правили — связи, заведённые в CRM, не возвращаются.

## 6. Задача ждёт своих людей

Code: `apps/api/src/pipedrive-sync/tasks.ts:747-771` · key lines: 756, 765, 767, 769
```ts
async function settleParties(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdTask,
  taskId: string,
  organizationId: string | null,
  carried: Carried,
  issues: PendingIssues,
): Promise<void> {
  const wanted = organizationId === null ? pd : { ...pd, organizationPipedriveId: null }
  const parties = await partiesOf(trx, wanted)
  if (parties.organizationId !== null) {
    await trx
      .updateTable('task')
      .set({ organization_id: parties.organizationId })
      .where('id', '=', taskId)
      .execute()
  }
  await addContacts(trx, projectId, taskId, parties.contactIds)
  const { persons: _persons, organization: _organization, ...rest } = carried
  await writeCarried(trx, 'task', pd.pipedriveId, { ...rest, ...parties.missing })
  const key = taskKey(projectId, pd.pipedriveId, PENDING_LINK)
  if (parties.pending) issues.raise.push({ ...key, blocking: false })
  else issues.resolve.push(key)
}
```

- Что делает: добавляет задаче людей и организацию из Pipedrive, которые в проекте уже есть, а остальных записывает в ожидаемые с проблемой `PENDING_LINK`.
- Почему здесь: неправленую задачу досвязывает `fillPendingLinks`, но та заменяет людей целиком, а у правленой связи человека трогать нельзя.
- Без него: персона вне сделки пропала бы у задачи навсегда.
- Требование: [Что сделать, п. 2](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: контакт, созданный в CRM, ждать неоткуда, и в другом проекте его у задачи нет.

## 7. Строка товаров: правка или удаление

Code: `apps/api/src/pipedrive-sync/deal-products.ts:482-518` · key lines: 495, 496, 500, 503, 504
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
    // Одна правка у двух копий: сделка вернулась, и своя строка целее той, что ездила за сделкой.
    const own = copyProject === projectId && edited !== null
    if (line && at && than !== null && (isNewer(at, than) || (own && sameTime(at, than)))) {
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

## 8. Участник: последняя правка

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

## 9. Файл едет внутри хранилища

Code: `apps/api/src/pipedrive-sync/files.ts:793-829` · key lines: 795, 796, 810, 811, 825, 826
```ts
export async function moveFile(ctx: FilesContext, left: LeftFile): Promise<'moved' | null> {
  const copy = await liveCopy(ctx, 'deal', left.dealPipedriveId)
  if (copy === null || copy.projectId === left.projectId) return null
  const removed = (await removedInCrm(ctx, [left.pipedriveId])).size > 0
  const there =
    removed ||
    (await withSyncProject(ctx.db, copy.projectId, async (trx) => {
      const [linked] = await fileLinks(trx, [left.pipedriveId])
      if (!linked || linked.erased) return false
      if (linked.trashed) {
        await trx.updateTable('file').set(OUT_OF_TRASH).where('id', '=', linked.id).execute()
      }
      return true
    }))
  if (!there) {
    const target = { ...copy, column: 'deal_id' as const }
    const content =
      'key' in left.content ? await copyContent(ctx, copy, left.content) : left.content
    const outcome = await writeFile(ctx, target, left, content, left.authorId)
    if (outcome !== 'written' && 'key' in content) await ctx.storage.delete(content.key)
    if (outcome === 'no_target' || outcome === 'no_mirror') return null
  }
  return withSyncProject(ctx.db, left.projectId, async (trx) => {
    // Сделка могла вернуться, пока файл копировался: тогда здесь он снова на месте. Блокировка держит её
    // в корзине до конца транзакции.
    const gone = await trx
      .selectFrom('deal')
      .select('id')
      .where('id', '=', left.dealId)
      .where(trashedBySync('deal', 'deal'))
      .forShare()
      .executeTakeFirst()
    if (!gone) return null
    await trashRow(trx, 'file', left.id)
    return 'moved'
  })
}
```

- Что делает: копирует содержимое под ключ нового проекта, пишет файл к живой копии сделки и последним шагом убирает прежний в корзину. Файл там уже есть — второй не создаётся, а удалённый в CRM остаётся удалённым. Сделка вернулась, пока шла работа, — прежний файл остаётся на месте.
- Почему здесь: файлы переносит фоновая задача, а не опрос; там же лежат запись файла и обработка отказов.
- Без него: файлы сделки оставались бы у прежней копии и стирались бы с ней.
- Требование: [Что сделать, п. 2](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: процесс оборвался между копией содержимого и записью в базу — в хранилище остаётся лишний объект, это прежний долг тикета 20. Задача файлов выключена — файлы не едут.

## 10. Удалённый файл помнит ссылка

Code: `apps/api/src/pipedrive-sync/files.ts:445-456` · key lines: 452, 453
```ts
async function removedInCrm(
  ctx: FilesContext,
  pdFileIds: readonly number[],
): Promise<ReadonlySet<number>> {
  const removed = new Set<number>()
  if (pdFileIds.length === 0) return removed
  for (const projectId of ctx.projects) {
    const links = await withProject(ctx.db, projectId, (trx) => fileLinks(trx, pdFileIds))
    for (const link of links) if (link.removed) removed.add(Number(link.pipedrive_id))
  }
  return removed
}
```

- Что делает: из файлов страницы списка выбирает те, что удалили в CRM в любом из проектов. Одно чтение на проект.
- Почему здесь: удаление проверяют три места — список, картинка заметки и переезд, — и отвечать они должны одинаково.
- Без него: файл, который человек удалил, скачался бы снова в новом проекте.
- Требование: [Что сделать, п. 3](../issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: у файлов, удалённых через API до этого тикета, отметки нет.

## 11. Системная строка истории — не правка

Code: `apps/api/src/pipedrive-sync/trash-links.ts:191-208` · key lines: 201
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

## 12. Что сознательно не меняли

- Заметки, задачи, файлы, строки и участники, созданные в CRM, остаются у прежней копии сделки. Их переезд — тикет crm-pipedrive-sync/42.
- Более новая версия Pipedrive ложится поверх правки, как и раньше.
- Строки из полей брони и пакетов всегда приводятся к полям сделки.
- Права проектов, защита строк, миграции и события прежние.

## 13. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. На ветке bench новые тесты зелёные, а намеренные поломки кода они ловят. Тест обрыва процесса раньше изредка падал: повтор запускался, пока блокировку держала сессия оборванного процесса, и пропускался. Теперь тест ждёт блокировку: 24 прогона из 24 зелёные. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Менеджер исправил заметку, а потом её изменили и в Pipedrive. Какой текст будет в новом проекте?
   - Ответ: из Pipedrive: его версия новее, и `latestCopy` не находит копии новее неё. Текст человека 30 дней лежит в корзине с прежней копией.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:128-139`
2. Почему прежний файл уходит в корзину последним?
   - Ответ: обрыв до этого шага оставит его живым, и следующий запуск доделает переезд; иначе файл остался бы только в корзине.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:793-829`
3. Почему удалённая в CRM строка товаров может появиться снова?
   - Ответ: её изменили в Pipedrive позже удаления, или прежнюю копию сделки с историей уже стёрла корзина.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:482-518`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Узкие перепроверки e5418f86 и 792a87b9: правленые записи и файлы переезжают со сделкой, удалённое человеком не возвращается, имена людей другого проекта скрыты; задача с результатом, которого нет в новом проекте, переезжает, и результат возвращается со сделкой.
> Act on: none
> CI: прогон 51666486323 на 792a87b9 — зелёный.
>
> Could not verify: удаление значения справочника одновременно с переездом задачи — проверено чтением
> Consider: `apps/api/src/pipedrive-sync/tasks.ts:637` — результат, очищенный человеком в другом проекте, после возврата сделки может замениться прежним
> Noted: при трёх и более проектах с Pipedrive код результата задачи может потеряться
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: not measured

Code: `apps/api/src/pipedrive-sync/tasks.ts:637-637` · key lines: 637

```ts
  if (lost && !values.result && values.done_at && sameTime(new Date(values.done_at), lost.doneAt)) {
```
