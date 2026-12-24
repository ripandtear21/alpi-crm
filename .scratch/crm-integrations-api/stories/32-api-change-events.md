# Code story — crm-integrations-api 32: События об изменении записей для внешних сервисов

Kind: pr · Epic: crm-integrations-api · Ticket: 32 · PR: - · Language: ru

## 1. Что было не так

CRM сообщала внешним сервисам о новой сделке, этапе и выигрыше. О правке суммы или телефона, о новой организации, заметке, файле и удалении она молчала: сервису оставалось опрашивать CRM.

Правят записи десятком путей: карточка, ключ API, заявки, массовые действия, слияние, отмена. Добавлять событие в каждый — значит где-нибудь забыть или послать два.
- Требование: [Что сделать](../issues/32-api-change-events.md#что-сделать)

## 2. События выводятся из истории изменений

Code: `apps/api/src/change-log/record.ts:161-164` · key lines: 163
```ts
    .returning('id')
    .executeTakeFirstOrThrow()
  collectChanges(author, entity, changes, logId)
}
```

- Что делает: функция, которая пишет историю, запоминает те же изменения для событий. Отдельно событие «изменилось» никто не зовёт.
- Почему здесь: тикет называет `change-log/record.ts` — «список изменённых полей уже есть здесь». Через неё идёт каждая правка сделки, контакта, организации и текста заметки.
- Без него: новый способ править запись молчал бы, пока о событии не вспомнят.
- Требование: [Что сделать, п. 1 и 4](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: кто пишет в базу мимо истории, тот и событий не даёт. Так задумано для Pipedrive, но так же молчат удаление метки из справочника, смена типа своего поля и его окончательное удаление: описание API советует перечитывать справочники.

## 3. Изменения копятся до конца транзакции

Code: `apps/api/src/events/record-events.ts:95-112` · key lines: 105, 110
```ts
export function collectChanges(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  changes: readonly FieldChange[],
  logId: string,
): void {
  if (!isRecord(entity.type)) return
  if (!author.actorId && !author.actorApiKeyId && !author.actorIntakeSourceId) return
  const { db } = author
  const { records } = pendingEvents(db)
  if (records.size === 0) beforeCommit(db, () => emitRecordEvents(db))
  const id = entity.id.toLowerCase()
  const key = `${entity.type}:${id}`
  const record: EditedRecord = records.get(key) ?? { entity: entity.type, id, author, edits: [] }
  record.author = author
  record.edits.push({ logId, changes })
  records.set(key, record)
}
```

- Что делает: складывает правки одной записи вместе и просит написать события перед фиксацией. Правка без автора — очистка корзины по сроку — не запоминается.
- Почему здесь: одна форма правит запись несколькими вызовами: свои поля пишет отдельная функция.
- Без него: форма с полем «Маржа» и суммой дала бы два события вместо одного.
- Требование: [Что сделать, п. 3 и 5](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: автор события — автор последней правки. Отдельного теста на двух авторов в одной транзакции нет.

## 4. Последнее действие перед фиксацией

Code: `packages/db/src/project.ts:115-123` · key lines: 120
```ts
    result = await db.transaction().execute(async (trx) => {
      pendingOf.set(trx, actions)
      await sql`select set_config('app.project_id', ${projectId}, true)`.execute(trx)
      const value = await fn(trx)
      // Действие может добавить следующее: обход дойдёт и до него.
      for (const action of actions.committing) await action()
      committing = true
      return value
    })
```

- Что делает: после основной работы, но в той же транзакции, выполняет отложенное. Его сбой откатывает и саму правку.
- Почему здесь: транзакцию проекта открывает только эта функция. Отложенные действия «после фиксации» и «после отката» в ней уже были.
- Без него: событие пришлось бы писать после фиксации, и сбой между ними терял бы его навсегда.
- Требование: [Что сделать, п. 7](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: пока пишутся события, строки остаются заблокированными. Насколько дольше — в замере тикета.

## 5. Что откатилось, того не было

Code: `apps/api/src/events/record-events.ts:171-176` · key lines: 173
```ts
  const alive = new Set(rows.map((row) => row.id))
  return all.flatMap((record) => {
    const net = netChanges(record.edits.filter(({ logId }) => alive.has(logId)))
    return net.size > 0 ? [{ ...record, net }] : []
  })
}
```

- Что делает: оставляет только правки, чья строка истории ещё в базе. Массовое действие откатывает отдельную сделку к точке сохранения, не бросая остальные.
- Почему здесь: память процесса об откате точки сохранения не знает, а база знает.
- Без него: сервис получил бы событие о правке, которой нет.
- Требование: [Что сделать, п. 3](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: это один запрос по первичному ключу на порцию, а не на сделку.

## 6. Поле, которое вернулось, не изменилось

Code: `apps/api/src/events/record-events.ts:48-62` · key lines: 53, 59
```ts
export function netChanges(edits: readonly Pick<RecordEdit, 'changes'>[]): NetChanges {
  const net: NetChanges = new Map()
  for (const { changes } of edits) {
    for (const { field, before, after } of changes) {
      net.set(field, {
        before: net.has(field) ? net.get(field)?.before : (before ?? null),
        after: after ?? null,
      })
    }
  }
  for (const [field, { before, after }] of net) {
    if (JSON.stringify(before) === JSON.stringify(after)) net.delete(field)
  }
  return net
}
```

- Что делает: сводит правки поля к первому «было» и последнему «стало». Одинаковые отбрасывает.
- Почему здесь: `events/` назван в тикете.
- Без него: правка туда и обратно в одном действии звала бы сервис впустую.
- Требование: [Что сделать, п. 5](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: сравнение — по тексту JSON. Тот же набор в другом порядке считается изменением, как и в истории.

## 7. Одно событие на запись

Code: `apps/api/src/events/record-events.ts:131-142` · key lines: 136, 138
```ts
  for (const { net, ...record } of edited) {
    const { author, entity, id } = record
    // Корзину заметки пишет trash/attached.ts: откат кладёт туда и без строки истории.
    const trash = entity === 'note' ? undefined : net.get('deletedAt')
    if (trash && (trash.before === null || trash.after === null)) {
      const type = `${entity}.${trash.before === null ? 'trashed' : 'restored'}` as EventType
      events.push({ author, type, facts: { [`${entity}_id`]: id } })
    } else if (!covered.has(id)) {
      const fields = changedFields(entity, net)
      if (fields.names.length + fields.codes.length > 0) updated.push({ ...record, ...fields })
    }
  }
```

- Что делает: удаление в корзину и возврат важнее правки полей. Запись, о которой эта же транзакция уже сообщила («создана», «слита»), второго события не получает.
- Почему здесь: только в конце транзакции видно, какие события уже написаны.
- Без него: слияние сделок давало бы `deal.merged` и рядом `deal.updated` об оставшейся.
- Требование: [Что сделать, п. 3 и 4](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: у заметки корзина и возврат пишутся отдельно — отмена убирает её без строки истории. Их показывают шаги 9 и 10.

## 8. Имена полей — без значений

Code: `apps/api/src/events/record-events.ts:75-88` · key lines: 76, 83
```ts
export function changedFields(entity: RecordEntity, net: NetChanges): FieldNames {
  const skipped = new Set(entity === 'deal' && net.has('status') ? STATUS_FIELDS : [])
  // Появление отметки «возможный дубль» — contact.possible_duplicate; снятие — изменение поля.
  if (net.get('possibleDuplicate')?.after === true) skipped.add('possibleDuplicate')
  const changed = [...net.keys()].filter((field) => !skipped.has(field))
  const names = new Set(changed.map((field) => API_NAMES[field] ?? field))
  const known: readonly string[] = CHANGED_FIELDS[`${entity}_fields`]
  return {
    names: known.filter((name) => names.has(name)),
    codes: changed.flatMap((field) =>
      field.startsWith(CUSTOM) ? [field.slice(CUSTOM.length)] : [],
    ),
  }
}
```

- Что делает: берёт из истории только названия полей и только из закрытого списка. Своё поле превращается в id. Дата и причина рядом со сменой итога не повторяются.
- Почему здесь: `packages/shared/src/events/index.ts` и `events/` названы в тикете; список имён лежит рядом с каталогом событий.
- Без него: телефон или сумма могли бы уйти наружу — история хранит «было» и «стало» целиком.
- Требование: [Что сделать, п. 2 и 3](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: неизвестное поле молча пропускается. Поэтому тест сверяет список со всеми полями истории.

## 9. Удаление заметки и файла

Code: `apps/api/src/trash/attached.ts:42-45` · key lines: 44
```ts
  if (author.actorId || author.actorApiKeyId) {
    const by = { ...author, db, projectId: row.project_id }
    await emitAttachedEvent(by, `${type}.trashed`, id.toLowerCase(), row)
  }
```

- Что делает: сообщает об удалении там, где заметка или файл уходит в корзину, — от имени того, кто удалил.
- Почему здесь: `trash/` назван в тикете. Этой функцией пользуются карточка, ключ и отмена.
- Без него: отмена изменений ключа убирала бы его заметки молча.
- Требование: [Что сделать, п. 1 и 4](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: человек удаляет файл сразу, без корзины. Для сервиса это тот же `file.trashed`; его пишет `files/files.ts`.

## 10. Возврат заметки и файла

Code: `apps/api/src/trash/attached.ts:62-70` · key lines: 69
```ts
    .set(OUT_OF_TRASH)
    .where('id', '=', id)
    .where('deleted_at', 'is not', null)
    .returning(['project_id', 'deal_id', 'contact_id', 'organization_id'])
    .executeTakeFirst()
  if (!row) return
  const by = { ...author, db, projectId: row.project_id }
  await emitAttachedEvent(by, `${type}.restored`, id, row)
}
```

- Что делает: убирает отметку корзины и сообщает о возврате. Уже возвращённую запись не трогает, и второго события нет.
- Почему здесь: рядом с удалением. Раньше маршрут заметки, маршрут файла и отмена изменений ключа снимали отметку каждый сам.
- Без него: сервис, который получил `note.trashed`, считал бы возвращённую заметку удалённой.
- Требование: [Что сделать, п. 1 и 4](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: в пункте 1 этих двух событий не было, их добавила управляющая сессия.

## 11. Организацию стёрли насовсем

Code: `apps/api/src/organizations/detach.ts:12-28` · key lines: 13, 18, 21
```ts
export async function detachOrganization(author: ChangeAuthor, id: string): Promise<void> {
  for (const type of ['contact', 'deal'] as const) {
    const linked = await author.db
      .selectFrom(type)
      .select('id')
      .where('organization_id', '=', id)
      .orderBy('id')
      .forUpdate()
      .execute()
    await recordChangeOfEach(
      author,
      type,
      linked.map((row) => row.id),
      { field: 'organizationId', before: id, after: null },
    )
  }
}
```

- Что делает: до стирания пишет в историю каждого контакта и каждой сделки, что организации у них больше нет. События выводятся из этой истории.
- Почему здесь: `organizations/` назван в тикете. Функция одна для стирания вручную и для очистки по сроку; у очистки нет автора, поэтому истории она добавляет строку, а событий не шлёт.
- Без него: внешний ключ обнулил бы организацию у сделок молча. Раньше так и было: в историю попадали только контакты.
- Требование: [Что сделать, п. 1 и 5](../issues/32-api-change-events.md#что-сделать)
- Риски и пробелы test-ов: задача этой организации тоже теряет её, но `task.updated` не приходит: прежние события тикет менять запрещает.

## 12. Что сознательно не меняли

- Прежние события, их тело и порядок, подпись, повтор и предел размера.
- Прежние адреса: каждый хранит свой список типов, новые в нём не отмечены.
- Права ролей, изоляция проектов, миграции.
- Загрузка и сверка Pipedrive событий по-прежнему не дают.

## 13. Как проверено

- Lint, typecheck и все тесты выполняет CI этого PR. Локально `gate fast` не запускался: управляющая сессия запретила прогоны на машине разработчика.
- Новый файл тестов — `events/record-events.test.ts`: каждое событие и каждый путь, поиск значений записи в телах, отказ и откат, чужой проект, прежний адрес.
- Каждое массовое действие — в `deals/bulk-change.test.ts`: событие, поля, отмена.
- Поломки своих правил и замер на 10 000 сделок — на GitHub; итог — в тикете, раздел «Результат».
- Снимки экрана адресов на выдуманных данных: `evidence/32-event-types-*.png` (390 и 1440 px, обе темы, uk и ru).

## Проверить себя

1. Массовое действие меняет 100 сделок одной порцией, и одна из них отказала. Почему о ней не будет события?
   - Ответ: её правка откатилась к точке сохранения вместе со строкой истории, а события пишутся только о строках, которые остались.
   - Строки: `apps/api/src/events/record-events.ts:171-176`
2. Слияние перенесло метку на оставшуюся сделку. Почему нет `deal.updated`?
   - Ответ: о сделке в этой же транзакции уже сказало `deal.merged`.
   - Строки: `apps/api/src/events/record-events.ts:131-142`
3. В историю добавили новое поле сделки, а в каталог событий — нет. Что произойдёт?
   - Ответ: событие о нём не скажет, но тест, который сверяет списки, станет красным.
   - Строки: `apps/api/src/events/record-events.ts:75-88`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Узкие перепроверки ebc37eee и 29d99da6 (копия и допродажа дают ровно один `deal.created`): ручное стирание организации даёт историю и событие связанным сделкам, очистка по сроку событий не шлёт; удаление метки из справочника названо исключением; порядок `operation.undone` закреплён тестом; возврат заметки и файла даёт ровно одно событие без имени и текста. Все 11 намеренных поломок пойманы.
> Act on: none
> CI: прогон 51653514973 на 29d99da6 — зелёный.
>
> Could not verify: стирание организации одновременно с правкой и слиянием её сделок — прогона нет, порядок блокировок проверен чтением; время стирания организации с десятками тысяч сделок
> Consider: none
> Noted: сделку, созданную ключом, отмена не уберёт в корзину, если её организацию потом стёрли, — принятое правило «правил кто угодно»
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: not measured
