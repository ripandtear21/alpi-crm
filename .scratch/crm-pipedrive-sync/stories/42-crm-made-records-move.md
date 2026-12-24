# Code story — crm-pipedrive-sync 42: Непереехавшие записи CRM не стираются молча

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 42 · PR: - · Language: ru

## 1. Что было не так

Сделку в Pipedrive перенесли в воронку другого проекта. Записи Pipedrive уезжали за ней, а заметки, задачи, файлы, строки товаров, участники и свои поля, созданные в самой CRM, оставались у прежней копии в корзине. Через 30 дней плановая очистка стирала их вместе с копией, и об этом никто не узнавал.
- Требование: [Что сделать](../issues/42-crm-made-records-move.md#что-сделать)

## 2. Что считается созданным в CRM

Code: `apps/api/src/pipedrive-sync/left-records.ts:50-88` · key lines: 54, 57, 69, 74, 78
```ts
export async function leftRecords(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, LeftRecords>> {
  if (dealIds.length === 0) return new Map()
  const ids = sql`any(${[...dealIds]}::uuid[])`
  const { rows } = await sql<LeftRecords & { id: string }>`
    with record as materialized (
      select deal_id, 'notes' as kind, id::text as id from note
        where deal_id = ${ids} and deleted_at is null
      union all select deal_id, 'tasks', id::text from task
        where deal_id = ${ids} and deleted_at is null
      union all select deal_id, 'files', id::text from file
        where deal_id = ${ids} and deleted_at is null
      union all select deal_id, 'products', id::text from deal_product where deal_id = ${ids}
      union all select deal_id, 'participants', id::text from deal_participant
        where deal_id = ${ids}
      union all select d.id, 'fields', f.id::text
        from deal d join field_definition f on f.project_id = d.project_id
        where d.id = ${ids} and f.entity = 'deal' and d.custom ? f.code
    ),
    linked as materialized (
      select l.entity_id from external_link l
      where l.source = ${PIPEDRIVE_SOURCE} and l.entity_type in (${sql.join(LINKED)})
        and l.entity_id = any(array(select r.id from record r))
    ),
    own as (
      select r.deal_id, r.kind from record r
      where not exists (select from linked l where l.entity_id = r.id)
    )
    select d.id, ${count('notes')} as notes, ${count('tasks')} as tasks,
      ${count('files')} as files, ${count('products')} as products,
      ${count('participants')} as participants, ${count('fields')} as fields
    from deal d left join own o on o.deal_id = d.id
    where d.id = ${ids}
    group by d.id
  `.execute(db)
  return new Map(rows.map(({ id, ...left }) => [id, left]))
}
```

- Что делает: одним запросом собирает живые записи шести видов, ищет их ссылки на Pipedrive по готовому списку id и считает те, у которых ссылки нет.
- Почему здесь: по тикету проверка — один запрос на переехавшую сделку, а не проход по всем. То же число показывает и страница состояния. Список id готовым текстом нужен индексу: сравнение с приведением типа под row-level security читало все ссылки проекта.
- Без него: обычный переезд с одними записями Pipedrive открывал бы строку, или своё поле терялось бы молча.
- Требование: [Что сделать, п. 1 и 4](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: на 600 тыс. ссылок замерено один раз (числа в «Результате»), тест держит план на 30 тыс. Участник, которого человек добавил раньше, чем он появился в Pipedrive, считается созданным в CRM.

## 3. Когда открывается строка

Code: `apps/api/src/pipedrive-sync/deals.ts:407-426` · key lines: 417, 420, 421
```ts
async function retireCopy(
  trx: Transaction<Database>,
  projectId: string,
  row: DealRow,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<DealOutcome> {
  if (await unlinkMerged(trx, ENTITY, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trashRow(trx, ENTITY, row.id)
  // И когда копию раньше убрал в корзину пользователь CRM: сделки в Pipedrive здесь больше нет.
  await trashStub(trx, row.primary_contact_id)
  if (deletion) await unlinkAbsorbed(trx, ENTITY, row.id, pipedriveId)
  else if (moved) await raiseLeft(trx, projectId, row.id)
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'deal', row.id, { updated_at: updatedAt })
  }
  return moved ? 'trashed' : 'unchanged'
}
```

- Что делает: копия ушла в корзину из-за переноса — в той же транзакции открывает `CRM_RECORDS_LEFT`, если у неё осталось созданное в CRM.
- Почему здесь: это место, где прежняя копия уходит в корзину; повтор той же версии до строки не доходит.
- Без него: очистка стёрла бы записи молча, а строка, открытая на каждом проходе, возвращалась бы после закрытия.
- Требование: [Что сделать, п. 1](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: сделка, удалённая или слитая в Pipedrive, строку не открывает — это вне тикета. Копии, переехавшие до этой версии, строки не получат.

## 4. Кого не стирает очистка

Code: `apps/api/src/pipedrive-sync/left-records.ts:132-143` · key lines: 134, 135, 137
```ts
export async function heldInTrash(trx: Transaction<Database>): Promise<Set<string>> {
  const { rows } = await sql<{ id: string }>`
    with recursive held(id) as (
      select i.pipedrive_id::uuid from pipedrive_issue i where ${openLeft}
      union
      select d.merged_into_id from deal d join held on held.id = d.id
      where d.merged_into_id is not null
    )
    select id from held
  `.execute(trx)
  return new Set(rows.map((row) => row.id))
}
```

- Что делает: находит сделки, у которых строка открыта, и все, в которые такую сделку слили. Очистка корзины их пропускает.
- Почему здесь: слитая сделка скрыта и стирается вместе с оставшейся, поэтому держать надо всю цепочку.
- Без него: копию со строкой слили в другую, ту отправили в корзину — и через 30 дней стёрлись бы обе.
- Требование: [Что сделать, п. 2](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: очистка спрашивает о строках после блокировки сделок; сам переезд во время очистки тест не запускает.

## 5. Человек закрывает строку

Code: `apps/api/src/pipedrive-sync/left-records.ts:149-165` · key lines: 158, 159, 160, 163
```ts
export async function closeLeft(
  db: Kysely<Database>,
  projectId: string,
  issueId: string,
): Promise<{ dealId: string; closed: boolean } | null> {
  const issue = await db
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'resolved_at'])
    .where('id', '=', issueId)
    .where('project_id', '=', projectId)
    .where('code', '=', CRM_RECORDS_LEFT)
    .forUpdate()
    .executeTakeFirst()
  if (!issue) return null
  if (issue.resolved_at === null) await resolveLeft(db, [issue.pipedrive_id])
  return { dealId: issue.pipedrive_id, closed: issue.resolved_at === null }
}
```

- Что делает: закрывает строку своего проекта и отвечает, закрыта ли она сейчас или раньше.
- Почему здесь: по тикету закрытие — явное действие человека. Остальные проблемы закрывает сама синхронизация, поэтому код проверяется.
- Без него: пока проект — зеркало, строку нельзя было бы закрыть никак: корзина в зеркале только читается.
- Требование: [Что сделать, п. 2](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: два закрытия одновременно тест не запускает, их разводит блокировка строки.

## 6. Другие разделы не сдвигают время значений

Code: `apps/api/src/pipedrive-sync/fields.ts:1038-1081` · key lines: 1048, 1070, 1071
```ts
export async function writeUnmappedSection(
  trx: Transaction<Database>,
  entity: PipedriveEntityType,
  pdId: string,
  key: UnmappedSection,
  unmapped: Record<string, unknown>,
): Promise<void> {
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${key}::text` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', pdId)
      .where(sql<boolean>`data ? ${key}::text`)
      .execute()
    return
  }
  await trx
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: currentProject,
      entity_type: entity,
      entity_id: pdId,
      data: JSON.stringify({ [key]: unmapped }),
    })
    .onConflict((oc) =>
      oc
        .columns(['project_id', 'entity_type', 'entity_id'])
        .doUpdateSet({
          data: sql`pipedrive_unmapped.data || excluded.data`,
          // Время строки — запись значений полей (fillWaiting): другой раздел его не сдвигает, иначе
          // правка человека покажется старше их.
          updated_at: sql`case when ${key === CUSTOM_FIELDS_KEY}::boolean then now()
            else pipedrive_unmapped.updated_at end`,
        })
        // Прежний другой раздел (товары сделки пишутся каждую ночь) строку не переписывает.
        .where(
          sql<boolean>`${key === CUSTOM_FIELDS_KEY}::boolean
            or pipedrive_unmapped.data || excluded.data <> pipedrive_unmapped.data`,
        ),
    )
    .execute()
  if (key === STANDARD_FIELDS_KEY) await raiseStandardDate(trx, entity, unmapped)
}
```

- Что делает: время строки `pipedrive_unmapped` меняет только раздел значений полей, а не товары и файлы.
- Почему здесь: по этому времени дописывание поля узнаёт, правил ли поле человек после прихода значения.
- Без него: файл или товар, записанный после очистки поля человеком, «омолаживал» бы старое значение, и оно возвращалось бы.
- Требование: [Что сделать, п. 5](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: та же строка, где меняется сам раздел полей, двигает время у всех ждущих полей сразу, как и раньше.

## 7. Что сознательно не меняли

- Записи не переезжают: в зеркале их создать нельзя, а полный перенос добавил бы сложный код ради редкого случая.
- Зеркало по-прежнему не даёт восстановить копию; строку до выхода из зеркала лучше не закрывать.
- Ошибка записи одного поля по-прежнему останавливает опрос: исправление вышло не в несколько строк.
- Миграций нет.

## 8. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. На ветке bench тесты зелёные, а намеренные поломки кода они ловят. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Администратор закрыл строку, а следующий опрос снова видит, что сделка в другом проекте. Откроется ли строка?
   - Ответ: нет. Копия уже в корзине, `moved` ложно, и до `raiseLeft` дело не доходит.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:407-426`
2. Почему закрытие проверяет код проблемы, а не только проект?
   - Ответ: остальные проблемы говорят о том, что ещё не исправлено; закрытая рукой, такая исчезла бы из отчёта, хотя причина осталась.
   - Строки: `apps/api/src/pipedrive-sync/left-records.ts:149-165`
3. Человек очистил поле, потом синхронизация записала файл этой сделки. Почему значение не вернётся?
   - Ответ: раздел файлов и товаров время строки не двигает, и очистка остаётся позже значения.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:1038-1081`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Запрос ссылок идёт по индексу (600 тыс. ссылок: сделка 0,3 мс, 50 копий 2,7 мс), корзина держит копию и всю цепочку слитых сделок, пока строка открыта; строку видит и закрывает только администратор проекта. Замечания первого раунда закрыты, 39 из 39 поломок пойманы.
> Act on: none
> CI: прогон 51684811464 на 1f099c8e — зелёный.
>
> Could not verify: строка без самой копии проверена только тестом экрана; снимки только в светлой теме
> Consider: `apps/api/src/deals/dependents.ts:60` — у сделки, которую держит слитая в неё копия, очистка контакта сдвигает время правки
> Noted: копии, переехавшие до этой версии, строки не получат; записи CRM у сделок, удалённых или слитых в Pipedrive, и у лидов стираются через 30 дней без строки
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, и узкая перепроверка, scale 2026-12
> Review tokens: 343221

Code: `apps/api/src/deals/dependents.ts:60-60` · key lines: 60

```ts
      updated_at: sql`case when ${holdsLeft} then deal.updated_at else now() end`,
```
