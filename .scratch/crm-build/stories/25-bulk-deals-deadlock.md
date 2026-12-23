# Code story — crm-build 25: Массовая операция над сделками теряет записи при взаимной блокировке

Kind: pr · Epic: crm-build · Ticket: 25 · PR: - · Language: ru

## 1. Что было не так

Порция массовой операции блокировала сделки по одной, в порядке списка: новые первыми. Задача `field-index`, которая строит копию значений поля «часто фильтруют», блокирует сделки проекта одной командой по порядку id. Стороны ждали друг друга, база снимала одну из них. Порция считала это отказом записи и бралась за следующую, которую держала та же задача: так архивация 20 сделок потеряла 15.
- Требование: [Что сделать](../issues/25-bulk-deals-deadlock.md#что-сделать)

## 2. Все сделки порции — сразу и по id

Code: `apps/api/src/deals/bulk.ts:94-113` · key lines: 109, 110
```ts
async function writable(
  trx: Transaction<Database>,
  ids: readonly string[],
  ctx: BulkContext,
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await trx
    .selectFrom('deal')
    .select('id')
    .where('id', 'in', [...ids])
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)
    .where(
      dealInScope(sql.ref('deal.owner_id'), ctx.access.permissions.scopes.deals.write, ctx.viewer),
    )
    .orderBy('id')
    .forUpdate()
    .execute()
  return new Set(rows.map((row) => row.id))
}
```
- Что делает: вместе с проверкой прав блокирует все сделки порции до первой записи, по порядку id. Если сделку в это время меняли, база проверит условия заново на новой строке.
- Почему здесь: файл назван в тикете, а порядок «по id» — общий в проекте, его же держит `field-index`. Проверка прав идёт раньше первой записи, отдельный запрос не нужен.
- Без него: порция возьмёт новую сделку, `field-index` — старые, и дальше они ждут друг друга.
- Требование: [Что сделать, п. 2](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: сделку, удалённую во время ожидания, журнал назовёт «поза вашим охопленням», а не «угоди вже немає»; теста на это нет.

## 3. Взаимная блокировка — не отказ записи

Code: `apps/api/src/bulk/runner.ts:292-297` · key lines: 294, 296
```ts
        await action.apply(trx, id, ctx)
      } catch (error) {
        if (isConcurrencyFailure(error)) {
          console.error(`массовая операция ${job.id}: запись ${id}, порция откатывается`, error)
          throw error
        }
```
- Что делает: взаимную блокировку и ошибку сериализации пробрасывает дальше. Транзакция порции откатывается вся, задача падает, и очередь запускает её снова с той же записи.
- Почему здесь: файл назван в тикете. Изменения, история, события и счётчик порции лежат в одной транзакции, поэтому после отката повтор ничего не удвоит.
- Без него: любой конфликт, который порядок блокировок не покрыл, снова стал бы строкой «з помилкою» у исправной сделки.
- Требование: [Что сделать, п. 3](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: первая пауза очереди — 30–60 секунд, а все пять повторов занимают 15–31 минуту; всё это время окно показывает «идёт». Предел в 5 повторов — на всю операцию. Отмена операций пробрасывает ту же ошибку в `history/undo/engine.ts` и `history/undo/action.ts`.

## 4. Повторы кончились — причина видна

Code: `apps/api/src/jobs/jobs.ts:370-385` · key lines: 370, 377, 378
```ts
  const bulkDeadWork = { ...polling, includeMetadata: true as const }
  await boss.work<BulkJobMessage, void, typeof bulkDeadWork>(
    QUEUES.bulkDead,
    bulkDeadWork,
    async (batch) => {
      for (const job of batch) {
        // Ошибка последней попытки — в копии задачи: помешала ли одновременная транзакция.
        const failure = isConcurrencyFailure(job.sourceOutput)
          ? 'RECORDS_BUSY'
          : 'PROCESSING_FAILED'
        await withProject(options.db, job.data.projectId, (trx) =>
          failBulkJob(trx, job.data.bulkJobId, failure),
        )
      }
    },
  )
```
- Что делает: смотрит ошибку последней попытки, которую очередь сохранила в копии задачи. Помешала другая транзакция — ставит причину `RECORDS_BUSY`, и окно говорит «записи саме змінював хтось інший, спробуйте ще раз».
- Почему здесь: файл назван в тикете; операцию, исчерпавшую повторы, останавливает именно этот обработчик.
- Без него: человек видел бы `PROCESSING_FAILED`, как при любом сбое, и не знал бы, что достаточно запустить действие снова.
- Требование: [Что сделать, п. 3](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: текст проверен в окне массового действия; в окнах передачи сделок и отмены та же строка своего теста не имеет.

## 5. Массовые действия с задачами

Code: `apps/api/src/tasks/bulk.ts:89-99` · key lines: 94, 96, 97
```ts
export async function bulkTasks(
  ctx: TaskContext,
  input: BulkTasksInput,
): Promise<Result<BulkTasksResponse>> {
  try {
    return await inSavepoint(ctx.db, () => changeTasks(ctx, input))
  } catch (error) {
    if (!isConcurrencyFailure(error)) throw error
    return changeTasks(ctx, input)
  }
}
```
- Что делает: выполняет действие в точке сохранения; после взаимной блокировки откатывается к ней и пробует ещё раз.
- Почему здесь: файл назван в тикете. Это один запрос без очереди, поэтому повторить его может только он сам — так же, как смена ответственного сделки.
- Без него: запрос отвечал бы ошибкой 500, хотя вторая попытка проходит.
- Требование: [Что сделать, п. 4](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: попытка одна; вторая взаимная блокировка подряд — по-прежнему 500, но ни одна задача не изменится.

## 6. Отмена: сделки строк товаров, заметок и файлов

Code: `apps/api/src/history/undo/action.ts:235-245` · key lines: 240, 241, 242, 244
```ts
async function portionDeals(trx: Transaction<Database>, keys: readonly string[]) {
  const refs = keys.map(parseRecordKey).filter((ref) => ref !== null)
  const idsOf = (type: string) =>
    refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)
  const { rows } = await sql<{ id: string }>`
    select deal_id as id from deal_product where id = any(${idsOf('deal_product')}::uuid[])
    union select deal_id from note where id = any(${idsOf('note')}::uuid[]) and deal_id is not null
    union select deal_id from file where id = any(${idsOf('file')}::uuid[]) and deal_id is not null
  `.execute(trx)
  return [...new Set([...idsOf('deal'), ...rows.map((row) => row.id)])]
}
```
- Что делает: собирает все сделки порции отмены — сами записи и сделки вложений; `lockReturningTasks` блокирует их одним списком по id, а перед ними — их основные контакты.
- Почему здесь: файл назван в замечании проверки; `inScope` — единственное место, где порция видна целиком до первой записи.
- Без него: отмена ключа, добавившего товары в две сделки, брала бы их в порядке id строк и сцеплялась бы с `field-index` или другой порцией.
- Требование: [Что сделать, п. 4](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: контакты и организации, к которым прикреплены заметки и файлы, по-прежнему берутся по одной.

## 7. field-index: дождаться прежних записей

Code: `apps/api/src/jobs/field-index.ts:53-61` · key lines: 59
```ts
  const field = await withProject(db, projectId, (trx) =>
    trx
      .selectFrom('field_definition')
      .select(['entity', 'code', 'index_token'])
      .where('id', '=', fieldId)
      .where('index_state', '=', 'building')
      .forUpdate()
      .executeTakeFirst(),
  )
```
- Что делает: до первой порции один раз ждёт запросы, которые уже пишут значение этого поля. Сделок в этот момент задача не держит, поэтому сцепиться не может.
- Почему здесь: раньше их ждал `FOR UPDATE` самой порции; фрагмент 8 его ослабил, и ожидание перенесено сюда.
- Без него: сделка, создание которой началось до отметки поля, не попала бы в копию, и фильтр её не нашёл бы.
- Требование: [Что сделать, п. 2](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: нет известных; случай покрыт своим тестом.

## 8. field-index: не мешать правке поля

Code: `apps/api/src/jobs/field-index.ts:73-80` · key lines: 79
```ts
          const current = await trx
            .selectFrom('field_definition')
            .select(['code'])
            .where('id', '=', fieldId)
            .where('index_state', '=', 'building')
            .where('index_token', '=', token)
            .forNoKeyUpdate()
            .executeTakeFirst()
```
- Что делает: держит строку поля так, что настройки поля ждут порцию, а запись значений — нет.
- Почему здесь: файл назван в замечании проверки; вторая сторона конфликта — эта блокировка.
- Без него: правка держит сделку и ждёт поле, порция держит поле и ждёт сделку; человек получает 500.
- Требование: [Что сделать, п. 2](../issues/25-bulk-deals-deadlock.md#что-сделать)
- Риски и пробелы test-ов: самое первое значение поля меняет саму его строку (`first_value_at`) и сцепиться ещё может.

## 9. Что сознательно не меняли

- Сквозная проверка: ни время, ни число повторов в ней не увеличены.
- Код слияний и списка задач: в нём идут соседние тикеты.

## 10. Как проверено

- `pnpm vitest run apps/api/src/deals/bulk-locks.test.ts --maxWorkers 1` exit 0: 17 тестов. До правок красными были 15: 9 на коде до тикета, 6 — на коде до замечаний проверки. Тест о сделке, созданной до отметки поля, краснеет, если в `field-index` сделать только замену блокировки.
- `pnpm vitest run apps/api/src/bulk/bulk.test.ts --maxWorkers 1` exit 0: повтор порции и исчерпанные повторы.
- `pnpm vitest run apps/api/src/tasks/bulk.test.ts --maxWorkers 1` exit 0: вторая попытка массовых действий с задачами.
- `pnpm vitest run apps/api/src/history/key-undo/fields.test.ts --maxWorkers 1` exit 0: отказ базы при отмене; пример отказа теперь `23514`.
- По одному прогону, exit 0: `history/key-undo/key-undo.test.ts`, `history/undo/undo.test.ts`, `history/bulk-undo/bulk-undo.test.ts`, `deals/transfer-tasks.test.ts`, `filters/custom-fields.test.ts`.
- Мутанты и серии прогонов не делались: компьютер был перегружен.

## Проверить себя

1. Почему одной общей очерёдности блокировок мало и нужен ещё повтор порции?
   - Ответ: порядок по id убирает конфликт на сделках, но запись трогает и другое; любой оставшийся конфликт иначе снова стал бы отказом исправной записи.
   - Строки: `apps/api/src/bulk/runner.ts:292-297`
2. Почему повтор порции не удваивает историю и события?
   - Ответ: ошибка пробрасывается, и транзакция порции откатывается целиком, вместе с уже изменёнными записями и счётчиком.
   - Строки: `apps/api/src/bulk/runner.ts:292-297`
3. Почему задачи повторяются внутри запроса, а сделки — очередью?
   - Ответ: действие с задачами идёт одним запросом без фоновой задачи, и повторить его больше некому.
   - Строки: `apps/api/src/tasks/bulk.ts:89-99`

## 11. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-build/25, узкий круг, проверена голова 6753ea5b (линза правильности). CI зелёный.
> - Порция отмены блокирует сделки записей, строк товаров, заметок и файлов одним списком по id до первой записи; проба рядом с `field-index` прошла без 40P01.
> - Контакты берутся до сделок; `field-index` не теряет значений при параллельных правках и после обрыва.
> - Порция, прерванная блокировкой, повторяется целиком без двойной обработки; когда повторы кончились, причина видна человеку.
>
> Проверено: bulk-locks (17), пробы (6) — 0.
>
> CI: прогон 51351149828 на 32cce473 — зелёный.
>
> Could not verify: имя второй транзакции в упавшем запуске CI (вывод по рисунку журнала); настоящее слияние контактов рядом с отменой.
> Consider: none
> Noted: `apps/api/src/history/undo/action.ts:132` [low] — контакты порции берутся двумя списками, встреча со слиянием контактов кончается повтором; `apps/api/src/jobs/field-index.ts:79` [low] — самое первое значение своего поля рядом с фоновой задачей ещё может дать 500. Оба записаны в тикете. Пять повторов занимают 15–31 минуту.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 54986 (узкий круг)

Code: `apps/api/src/history/undo/action.ts:132-132` · key lines: 132

```ts
      await lockContacts(trx, ids)
```

Code: `apps/api/src/jobs/field-index.ts:79-79` · key lines: 79

```ts
            .forNoKeyUpdate()
```
