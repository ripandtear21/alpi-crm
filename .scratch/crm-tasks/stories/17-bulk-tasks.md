# Code story — crm-tasks 17: Массовый перенос срока и создание задач; остатки массовых действий

Kind: pr · Epic: crm-tasks · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

С задачами массово умели два действия: выполнить и передать. Не больше 500 штук за раз, без отмены, и одна чужая задача останавливала весь запрос. Перенести срок у многих задач было нельзя. В окне массовых действий со сделками остались недоделки: вечная загрузка, если справочник не прочитан, коды вместо названий и причин, лишние отказы отмены.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)

## 2. Задачи — на том же механизме, что сделки

Code: `apps/api/src/tasks/bulk.ts:99-122` · key lines: 107, 117, 119
```ts
function taskChange<T>({
  key,
  read,
  check,
  completing = false,
  change,
}: TaskChange<T>): BulkAction {
  return {
    authorize: (permissions) => can(permissions, 'tasks', 'edit'),
    async validate({ params, filter, ...input }): Promise<BulkProblem | null> {
      if (filter !== undefined) return 'ожидается список id задач'
      const extra = extraParam('INVALID_TASK', params, key === undefined ? [] : [key])
      if (extra) return extra
      const value = read(params)
      if (!value.ok) return problemFrom(value)
      return check ? problemFrom(await check(input, value.value)) : null
    },
    select: () => Promise.reject(new Error('массовое действие с задачами: выбор только по id')),
    inScope: (trx, ids, ctx) => writable(trx, ids, ctx, completing),
    async apply(trx, id, ctx) {
      applied(await change(contextOf(trx, ctx), id, parsedParams(read(ctx.params))))
    },
  }
}
```
- Что делает: собирает массовое действие из разбора параметров и функции карточки, которая меняет одну задачу. Порции, ход, журнал и повтор — готовые, из `bulk/runner.ts`.
- Почему здесь: пункт 2 тикета: порциями через механизм crm-deals/29. Пункт 4: право «задачи: изменять», без «массовых операций». Файл назван в тикете.
- Без него: правила срока, история и события были бы второй копией того, что делает карточка.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: параметры разбираются на каждой задаче заново. Выбор — только список id, по фильтру задачи не выбрать.

## 3. Охват проверяется на каждой порции

Code: `apps/api/src/tasks/bulk.ts:60-80` · key lines: 68, 75, 77
```ts
async function writable(
  trx: Transaction<Database>,
  ids: readonly string[],
  ctx: BulkContext,
  completing: boolean,
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const task = contextOf(trx, ctx)
  if (completing) await lockDealsOfTasks(task, ids)
  const rows = await trx
    .selectFrom('task')
    .select('id')
    .where('id', 'in', [...ids])
    .where('project_id', '=', ctx.projectId)
    .where('deleted_at', 'is', null)
    .where(taskWritePredicate(task))
    .orderBy('id')
    .forUpdate()
    .execute()
  return new Set(rows.map((row) => row.id))
}
```
- Что делает: из порции оставляет задачи, которые инициатор может менять сейчас, и блокирует их. Остальные попадают в журнал с кодом `OUT_OF_SCOPE`.
- Почему здесь: пункт 4 тикета. Перед «виконано» сначала блокируются сделки этих задач, потому что оно меняет и время обновления сделки.
- Без него: человек изменил бы чужие задачи, а две операции навстречу друг другу могли бы взаимно заблокироваться.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: раньше одна чужая задача давала отказ всему запросу, теперь остальные меняются. Это решение исполнителя.

## 4. Сдвиг срока

Code: `apps/api/src/tasks/bulk.ts:147-163` · key lines: 160, 161
```ts
const shiftTasks = taskChange<number>({
  key: 'days',
  read: ({ days }) =>
    typeof days === 'number' &&
    Number.isInteger(days) &&
    days !== 0 &&
    Math.abs(days) <= MAX_TASK_SHIFT_DAYS
      ? ok(days)
      : invalid('days'),
  async change(ctx, id, days) {
    const found = await writableTask(ctx, id)
    if (!found.ok) return found
    const { start_date } = found.value
    if (start_date === null) return refuse(422, 'TASK_HAS_NO_DATE')
    return updateTask(ctx, id, { startDate: addDays(start_date, days) })
  },
})
```
- Что делает: двигает дату начала на N дней. Дату конца вслед за ней двигает `updateTask`, время остаётся. Задача без даты не меняется, в журнале у неё своя причина.
- Почему здесь: пункт 1 тикета: сдвиг задачи без даты ничего не меняет, и это видно в итоге. Напоминание считается от даты и времени, отдельно его не переносят.
- Без него: итог показал бы такую задачу изменённой.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: дни календарные: при переходе на летнее время «10:00» остаётся «10:00», на это есть test. Предел сдвига 3650 дней — решение исполнителя.

## 5. Что возвращает отмена

Code: `apps/api/src/history/bulk-undo/owners.ts:84-137` · key lines: 101, 102, 122, 133
```ts
const TASK_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'task',
  fields: {
    ownerId: { column: 'owner_id', valid: (value) => typeof value === 'string' },
    startDate: dateField('start_date'),
    startTime: timeField('start_time'),
    endDate: dateField('end_date'),
    endTime: timeField('end_time'),
    // Операция только отмечала выполненной: прежде отметки, её автора и результата не было.
    doneAt: {
      column: 'done_at',
      read: isoOrNull,
      valid: (value) => value === null,
      alongside: sql`done_by = null`,
    },
    result: { column: 'result', valid: (value) => value === null },
  },
  bulkLinked: [
    ['startDate', 'startTime', 'endDate', 'endTime'],
    ['doneAt', 'result'],
  ],
  async refusals(trx, records, _ctx, operationIds, { lock }) {
    const refusals = await ownerRefusals(trx, records, lock)
    // Когда выполнили — по времени строки истории: done_at — начало транзакции, и у «виконано»,
    // которое ждало порцию передачи, оно раньше её. Без строки истории (синхронизация) — done_at.
    const { rows } = await sql<{ id: string }>`
      select t.id from task t
      join change_log c on c.project_id = t.project_id and c.entity_type = 'task'
        and c.entity_id = t.id and c.field = 'ownerId'
        and c.operation_id = any(${[...operationIds]}::uuid[])
      where t.id = any(${records.map((record) => record.id)}::uuid[])
        and t.done_at is not null
        and greatest(t.done_at, (
          select max(coalesce(d.recorded_at, d.occurred_at)) from change_log d
          where d.project_id = t.project_id and d.entity_type = 'task' and d.entity_id = t.id
            and d.field = 'doneAt'
        )) >= coalesce(c.recorded_at, c.occurred_at)
    `.execute(trx)
    for (const { id } of rows) refuseField(refusals, id, 'ownerId', 'TASK_DONE')
    return refusals
  },
  async written(trx, id, ctx) {
    const task = await trx
      .selectFrom('task')
      .select(['id', 'deal_id', 'owner_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    await emitTaskEvent(
      { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
      'updated',
      task,
    )
  },
})
```
- Что делает: описывает поля задачи для общего движка отмены. Начало и конец срока — одна группа, «виконано» с результатом — другая: поправили после операции одно поле группы — не трогается вся группа.
- Почему здесь: пункт 3 тикета. Здесь уже возвращался ответственный задачи, добавлены срок и выполнение.
- Без него: отмена вернула бы дату, но оставила новое время, и у задачи получился бы срок, которого никто не ставил.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: `TASK_DONE` теперь — только если задачу выполнили после передачи. Время берётся из истории: `done_at` — начало транзакции, и у «виконано», которое ждало порцию, оно раньше передачи. Это меняет и отмену передачи записей участника: задачи, выполненные до передачи, возвращаются.

## 6. Кто отменяет

Code: `apps/api/src/history/undo/engine.ts:178-191` · key lines: 184, 187, 189
```ts
export function mayUndo(
  access: MemberAccess | null,
  actorId: string,
  subject: UndoSubject,
): boolean {
  if (!access) return false
  if (access.isAdmin) return true
  return (
    subject.kind === 'bulk' &&
    subject.initiatorId === actorId &&
    (hasStandalone(access.permissions, 'bulk_operations') ||
      (subject.action !== null && isTaskAction(subject.action)))
  )
}
```
- Что делает: администратор отменяет любую операцию, автор — свою. Операцию с задачами автор отменяет и без «массовых операций».
- Почему здесь: пункт 4 тикета: отменяет автор операции — свою. Для запуска это право не нужно, значит, и для отмены.
- Без него: сотрудник запустил бы перенос срока, а отменить свою ошибку не смог бы.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: правило держится на начале кода действия `tasks.`. Операции со сделками работают по-прежнему.

## 7. Отмена не спотыкается о чужие поля

Code: `apps/api/src/history/undo/engine.ts:705-706` · key lines: 705, 706
```ts
  const inspectedGroups = new Map([...handler.linked].filter(([field]) => inspects(field)))
  const partners = await untouchedPartners(trx, type, inspectedGroups, targetFields)
```
- Что делает: поля, которых операция не меняла, сверяются с историей только у пар, где это нужно всегда. Группы массовых операций сюда больше не входят.
- Почему здесь: пункт 7 тикета: отмена не отказывает из-за поля, которое сменили до операции мимо истории, например синхронизацией.
- Без него: отмена выигрыша отказывала бы, если причина проигрыша когда-то изменилась без записи в истории.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: правку такого поля после операции ловит сама история. Если её сделали мимо истории, отмена её не заметит, но и не затрёт: это поле она не пишет.

## 8. Удалённая метка

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:292-299` · key lines: 293, 297
```ts
    // Поставленной метки на сделке уже нет — снимать нечего, даже если её удалили и из справочника.
    const current = (await dealLabelIds(trx, [id])).get(id) ?? []
    refused(
      await changeDealLabels(dealContextOf(trx, ctx), id, {
        add: before.filter((label) => !after.includes(label)),
        remove: after.filter((label) => !before.includes(label) && current.includes(label)),
      }),
    )
```
- Что делает: снимает со сделки только те метки операции, которые на ней ещё есть.
- Почему здесь: пункт 7 тикета: отмена метки проходит, если метку уже удалили из справочника.
- Без него: отмена ответила бы `LABEL_NOT_FOUND`, хотя снимать уже нечего.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: обратный случай прежний: сняли метку, потом удалили её из справочника — вернуть нечего, отказ с причиной.

## 9. Справочник не прочитан — ошибка и «повторить»

Code: `apps/web/src/routes/deals/list/bulk-forms.tsx:88-111` · key lines: 99, 100, 105
```tsx
export function WithDirectory<T>({
  directory,
  loading,
  children,
}: {
  directory: Directory<T>
  /** Подпись хода загрузки. */
  loading: string
  children: (data: T) => ReactNode
}) {
  const { t } = useTranslation('lists')
  if (directory.data !== undefined) return children(directory.data)
  if (!directory.isError) return <Progress label={loading} />
  return (
    <div className="bulk-form">
      <Notice kind="alert">{t('bulk.directoryFailed')}</Notice>
      <div>
        <Button busy={directory.isFetching} onClick={() => void directory.refetch()}>
          {t('bulk.retry')}
        </Button>
      </div>
    </div>
  )
}
```
- Что делает: показывает форму, когда справочник прочитан, ход загрузки, пока его ждут, и ошибку с кнопкой, если он не прочитан.
- Почему здесь: пункт 7 тикета называет этот файл. Одна обёртка на поля, причины, метки, типы задач и список ответственных.
- Без него: окно навсегда оставалось бы на «загрузке».
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: данные, прочитанные раньше, показываются, даже если повторное чтение не удалось.

## 10. Итог называет записи и причины

Code: `apps/web/src/routes/deals/list/bulk-window.tsx:68-72` · key lines: 71
```tsx
function useBulkErrorText(): (code: string) => string {
  const { t } = useTranslation('lists')
  return (code) =>
    t(`bulk.errors.${code}` as 'bulk.errors.FAILED', { defaultValue: t('bulk.errors.FAILED') })
}
```
- Что делает: переводит код отказа в текст. Незнакомый код даёт общий текст, а не сам код. Название записи приходит с сервера в `errors[].title`.
- Почему здесь: пункт 7 тикета: у каждой причины понятный текст на uk и ru. Окно одно у сделок и у задач.
- Без него: человек видел бы код вроде `STAGE_REQUIREMENTS_MISSING` и id записи.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: полноту текстов сверяет `bulk-texts.test.ts` со списком `BULK_RECORD_CODES`. Код, который забыли внести в список, тест не найдёт — человек увидит общий текст.

## 11. Окно закрыли до конца операции

Code: `apps/web/src/routes/deals/list/bulk-window.tsx:53-65` · key lines: 58, 62, 63
```tsx
function followJob(
  queryClient: QueryClient,
  query: ReturnType<typeof jobQuery>,
  onFinished: () => void,
) {
  const observer = new QueryObserver(queryClient, { ...query, refetchInterval: POLL_MS })
  const stop = observer.subscribe(({ data, error }) => {
    if (isFinished(data)) {
      stop()
      onFinished()
    } else if (error instanceof ListsApiError && [401, 403, 404].includes(error.status)) stop()
  })
}
```
- Что делает: спрашивает ход операции раз в секунду, пока она не закончится, и тогда просит экран перечитать список. Окно для этого не нужно.
- Почему здесь: находка проверки PR. При закрытии окно ещё сообщает экрану, запускали ли действие, и выбор снимается.
- Без него: выбор и старые даты оставались бы на экране, и повторный запуск сдвинул бы срок второй раз.
- Требование: [Что сделать](../issues/17-bulk-tasks.md#что-сделать)
- Риски и пробелы test-ов: если связь оборвалась и ответа на запуск нет совсем, окно показывает ошибку, а выбор остаётся. Операция при этом могла запуститься. Повтор в том же окне её узнает, а закрыть окно и запустить снова — это новая операция.

## 12. Что сознательно не меняли

- Действия со сделками и их права, изоляцию проектов, row-level security. Миграций нет.
- Утреннее напоминание о задаче без времени и часовой пояс сотрудника — другие тикеты.
- Предел тела остальных запросов, 100 КБ. Свой, 500 КБ, — только у запуска операций: в него входят 10 000 id.
- Отмену изменений ключа API: задачи она по-прежнему не возвращает.

## 13. Как проверено

- `pnpm vitest run apps/api/src/tasks/bulk.test.ts` — exit 0, 56 test-ов: действия, право, охват, выбор из 10 000 id, обрыв и повтор, отмена, уведомления, летнее время.
- `pnpm vitest run apps/api/src/deals/bulk-change.test.ts` — exit 0, 91 test, среди них остатки отмены.
- `pnpm vitest run apps/web/src/routes/deals/list/bulk-dialog.test.tsx`, `bulk-texts.test.ts`, `apps/web/src/routes/deals/list/lists.test.tsx`, `apps/web/src/routes/tasks/tasks-page.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Восемь намеренных поломок по одной: право, охват, задача без даты, одно уведомление, кто отменяет (две), поле, сменённое мимо истории, удалённая метка. Каждую поймал test.
- Замер на 10 тысячах задач — в «Результате» тикета.
- 16 снимков 390 и 1440 px, светлая и тёмная тема: `.scratch/crm-tasks/evidence/17-*`, экран на выдуманных данных без сервера.
- Не проверено: e2e и экран с живым сервером.

## Проверить себя

1. Перенесли срок у ста задач, потом у одной поменяли время начала. Что вернёт отмена?
   - Ответ: у девяноста девяти — прежний срок. У этой задачи не тронет ни дату, ни время: срок — одна группа полей.
   - Строки: `apps/api/src/history/bulk-undo/owners.ts:101-104`
2. Во время операции у инициатора отняли право менять чужие задачи. Что станет с остальными?
   - Ответ: охват читается заново на каждой порции. Уже изменённые остаются, чужие из следующих порций попадут в журнал.
   - Строки: `apps/api/src/tasks/bulk.ts:60-79`
3. Почему сотрудник без «массовых операций» отменяет свой перенос срока, но не чужой?
   - Ответ: для задач это право не нужно ни при запуске, ни при отмене, но операция должна быть его. Чужую отменяет администратор.
   - Строки: `apps/api/src/history/undo/engine.ts:178-189`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка доработки после 46764f5b, включая коммит управляющей сессии 4d6b8de2: все пункты списка сделаны.
>
> Act on: none
> CI: прогон 51589400517 на 4d6b8de2 — зелёный.
>
> Could not verify: экран с живым сервером
> Consider: none
> Noted: ответ на запуск потерян из-за обрыва связи, окно закрыли и запустили снова — операций будет две, каждая отменяется; отмена, во время которой закрыли окно, список сама не обновит
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 276018
