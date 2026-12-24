# Code story — crm-pipedrive-sync 42: Непереехавшие записи CRM не стираются молча

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 42 · PR: - · Language: ru

## 1. Что было не так

Сделку в Pipedrive перенесли в воронку другого проекта. Записи Pipedrive уезжали за ней, а заметки, задачи, файлы, строки товаров, участники и свои поля, созданные в самой CRM, оставались у прежней копии в корзине. Через 30 дней плановая очистка стирала их вместе с копией, и об этом никто не узнавал.
- Требование: [Что сделать](../issues/42-crm-made-records-move.md#что-сделать)

## 2. Что считается созданным в CRM

Code: `apps/api/src/pipedrive-sync/left-records.ts:38-62` · key lines: 42, 47, 53, 57, 59
```ts
export async function leftRecords(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, LeftRecords>> {
  if (dealIds.length === 0) return new Map()
  const own = sql`r.project_id = d.project_id and r.deal_id = d.id`
  const { rows } = await sql<LeftRecords & { id: string }>`
    select d.id,
      (select count(*)::int from note r
        where ${own} and r.deleted_at is null and ${madeInCrm('note')}) as notes,
      (select count(*)::int from task r
        where ${own} and r.deleted_at is null and ${madeInCrm('task')}) as tasks,
      (select count(*)::int from file r
        where ${own} and r.deleted_at is null and ${madeInCrm('file')}) as files,
      (select count(*)::int from deal_product r
        where ${own} and ${madeInCrm('deal_product', 'deal_product_field')}) as products,
      (select count(*)::int from deal_participant r
        where ${own} and ${madeInCrm('deal_participant')}) as participants,
      (select count(*)::int from field_definition r
        where r.project_id = d.project_id and r.entity = 'deal' and d.custom ? r.code
          and ${madeInCrm('field')}) as fields
    from deal d where d.id = any(${[...dealIds]}::uuid[])
  `.execute(db)
  return new Map(rows.map(({ id, ...left }) => [id, left]))
}
```

- Что делает: одним запросом считает у сделки живые записи шести видов, у которых нет ссылки на Pipedrive.
- Почему здесь: по тикету проверка — один запрос на переехавшую сделку, а не проход по всем. То же число показывает и страница состояния.
- Без него: обычный переезд с одними записями Pipedrive открывал бы строку, или своё поле терялось бы молча.
- Требование: [Что сделать, п. 1 и 4](../issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: на полном объёме время запроса не измерялось. Участник, которого человек добавил раньше, чем он появился в Pipedrive, считается созданным в CRM.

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

## 4. Человек закрывает строку

Code: `apps/api/src/pipedrive-sync/left-records.ts:104-120` · key lines: 113, 114, 115, 118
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

## 5. Другие разделы не сдвигают время значений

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

## 6. Что сознательно не меняли

- Записи не переезжают: в зеркале их создать нельзя, а полный перенос добавил бы сложный код ради редкого случая.
- Зеркало по-прежнему не даёт восстановить копию; строку до выхода из зеркала лучше не закрывать.
- Ошибка записи одного поля по-прежнему останавливает опрос: исправление вышло не в несколько строк.
- Миграций нет.

## 7. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. На ветке bench тесты зелёные, а намеренные поломки кода они ловят. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Администратор закрыл строку, а следующий опрос снова видит, что сделка в другом проекте. Откроется ли строка?
   - Ответ: нет. Копия уже в корзине, `moved` ложно, и до `raiseLeft` дело не доходит.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:407-426`
2. Почему закрытие проверяет код проблемы, а не только проект?
   - Ответ: остальные проблемы говорят о том, что ещё не исправлено; закрытая рукой, такая исчезла бы из отчёта, хотя причина осталась.
   - Строки: `apps/api/src/pipedrive-sync/left-records.ts:104-120`
3. Человек очистил поле, потом синхронизация записала файл этой сделки. Почему значение не вернётся?
   - Ответ: раздел файлов и товаров время строки не двигает, и очистка остаётся позже значения.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:1038-1081`
