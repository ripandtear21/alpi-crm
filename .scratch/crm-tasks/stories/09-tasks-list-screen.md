# Code story — crm-tasks 09: Экран «Задачі»: список с фильтрами, колонки, массовые «виконано» и «передати»

Kind: pr · Epic: crm-tasks · Ticket: 09 · PR: - · Language: ru

## 1. Что было не так

На `/p/$code/tasks` стояла заглушка. Менеджер не мог увидеть свои задачи на сегодня, просроченные и задачи недели, а также закрыть или передать несколько задач сразу. В API не было ни массового действия, ни быстрых периодов: «сегодня» и «неделя» считаются в часовом поясе проекта, а клиент apps/web этот пояс не знает.
- Требование: [Что сделать](../issues/09-tasks-list-screen.md#что-сделать), [Решено без владельца — подтвердить](../spec.md#решено-без-владельца--подтвердить)

## 2. Массовое действие читает только задачи, которые можно менять

Code: `apps/api/src/tasks/bulk.ts:62-85` · key lines: 69, 71, 84, 85
```ts
async function writableTasks(ctx: TaskContext, ids: readonly string[]): Promise<TaskRow[]> {
  const valid = ids.filter((id) => UUID.test(id))
  if (valid.length === 0) return []
  return (await selectTasks(ctx.db)
    .where('task.id', 'in', valid)
    .where('task.project_id', '=', ctx.projectId)
    .where('task.deleted_at', 'is', null)
    .where(taskWritePredicate(ctx))
    .orderBy('task.id')
    .forUpdate()
    .execute()) as TaskRow[]
}

/** Выполняет массовое действие транзакцией запроса `ctx.db`. */
export async function bulkTasks(
  ctx: TaskContext,
  input: BulkTasksInput,
): Promise<Result<BulkTasksResponse>> {
  // id — строчными, как их отдаёт база; повторы — одна задача.
  const ids = [...new Set(input.ids.map((id) => id.toLowerCase()))]
  const rows = await writableTasks(ctx, ids)
  const found = new Set(rows.map((row) => row.id))
  const denied = ids.filter((id) => !found.has(id))
  if (denied.length > 0) return refuse(403, 'PERMISSION_DENIED', { ids: denied })
```
- Что делает: выбранные задачи читаются одним запросом с условием охвата записи `taskWritePredicate`. Это охват чтения и охват записи вместе (`apps/api/src/tasks/scope.ts`). Строки блокируются `FOR UPDATE` по порядку id. Каждый выбранный id, которого запрос не вернул, попадает в `details.ids` ответа `403`. Это случается, если задачи нет, она в корзине, в другом проекте или вне охвата. Отказ уходит до первой записи.
- Почему здесь: тикет требует «задачи вне охвата записи — отказ всей операции `403` со списком id». Спецификация требует все проверки до записи: ответ 4xx фиксирует транзакцию запроса (комментарий в `apps/api/src/tasks/tasks.ts`). Один ответ для несуществующей задачи и задачи вне охвата — решение тикета, его приняли на ранней проверке. Ответ не выдаёт, есть ли такая задача.
- Без него: менеджер с охватом «свои» закрыл бы или передал чужую задачу, если бы угадал её id. Мутант без `.where(taskWritePredicate(ctx))` проверен: тесты `403` красные.
- Требование: [Done when](../issues/09-tasks-list-screen.md#done-when), пункты 3 и 5; [Права](../spec.md#права-тикет-03)
- Риски и пробелы test-ов: id в `details.ids` приводятся к строчным, а не возвращаются в том виде, как их прислали. Охват «команда» в тестах массового действия отдельно не проверен. Его условие — то же `ownerInScope`, что у списка задач.

## 3. Изменение, история, события и одно уведомление

Code: `apps/api/src/tasks/bulk.ts:87-132` · key lines: 89, 91, 93, 117, 122, 128
```ts
  let targets: TaskRow[]
  if (input.action === 'assign') {
    const owner = await checkTaskOwner(ctx, input.ownerId)
    if (!owner.ok) return owner
    targets = rows.filter((row) => row.owner_id !== input.ownerId)
  } else {
    targets = rows.filter((row) => row.done_at === null)
  }
  const changed = targets.map((row) => row.id)
  if (changed.length === 0) return ok({ changed })

  await ctx.db
    .updateTable('task')
    .set(
      input.action === 'assign'
        ? { owner_id: input.ownerId, updated_at: sql`now()` }
        : { done_at: sql`now()`, done_by: ctx.actorId, result: null, updated_at: sql`now()` },
    )
    .where('id', 'in', changed)
    .where('project_id', '=', ctx.projectId)
    .execute()

  const after = new Map(
    ((await selectTasks(ctx.db).where('task.id', 'in', changed).execute()) as TaskRow[]).map(
      (row) => [row.id, row],
    ),
  )
  for (const before of targets) {
    const row = after.get(before.id)
    if (!row) throw new Error(`задача ${before.id} пропала в своей же транзакции`)
    await recordChanges(
      ctx,
      { type: 'task', id: row.id },
      diffFields(taskView(before), taskView(row), TASK_LOGGED_FIELDS),
    )
    await emitTaskEvent(ctx, input.action === 'assign' ? 'updated' : 'completed', row)
  }
  if (input.action === 'assign') {
    await notifyTaskAssignment(ctx.db, {
      projectId: ctx.projectId,
      recipientId: input.ownerId,
      taskIds: changed,
      actorId: ctx.actorId,
      actorApiKeyId: ctx.actorApiKeyId,
    })
  }
```
- Что делает: «Передати» сначала проверяет нового ответственного той же `checkTaskOwner`, что одиночная передача: `403` по `ownerId` или `422 OWNER_NOT_MEMBER`. Функция перенесена из `tasks.ts` в `store.ts`. Меняются только задачи, где действие что-то меняет: открытые при «виконано» и чужие при «передати». Всё меняет один `UPDATE`. Дальше по каждой изменённой задаче пишется история с теми же полями `TASK_LOGGED_FIELDS` и событие `task.completed` или `task.updated`. Новому ответственному уходит одно уведомление на число реально переданных задач.
- Почему здесь: тикет требует «история и события — как у одиночных изменений» и «новому ответственному — одно уведомление „вам передали N задач“ (функция модуля уведомлений тикета 11)». `notifyTaskAssignment` сама пишет одну строку с `count` и не пишет уведомление себе (`apps/api/src/notifications/notifications.ts`).
- Без него: при повторном «виконано» уже выполненная задача получила бы новое время выполнения и лишнее событие. Уведомление считало бы и задачи, которые и так были у получателя.
- Требование: [Done when](../issues/09-tasks-list-screen.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: история и события пишутся по одной задаче за раз, это до 500 пар запросов в одной транзакции. Время при 500 задачах не измерено.

## 4. Быстрые периоды считает API в часовом поясе проекта

Code: `apps/api/src/tasks/list.ts:137-147` · key lines: 139, 142, 145, 146
```ts
  if (query.period !== undefined) {
    const [from, to] = PERIOD_DAYS[query.period]
    const today = sql`(${localNow})::date`
    // Неделя — с понедельника: date_trunc('week') в PostgreSQL — понедельник (ISO 8601).
    const base = query.period.endsWith('_week')
      ? sql`cast(date_trunc('week', ${today}) as date)`
      : today
    rows = rows
      .where(sql<boolean>`task.end_date >= ${base} + ${from}::int`)
      .where(sql<boolean>`task.start_date <= ${base} + ${to}::int`)
  }
```
- Что делает: `period=today|tomorrow|this_week|next_week` превращается в отрезок дней от «сегодня» или от понедельника недели. Задача попадает в список, если её период пересекается с этим отрезком. «Сегодня» — момент запроса по часам процесса (`localNow`) в поясе `project.timezone`. «Прострочено» (`overdue`) теперь берёт то же «сейчас», а не `now()` базы.
- Почему здесь: спецификация требует считать «Сегодня», «просрочено» и «эту неделю» в часовом поясе проекта, неделю — с понедельника. Пояс проекта знает только API. Так же устроена метка следующей задачи тикета 07.
- Без него: клиент считал бы «сегодня» по часам браузера, и после 22:00 UTC (полночь по Киеву) «Сьогодні» показывал бы вчерашний день.
- Требование: [Done when](../issues/09-tasks-list-screen.md#done-when), пункт 1
- Риски и пробелы test-ов: тест полуночи — только в декабре (UTC+2). Переход на летнее время не проверен.

## 5. Экран: один запрос на действие и честный отказ

Code: `apps/web/src/routes/tasks/tasks-page.tsx:205-234` · key lines: 206, 208, 217, 222, 223
```tsx
  const bulk = useMutation({
    mutationFn: (request: BulkTaskRequest) => api.bulk(projectId, request),
    onSuccess: (result, request) => {
      setSelected(new Set())
      setAssignOpen(false)
      setNotice({
        kind: 'status',
        text: t(request.action === 'assign' ? 'screen.bulk.assigned' : 'screen.bulk.completed', {
          count: result.changed.length,
        }),
      })
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
    },
    onError: (error) => {
      if (error instanceof BulkTasksError && error.status === 403 && error.ids.length > 0) {
        const subjects = error.ids.map((id) => rows.find((row) => row.id === id)?.subject ?? id)
        setAssignOpen(false)
        setNotice({
          kind: 'alert',
          text: t('screen.bulk.denied', { subjects: subjects.join(', ') }),
        })
        return
      }
      // Отказ по новому ответственному показывает окно «Передати» у своего поля.
      if (!assignOpen) setNotice({ kind: 'alert', text: errorText(error) })
    },
  })
```
- Что делает: «Виконано» и «Передати» отправляют выбранные id одним запросом `POST /v1/tasks/bulk`. После успеха экран сбрасывает выбор и кэш задач и лент проекта. При отказе `403` он называет задачи вне охвата и оставляет выбор как был. Галочка в строке идёт через `useCompleteTask`, как требует тикет. Кнопки массовых действий выключены, если выбрано больше 500 задач.
- Почему здесь: тикет называет оба действия, предел 500, `useCompleteTask` для галочки и `TaskDialog` для клика. Список экран загружает целиком (до 1000 задач) и сортирует сам: по дате, теме или ответственному.
- Без него: после массового действия список и «Фокус» карточек показывали бы старые задачи до перезагрузки.
- Требование: [Done when](../issues/09-tasks-list-screen.md#done-when), пункты 2 и 6
- Риски и пробелы test-ов: подписи сделок, людей и организаций экран берёт по одной записи (`linkNames` общего клиента, с кэшем): пакетного запроса подписей нет. На длинном списке это много запросов. Экран в браузере не проверен: в Browser нет профиля с входом.

## 6. Что сознательно не меняли

- `@alpi/shared` нет в списке файлов тикета. Предел 500 продублирован в `apps/web/src/routes/tasks/tasks-screen-api.ts` с комментарием.
- Модуль уведомлений (`apps/api/src/notifications/`) не правился: вызывается готовая `notifyTaskAssignment`.
- Календарь — тикет 10: кнопка «Календар» в переключателе вида выключена.

## 7. Как проверено

- `pnpm vitest run apps/api/src/tasks/` — exit 0 (6 файлов, в том числе `bulk.test.ts` и `list-period.test.ts`).
- `pnpm vitest run apps/web/src/routes/tasks/` — exit 0 (12 тестов экрана).
- `pnpm verify` — exit 0 (148 файлов, 1886 тестов); `gate fast` — exit 0, `[gate] green`.
- Мутанты: шесть в API и два на экране, все красные. Список — в «Результат» тикета.

## Проверить себя

1. Менеджер с охватом «свои» отправляет «виконано» для своей задачи и id чужой. Что изменится в базе и что он получит в ответ?
   - Ответ: ничего не изменится. Запрос чтения вернёт только свою задачу, чужой id окажется в `details.ids`, и `403` уйдёт до `UPDATE`.
   - Строки: `apps/api/src/tasks/bulk.ts:69`, `apps/api/src/tasks/bulk.ts:85`
2. Из трёх задач, переданных Олене, одна уже была у неё. Какое число окажется в уведомлении и почему?
   - Ответ: 2. В уведомление уходят только реально изменённые задачи, `changed`, а задача с тем же ответственным в `targets` не попадает.
   - Строки: `apps/api/src/tasks/bulk.ts:91`, `apps/api/src/tasks/bulk.ts:128`
3. Почему «Сьогодні» и «Цей тиждень» считает API, а не браузер?
   - Ответ: «сегодня» — день в часовом поясе проекта, а пояс знает только API. Неделя — от понедельника этого дня, через `date_trunc('week')`.
   - Строки: `apps/api/src/tasks/list.ts:139`, `apps/api/src/tasks/list.ts:142`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: [med] apps/web/src/routes/tasks/tasks-page.tsx:105-138 — подписи сделок, людей и организаций экран запрашивает по одной записи (на seed-стенде 236 запросов на 242 строки, до ~2000 при 1000 задач); нужен пакетный запрос подписей или подписи в ответе GET /v1/tasks — отдельным тикетом (agreed by the verifier). Право на POST /v1/tasks/bulk — «задачі: змінювати», без bulk_operations (apps/api/src/tasks/tasks.ts:495): права не расширяются, те же задачи можно закрыть по одной; решено без владельца — подтвердить.
> Noted: [low] apps/web/src/routes/tasks/tasks-page.tsx:255-263, :513 — чекбоксы «выбрать» и «виконано» одинаковые и рядом, промах закрывает задачу; [low] apps/web/src/routes/tasks/tasks-page.css:28 — z-index: 10 числом вместо токена --z-dialog.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 142343
>
> could not verify: охват «команда» отдельным тестом массовых действий — тест не написан.
> could not verify: гонка под реальной конкурентной нагрузкой не запускалась, вывод по устройству запроса.

Code: `apps/web/src/routes/tasks/tasks-page.tsx:105-138` · key lines: 105

```tsx
function useLinkNames(projectId: string, tasks: Task[], kinds: readonly TaskLinkKind[]) {
  const api = useTasksApi()
  const wanted: { kind: TaskLinkKind; id: string }[] = []
  const seen = new Set<string>()
  const want = (kind: TaskLinkKind, id: string | null) => {
    if (id === null || !kinds.includes(kind) || seen.has(`${kind}:${id}`)) return
    seen.add(`${kind}:${id}`)
    wanted.push({ kind, id })
  }
  for (const task of tasks) {
    want('deal', task.dealId)
    want('organization', task.organizationId)
    for (const contactId of task.contactIds) want('contact', contactId)
  }
  const results = useQueries({
    queries: wanted.map(({ kind, id }) => ({
      queryKey: projectQueryKey(projectId, 'task-link-name', kind, id),
      queryFn: async () => {
        const links = await api.linkNames(projectId, {
          dealId: kind === 'deal' ? id : null,
          organizationId: kind === 'organization' ? id : null,
          contactIds: kind === 'contact' ? [id] : [],
        })
        const ref =
          kind === 'deal'
            ? links.deal
            : kind === 'organization'
              ? links.organization
              : links.contacts[0]
        return ref?.name ?? null
      },
      staleTime: 5 * 60_000,
    })),
  })
```

Code: `apps/api/src/tasks/tasks.ts:495-495` · key lines: 495

```ts
  app.post('/bulk', requirePermission('tasks', 'edit'), async (c) => {
```

Code: `apps/web/src/routes/tasks/tasks-page.tsx:255-263` · key lines: 255

```tsx
    done: (task) => (
      <Checkbox
        label={
          <span className="visually-hidden">{t('screen.markDone', { subject: task.subject })}</span>
        }
        checked={task.doneAt !== null}
        disabled={task.doneAt !== null || completeTask.isPending}
        onChange={() => completeTask.mutate({ taskId: task.id, result: null })}
      />
```

Code: `apps/web/src/routes/tasks/tasks-page.css:28-28` · key lines: 28

```css
  z-index: 10;
```
