# Code story — crm-history 05: Откат изменений ключа API за период

Kind: pr · Epic: crm-history · Ticket: 05 · PR: - · Language: ru

## 1. Что было не так

Движок отката (тикет 03) уже умел выбирать операции ключа API за период и считать по ним предпросмотр. Но маршрутов для этого не было. В реестре отката не было заметок, файлов и строк товаров, а созданную ключом сделку не защищала заметка, которую к ней добавил человек. Слияния, сделанные ключом, отчёт отдельно не показывал. Тикет добавляет маршруты предпросмотра и запуска для администратора, недостающие части реестра и раздел слияний в отчёте.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)

## 2. Маршрут запуска: только по сессии, цель — ключ и период

Code: `apps/api/src/api-keys/routes.ts:352-363` · key lines: 355, 359
```ts
    .post('/:id/undo', async (c) => {
      const period = readPeriod(await readBody(c))
      if (!period) return invalidPeriod(c)
      const result = await startKeyUndo(
        c.get('db'),
        undo,
        {
          actorId: userOf(c),
          target: { apiKeyId: c.req.param('id'), ...period },
          ip: c.get('clientIp'),
        },
        enqueue,
```
- Что делает: читает тело `{ from, to }` (лишние поля и неверное время дают 400 `INVALID_PERIOD`) и передаёт движку цель `{ apiKeyId, from, to }` от имени пользователя по сессии. Права проверяет движок: ключ ищется под RLS проекта, поэтому ключ чужого проекта и id источника регистраций дают 404, а не-администратор — 403 `UNDO_FORBIDDEN`. Ключ API отсекается раньше, 403 `API_KEY_NOT_ALLOWED`: у маршрута нет отметки `apiKeyRoute`.
- Почему здесь: тикет называет `apps/api/src/api-keys/routes.ts`. Подключение — в `apps/api/src/app.ts` рядом с `/v1/history`: маршрутам нужны реестр отката и очередь `bulk.enqueue`, а у `v1Routes`, где монтируются остальные маршруты ключей, их нет.
- Без него: администратор не мог бы запустить откат ключа: движок умел это, но его никто не вызывал.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: отозванный ключ выбирается — это проверено. Проверку прав на запуск делает движок; маршрут её не дублирует.

## 3. Заметка и файл: право — по записи, к которой они прикреплены

Code: `apps/api/src/history/key-undo/parts.ts:112-126` · key lines: 118, 124
```ts
    async inScope(trx, ids, ctx, purpose) {
      if (ids.length === 0) return new Set()
      const rows = await attachedRows(trx, table, ids)
      const allowed = new Set<string>()
      for (const type of ENTITY_TYPES) {
        const own = rows.filter((r) => r.parent?.type === type)
        const parents = await parentScope(trx, type, own, ctx, purpose)
        for (const row of own) if (row.parent && parents.has(row.parent.id)) allowed.add(row.id)
      }
      return allowed
    },
    async trash(trx, id, ctx) {
      if (!(await trashAttached(trx, table, id, ctx.actorId))) throw new UndoRefusal(notFound)
    },
  }
```
- Что делает: право убрать заметку или файл — то же, что у основы их записи (сделки, контакта, организации) для той же цели. Для корзины это «удалять» в охвате изменения, как удаление чужой заметки. В корзину кладёт функция тикета 02 `trashAttached` от имени того, кто откатывает.
- Почему здесь: тикет требует отправлять созданные ключом заметки и файлы в корзину тикета 02 (пункт 13). Право по записи — «решено без владельца, подтвердить», записано в «Результат» тикета.
- Без него: заметки и файлы ключа шли бы в отчёт как `NOT_UNDOABLE`: в реестре не было их вида.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: отказ по правам проверен двумя путями. На плане движка — для менеджера: у него нет права «удалять» сделки, а охват — только свои. Через фоновую задачу — когда у откатывающего после запуска отняли роль администратора. Заметка, файл и строка товаров в обоих случаях остаются с причиной `NO_PERMISSION`.

## 4. Строка товаров: удаление как руками и защита правкой человека

Code: `apps/api/src/history/key-undo/parts.ts:209-226` · key lines: 221, 225
```ts
  async inScope(trx, ids, ctx) {
    // Строку меняют с правом «сделки: изменять» в охвате сделки — и добавить, и удалить
    // (deals/lines.ts): для обеих целей право на сделку `revert`.
    if (ids.length === 0) return new Set()
    const rows = await lineRows(trx, ids).execute()
    const inScope = DEAL_UNDO_BASE.inScope as UndoEntityHandler['inScope']
    const deals = await inScope(trx, [...new Set(rows.map((r) => r.deal_id))], ctx, 'revert')
    return new Set(rows.filter((r) => deals.has(r.deal_id)).map((r) => r.id))
  },
  async trash(trx, id, ctx) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    if (!line) throw new UndoRefusal('LINE_NOT_FOUND')
    refused(await removeLine(dealContext(trx, ctx), line.deal_id, id))
  },
  async humanEditAfter(trx, id, since) {
    const line = await lineRows(trx, [id]).executeTakeFirst()
    return line ? humanLinesEdit(trx, line.deal_id, since) : null
  },
```
- Что делает: удаляет строку функцией маршрута `removeLine`, поэтому история `products` сделки пишется от имени того, кто откатывает. Строку защищает строка истории `products` её сделки, которую после создания строки записал человек.
- Почему здесь: тикет говорит, что строки товаров удаляются, а правило «после руками менял человек — не трогаем» действует и для них. Признак правки — «решено без владельца, подтвердить».
- Без него: строка товаров ключа оставалась бы после отката, а строку, которую потом менял человек, нечем было бы защитить.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: ключ пока не создаёт строки товаров. Тесты работают на подготовленных строках `history_operation_created`.

## 5. Созданную ключом сделку защищают заметка и файл человека

Code: `apps/api/src/history/key-undo/parts.ts:236-252` · key lines: 241, 245, 247
```ts
  async humanEditAfter(trx, id) {
    const { rows } = await sql<{ at: Date; actor_id: string }>`
      select a.created_at as at, a.author_id as actor_id
      from (
        select 'note' as kind, id, created_at, author_id from note
          where deal_id = ${id} and author_id is not null
        union all
        select 'file' as kind, id, created_at, author_id from file where deal_id = ${id}
      ) a
      where not exists (
        select 1 from history_operation_created h
        where h.entity_type = a.kind and h.entity_id = a.id
      )
      order by a.created_at desc
      limit 1
    `.execute(trx)
    const row = rows[0]
```
- Что делает: находит самую позднюю заметку или файл сделки от пользователя, кроме созданных операциями. Движок сравнивает эту правку со строками истории сделки и оставляет сделку с причиной `CHANGED_AFTER_CREATE`.
- Почему здесь: в тикете сказано: «для сделки — ещё заметка, файл или строка товаров, добавленные им». Строки товаров уже пишут историю `products` сделки, а её движок смотрит сам. Отсечки по времени нет: вложение к сделке может появиться только после её создания.
- Без него: сделка ключа, к которой менеджер добавил заметку, ушла бы в корзину вместе со своей заметкой.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: правка заметки человеком у заметки ключа не ищется. Менять заметку может только её автор, а кто правил заметку, нигде не хранится. Записано в «Результат» тикета.

## 6. Раздел слияний: слияния операций ключа

Code: `apps/api/src/history/key-undo/key-undo.ts:69-88` · key lines: 80, 82, 83, 84
```ts
export async function keyMerges(
  trx: Transaction<Database>,
  operationIds: readonly string[],
): Promise<PlannedItem[]> {
  if (operationIds.length === 0) return []
  const { rows } = await sql<{ id: string; survivor_id: string }>`
    select m.id, m.survivor_id
    from merge_record m
    where m.parent_id is null and exists (
      select 1
      from change_log c
      join history_operation o on o.id = c.operation_id
      where c.operation_id = any(${[...operationIds]}::uuid[])
        and c.entity_type = m.entity_type and c.entity_id = m.merged_id
        and c.field = 'mergedIntoId' and c.after #>> '{}' = m.survivor_id::text
        and m.merged_at >= o.started_at
        and m.merged_at <= coalesce(c.recorded_at, c.occurred_at)
    )
    order by m.merged_at, m.id
  `.execute(trx)
```
- Что делает: находит слияния верхнего уровня, у которых строку истории `mergedIntoId` слитой записи записала одна из откатываемых операций. Время слияния лежит между началом этой операции и этой строкой истории. Каждое такое слияние становится строкой отчёта вида `merge`: id слияния (ссылка на `POST /v1/merges/:id/undo`), причина `MERGED`, оставшаяся запись.
- Почему здесь: тикет требует, чтобы слияния ключа за период не разъединялись, а попадали в отчёт отдельным разделом (пункт 12). `merge_record.merged_by` — только пользователь, поэтому связь с ключом идёт через операцию истории. Сравнения по времени нужны потому, что `merged_at` — `clock_timestamp()`, а не начало транзакции.
- Без него: отчёт не говорил бы, какие слияния ключа нужно откатить отдельно.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: ключу слияние пока закрыто, поэтому тест работает на подготовленном слиянии в операции ключа. Тест проверяет, что слияния человека, другого ключа и раньше откаченное слияние той же пары в раздел не попадают.

## 7. Движок пишет раздел до журнала

Code: `apps/api/src/history/undo/engine.ts:670-673` · key lines: 671, 672
```ts
  await sql`select history_undo_begin()`.execute(trx)
  const sectionItems = sections ? await sections(trx, operationIds) : []
  await writeItems(trx, ctx.projectId, undoId, sectionItems)
  const marked = await trx
```
- Что делает: при запуске движок получает строки раздела по операциям, которые он сам заблокировал и пометил, и пишет их в отчёт до записи `history.undo_started`. В журнал идёт их число (`sections`).
- Почему здесь: ранний обзор потребовал, чтобы журнал запуска совпадал с ответом и чтобы операции периода не выбирались вторым, незаблокированным запросом. Правка движка вне trail тикета, путь дописан в «Where in code».
- Без него: раздел пришлось бы писать после `startUndo` отдельным запросом. Новая операция ключа могла бы попасть между ними, а журнал расходился бы с ответом.
- Требование: [Что сделать](../issues/05-api-key-period-undo.md#что-сделать)
- Риски и пробелы test-ов: предпросмотр раздел не показывает, потому что раздел не входит в числа.

## 8. Раздел слияний не входит в числа

Code: `apps/api/src/history/undo/report.ts:19-31` · key lines: 24, 31
```ts
/**
 * Вид записи строк раздела слияний отчёта (откат ключа за период, тикет 05): id — слияние
 * (`merge_record.id`). Отдельный раздел, а не записи отката: в числа не входит (решено без
 * владельца — подтвердить).
 */
export const MERGE_SECTION_ENTITY = 'merge'

/** Числа по строкам отчёта (одной функцией — предпросмотр и итог считаются одинаково). */
export function countItems(items: readonly UndoReportItem[]): UndoCounts {
  const counts = emptyUndoCounts()
  const records = new Map<string, boolean>()
  for (const item of items) {
    if (item.entityType === MERGE_SECTION_ENTITY) continue
```
- Что делает: строки раздела слияний не входят в числа предпросмотра и итога. Так же их не считает `reportCounts` в `apps/api/src/history/routes.ts`.
- Почему здесь: решение оркестратора («решено без владельца — подтвердить»). Одно слияние не должно давать два пропуска `MERGED`: слитая запись и так пропущена с этой причиной.
- Без него: итог в журнале `history.undone` и в событии `operation.undone` разошёлся бы с предпросмотром.
- Требование: [Результат](../issues/05-api-key-period-undo.md#результат)
- Риски и пробелы test-ов: тест сравнивает числа предпросмотра, ответа запуска, отчёта и обоих записей журнала.

## 9. Предел объёма: подсчёт до плана и блокировок

Code: `apps/api/src/history/undo/engine.ts:232-243` · key lines: 235, 238, 239, 243
```ts
  if (maxOperations !== undefined) {
    // Дешёвый подсчёт до блокировок и плана: слишком большой период не держит строки и не
    // строит план в запросе.
    const { operations } = await period
      .select(sql<number>`count(*)::int`.as('operations'))
      .executeTakeFirstOrThrow()
    if (operations > maxOperations) {
      return { ...fail(409, 'UNDO_TOO_LARGE'), details: { limit: maxOperations, operations } }
    }
  }
  const query = period.select('id').orderBy('started_at')
  const ops = await (lock ? query.forUpdate() : query).execute()
```
- Что делает: для цели «ключ за период» считает операции периода одним `count` с теми же условиями, что у выбора. Если их больше предела, возвращает 409 `UNDO_TOO_LARGE` с `details.limit` и `details.operations`. Операции при этом не блокируются, план не строится. Предел — `KEY_UNDO_MAX_OPERATIONS` (10 000). Его передают обёртки `previewKeyUndo` и `startKeyUndo`, и они же ставят на свою транзакцию `statement_timeout` 30 секунд.
- Почему здесь: решение оркестратора после проверки линзой безопасности (`security`). План строится синхронно в HTTP-запросе, а ключ с лимитом 600 запросов в минуту за 30 дней даёт миллионы операций. Решение записано в «Результат» тикета как «решено без владельца — подтвердить».
- Без него: один запрос предпросмотра мог бы надолго занять соединение с базой и заблокировать строки всех операций ключа.
- Требование: [Результат](../issues/05-api-key-period-undo.md#результат)
- Риски и пробелы test-ов: тест подменяет предел через `createApp({ keyUndoMaxOperations })`. С пределом 2 при трёх операциях — 409, ничего не создано и не помечено; с пределом 3 откат идёт. Подсчёт идёт без блокировки, поэтому операция, закончившаяся между подсчётом и блокировкой, может превысить предел на единицы.

## 10. Что сознательно не меняли

Поля, для которых в реестре нет обработчика (название, сумма, поля контактов и организаций), откат ключа не возвращает: в отчёте они «не відкочується». Trail тикета их не называет; решение записано в «Результат». Правки и удаления заметок ключом не откатываются (решение спецификации). Тексты экрана ключей — тикет 09.

## 11. Как проверено

`pnpm verify` — exit 0: 1518 тестов в 114 файлах на настоящем PostgreSQL, из них 13 в `apps/api/src/history/key-undo/key-undo.test.ts`. `gate fast` — exit 0. Все семнадцать мутантов красные. Первый раунд, девять мутантов: слияния без фильтра по операциям и без нижней границы времени; раздел слияний в числах `countItems` и `reportCounts`; без записи раздела в движке; без правок человеком у сделки и у строки товаров; без проверки лишних полей тела; без отказа при неудаче «в корзину». Доработка, восемь мутантов: `inScope` заметки, файла и строки товаров пропускает все id; без ветки файла человека; без предела и с границей `>=`; без `details` в ответе; без `statement_timeout`; без передачи предела из `createApp`.

## Проверить себя

1. Почему строки раздела слияний пишет движок при запуске, а не обёртка после `startUndo`?
   - Ответ: движок берёт операции, которые он уже заблокировал и пометил `undone_by`, и пишет раздел до журнала. Поэтому журнал запуска совпадает с ответом, а новая операция ключа не попадёт в раздел, минуя откат.
   - Строки: `apps/api/src/history/undo/engine.ts:670-673`
2. Почему слияние связывается с ключом через строку истории `mergedIntoId`, а не через `merge_record.merged_by`?
   - Ответ: `merged_by` — всегда пользователь. Ключ виден только по операции истории, которая записала строку слитой записи; границы по времени отделяют это слияние от прежних слияний той же пары.
   - Строки: `apps/api/src/history/key-undo/key-undo.ts:69-88`
3. Почему заметку к сделке ключа проверяют без отсечки по времени?
   - Ответ: к сделке, которую создал ключ, заметка могла появиться только после создания. Транзакция заметки могла начаться раньше, и её `created_at` оказался бы раньше создания сделки; с отсечкой сделка ушла бы в корзину по ошибке.
   - Строки: `apps/api/src/history/key-undo/parts.ts:236-252`
4. Почему предел проверяется отдельным `count`, а не по числу строк, которые вернул выбор с блокировкой?
   - Ответ: выбор с `FOR UPDATE` уже заблокировал бы все операции периода и загрузил их id. Подсчёт до него отказывает, ничего не держа.
   - Строки: `apps/api/src/history/undo/engine.ts:232-243`
