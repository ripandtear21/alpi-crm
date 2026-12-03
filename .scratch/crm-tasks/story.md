# Code story — crm-tasks

Kind: epic · Epic: crm-tasks · Language: ru

## Начало

Менеджеры ALPI работают от задач: звонок, встреча, «дізнатись рішення». В CRM задач не было вовсе: ни таблиц, ни API, ни экранов. Пункт меню «Задачі» вёл на заглушку, на карточке канбана стоял пустой слот метки, колокольчик в шапке был отключён. Без задач, метки «следующая задача» на сделках и напоминаний переход с Pipedrive невозможен. Эпик `crm-tasks` (восьмой эпик реализации CRM) делает задачи «как в нашем Pipedrive». Менеджер ставит задачу из карточки сделки или окном и видит справа свой день. У каждой открытой сделки на канбане и в списке есть метка следующей задачи. После «виконано» CRM предлагает следующую задачу, после выигрыша — задачу через 3 месяца. Экран «Задачі» даёт список с фильтрами и календарь день/неделя/месяц с перетаскиванием. Колокольчик напоминает за 15 минут и сообщает о назначенной задаче. Автоматизация ключом API создаёт, меняет и закрывает задачи и получает события `task.*`. Каждый видит задачи только в охвате своей роли. Задач по правилам CRM сама не ставит (ADR 0003 — CRM не меняет сделки сама): только подсказки, решает человек.

- Требование: [Зачем эпик и когда готово](spec.md#эпик-задачи)

Главы идут в порядке слияния PR в `main`, а не по номерам тикетов. Охват задач по ролям (тикет 03, PR #105) слит раньше типов задач (тикет 02, PR #106). Тестовые задачи `pnpm seed` (тикет 12, PR #110) слиты сразу после формы задачи (тикет 05). Колокольчик (тикет 11, PR #115) слит раньше окна «следующая задача» (тикет 08) и экрана «Задачі» (тикеты 09 и 10): массовая передача на экране пишет уведомление функцией тикета 11. Приёмка (тикет 13, PR #123) была последней главой первой сборки этой истории. Владелец, принимая тикет 13 вручную (пункт 5), попросил две доработки. Они стали тикетами 14 и 15 и прошли волной 9 — так называется девятый прогон тикетов эпика. Тикет 14 (PR #126): ответственным задачи можно назначить любого действующего участника проекта, как в Pipedrive. Тикет 15 (PR #127): пять мелких правок вида задач. Обе главы добавлены в конец. Каждая читается по голове своего PR: `40987b7` и `def0a39`.

У каждого из 15 PR есть своя история; PR без истории в эпике нет. В эпике 15 PR с кодом, по одному главному шагу на PR — 15 шагов. Это больше ориентира «5–10 шагов на эпик», но каждая глава должна нести хотя бы один шаг, а глав 15. Каждый шаг взят из истории своего PR и читается по голове этого PR. Все PR до слияния получили вердикт проверки `VERIFIED`. PR #108 (тикет 04), PR #110 (тикет 12) и PR #121 (тикет 10) — после доработки по замечаниям первого раунда проверки. Четыре тикета с повышенным риском — 01 (таблицы и RLS — изоляция проектов в базе), 03 (охват), 04 (API ключом и события) и 11 (уведомления) — перед слиянием прошли ещё расширенную проверку двумя моделями (`MAX-REVIEW: VERIFIED`).

## PR #102 · 01 — Таблицы задач и типов задач с изоляцией проектов

### 1. Изоляция проектов: RLS на трёх таблицах и права по спискам столбцов

Code: `packages/db/migrations/0036_tasks.ts:227-241` · key lines: 228, 230, 238, 239, 240, 241
```ts
  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  await sql`grant select on task_type to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TYPE_INSERTABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql.raw(`grant update (${TYPE_UPDATABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql`grant select, delete on task to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TASK_INSERTABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql.raw(`grant update (${TASK_UPDATABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql`grant select, insert, delete on task_contact to alpi_app`.execute(db)
```
- Что делает: на `task_type`, `task` и `task_contact` включает RLS с той же политикой `project_isolation`, что у сделки. Роль приложения `alpi_app` вставляет и правит задачу только по спискам столбцов: id, проект, автора и время создания она не задаёт и не меняет. Тип задачи она не удаляет, задачу удаляет (корзина, шаг 6), людей задачи заменяет удалением и вставкой.
- Почему здесь: тикет называет образец — `0010_deals.ts` (RLS, `DEAL_INSERTABLE`, `DEAL_UPDATABLE`, grant); ADR 0001 держит изоляцию проектов на RLS.
- Без него: задачи одного проекта были бы видны в другом, а API мог бы перенести задачу в чужой проект правкой `project_id`.
- Требование: [Done when](issues/01-task-model-rls.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: тест сверяет точные списки прав на таблицы и столбцы через `aclexplode`. Два мутанта (без RLS у `task`; RLS без политики) красят тест изоляции — записано в «Результат» тикета.

## PR #105 · 03 — Охват задач по ролям: свои, команды, все

### 2. Чтение списком: taskReadPredicate

Code: `apps/api/src/tasks/scope.ts:56-62` · key lines: 60, 61
```ts
export function taskReadPredicate(
  ctx: TaskScopeRole,
  owner: RawBuilder<unknown> = sql.ref('task.owner_id'),
): RawBuilder<SqlBool> {
  if (!can(ctx.permissions, 'tasks', 'view')) return sql<SqlBool>`false`
  return ownerInScope(owner, ctx.permissions.scopes.tasks.read, ctx.viewer)
}
```
- Что делает: условие WHERE «ответственный в охвате чтения `tasks`» — тот же `ownerInScope`, что у сделок; id пользователей уходят параметрами запроса. Без права «задачи: смотреть» — `false`, ни одной задачи.
- Почему здесь: тикет, пункт 1. Проверка права внутри модуля — решение исполнителя, записанное в «Результат»: охватом задач будут пользоваться метка на сделке (тикет 07) и уведомления (тикет 11), где `requirePermission('tasks', 'view')` не стоит.
- Без него: роль без права на задачи увидела бы их в метке сделки при охвате «все».
- Требование: [Done when](issues/03-task-scope.md#done-when), пункты 1 и 4
- Риски и пробелы test-ов: мутант «для `own` — всё» красит 4 теста. Корзину условие не трогает: фильтр `deleted_at` — дело вызывающего.

## PR #106 · 02 — Типы задач в настройках проекта и стартовый набор из Pipedrive

### 3. Новый проект получает набор в той же транзакции

Code: `apps/api/src/projects/projects.ts:63-72` · key lines: 63, 69, 70
```ts
        const created = await db.transaction().execute(async (trx) => {
          const { rows } = await sql<ProjectSummary>`
            select id, code, name from public.create_project(${code}, ${name}, ${user.id})
          `.execute(trx)
          const project = rows[0]
          if (!project) throw new Error('create_project не вернула проект')
          await sql`select set_config('app.project_id', ${project.id}, true)`.execute(trx)
          await insertStarterTaskTypes(trx, project.id)
          return project
        })
```
- Что делает: создаёт проект функцией базы `create_project` и в той же транзакции, в контексте нового проекта, вставляет 22 типа из `STARTER_TASK_TYPES` (`apps/api/src/task-types/starter.ts`) с порядком 1–22.
- Почему здесь: тикет называет `projects.ts` местом, где набор ставится при создании проекта. Одна транзакция и `set_config` — из диффа: роль приложения вставляет в `task_type` только под политикой RLS текущего проекта.
- Без него: новый проект начинал бы без типов, и задачу в нём нельзя было бы создать до ручной настройки.
- Требование: [Done when](issues/02-task-types-settings.md#done-when), пункт 1
- Риски и пробелы test-ов: проект, созданный служебной функцией `createProject` из `@alpi/db` (`pnpm seed`, стенд e2e), набора не получает — записано в «Результат» для тикета 12. Тест сравнивает список нового проекта с буквальным списком из тикета, а не с `STARTER_TASK_TYPES`.

## PR #108 · 04 — API задач /v1 (сессией и ключом) и события task.*

### 4. История и событие — той же транзакцией

Code: `apps/api/src/tasks/tasks.ts:300-314` · key lines: 307, 310, 312
```ts
async function finish(
  ctx: TaskContext,
  before: TaskRow,
  kind: 'updated' | 'completed',
): Promise<TaskView> {
  const after = await reloadTask(ctx, before.id)
  const view = taskView(after)
  await recordChanges(
    ctx,
    { type: 'task', id: before.id },
    diffFields(taskView(before), view, LOGGED_FIELDS),
  )
  await emitTaskEvent(ctx, kind, after)
  return view
}
```
- Что делает: после записи — «было → стало» по полям ответа в `change_log` (`entity_type = 'task'`, автор — пользователь или ключ) и событие `task.updated` или `task.completed`. Запрос без изменений сюда не доходит: ни истории, ни события.
- Почему здесь: тикет, пункты 2 и 3; спецификация: «события — `emitEvent` в той же транзакции, что изменение».
- Без него: откат транзакции оставил бы событие без изменения или изменение без истории.
- Требование: [Что сделать](issues/04-tasks-api-events.md#что-сделать), пункты 2 и 3
- Риски и пробелы test-ов: тест отката оборачивает `emitTaskEvent` в транзакцию, которая бросает ошибку, — проверяет функцию события, а не обработчик маршрута; отказ маршрута проверяет отдельный тест (пункт 4 выше).

## PR #111 · 05 — Форма задачи: окно и вкладка «Задача» в карточке, календарь дня справа

### 5. Сохранение: создать или изменить, затем «виконано» — через хук

Code: `apps/web/src/components/task-form/task-form.tsx:143-162` · key lines: 147, 148, 153, 156, 157, 159
```tsx
    mutationFn: async (value: TaskDraft) => {
      const input = toInput(value)
      let saved: Task
      if (stored) {
        const change = changedFields(inputOf(stored), input)
        saved =
          Object.keys(change).length > 0 ? await api.update(projectId, stored.id, change) : stored
      } else {
        saved = await api.create(projectId, input)
      }
      setStored(saved)
      const result = value.result === '' ? null : value.result
      if (value.done && (saved.doneAt === null || saved.result !== result)) {
        saved = await complete.mutateAsync({ taskId: saved.id, result })
      } else if (!value.done && saved.doneAt !== null) {
        saved = await api.reopen(projectId, saved.id)
      }
      setStored(saved)
      return saved
    },
```
- Что делает: новая задача — `POST`, существующая — `PATCH` только с изменёнными полями. Галочка «Позначити як виконане» с «Результат» закрывает задачу через `useCompleteTask`, снятая галочка — `reopen`. Созданная задача запоминается в `stored` сразу после ответа.
- Почему здесь: тикет требует, чтобы отметка «виконано» во всех местах шла через один хук `useCompleteTask` (его окно «следующая задача» добавит тикет 08). PATCH только изменённых полей и запоминание созданной задачи — решение из диффа, причина в тикете не записана: повтор после отказа «виконано» не создаёт вторую такую же задачу, а PATCH без `ownerId` не превращается в «передачу» задачи.
- Без него: форма отправляла бы «виконано» мимо хука, и окно тикета 08 не появлялось бы после формы.
- Требование: [Что сделать](issues/05-task-form-and-tab.md#что-сделать), пункт 2; [Done when](issues/05-task-form-and-tab.md#done-when), пункт 1
- Риски и пробелы test-ов: ветка «создано, но `complete` отказал, затем повтор» тестом не покрыта. Тесты окна проверяют PATCH только с темой и `reopen` без PATCH.

## PR #110 · 12 — Тестовые задачи в pnpm seed

### 6. Метку сделки задаёт первая задача

Code: `apps/api/src/seed/tasks-plan.ts:179-193` · key lines: 180, 185, 187, 189, 192
```ts
  function labelSlot(state: number): Slot {
    if (state === 0) {
      const start = addDays(today, -random.int(1, 10))
      // Часть просроченных — на несколько дней, закончившихся вчера или раньше.
      return random.chance(0.2) ? allDay(addDays(start, -1), 2) : workSlot(random, start)
    }
    if (state === 1) {
      // Сегодня: со временем позже «сейчас» (иначе задача уже просрочена) или на день.
      const start = (Math.ceil((nowMinutes + 30) / 30) + random.int(0, 4)) * 30
      const duration = random.pick([15, 30, 60])
      if (random.chance(0.35) || start + duration > 23 * 60 + 59) return allDay(today)
      return timed(today, start, duration)
    }
    const start = addDays(today, random.int(1, 14))
    return random.chance(0.2) ? allDay(start, random.int(2, 4)) : workSlot(random, start)
```
- Что делает: строит слот первой задачи сделки по выбранному состоянию: просроченная (1–10 дней назад, часть — на несколько дней), сегодняшняя (со временем не раньше чем через 30 минут после «сейчас» или на день) или будущая (1–14 дней вперёд, часть — на 2–4 дня).
- Почему здесь: тикет называет `tasks-plan.ts`; «на канбане все четыре цвета метки» и «сегодняшние со временем и на день» — из тикета. Почему сегодняшняя со временем идёт позже «сейчас»: в `apps/api/src/tasks/list.ts` задача со временем просрочена, как только её конец прошёл, — иначе «зелёная» стала бы «красной» вскоре после seed.
- Без него: метка сделок seed была бы случайной, и одного из цветов на канбане могло не оказаться.
- Требование: [Что сделать](issues/12-seed-tasks.md#что-сделать), пункт 1; [Done when](issues/12-seed-tasks.md#done-when), пункт 1
- Риски и пробелы test-ов: тест плана считает метку по определению спецификации (ближайшая по началу невыполненная задача) и правилу просрочки из `list.ts`; самой метки в API ещё нет (тикет 07), её расчёт тест не проверяет.

## PR #113 · 06 — Блок «Фокус» в карточке и выполненные задачи в истории

### 7. Ветка `task` ленты: выполненные и удалённые задачи записи, только в охвате

Code: `apps/api/src/timeline/timeline.ts:198-219` · key lines: 202, 203, 204, 206, 208, 209, 217, 218
```ts
    case 'task': {
      // Выполненные и удалённые задачи записи в охвате чтения задач (тикет crm-tasks/06): одна
      // строка на задачу — удалённая показывается удалением (время и автор), иначе выполнением.
      // Задачи вне охвата и без права «задачи: смотреть» — taskReadPredicate (tasks/scope.ts).
      const linked =
        type === 'contact'
          ? sql`exists (select 1 from task_contact tc where tc.task_id = tk.id and tc.contact_id = ${id})`
          : sql`${sql.ref(`tk.${ENTITY_COLUMN[type]}`)} = ${id}`
      const inScope = taskScope ? taskReadPredicate(taskScope, sql.ref('tk.owner_id')) : sql`false`
      return sql`
        select 'task'::text as kind, tk.id, coalesce(tk.deleted_at, tk.done_at) as occurred_at,
          case when tk.deleted_at is null then tk.done_by else tk.deleted_by end as actor_id,
          case when tk.deleted_at is null then null::uuid else tk.deleted_by_api_key_id end
            as actor_api_key_id,
          null::text as field, null::jsonb as before, null::jsonb as after, null::text as text,
          null::timestamptz as updated_at, null::text as name, null::text as content_type,
          null::bigint as size, null::uuid as merged_deal_id, null::uuid as operation_id
        from task tk
        where ${linked}
          and (tk.done_at is not null or tk.deleted_at is not null)
          and ${inScope}`
    }
```
- Что делает: добавляет к `union all` ленты задачи записи — сделки по `deal_id`, организации по `organization_id`, контакта через людей задачи (`task_contact`). Берёт только выполненные или удалённые в корзину и только те, что роль видит по охвату задач. Время и автор строки — удаления, если задача в корзине, иначе выполнения.
- Почему здесь: тикет просит «новую ветку в `timelineRows` и `'task'` в `TIMELINE_KINDS`» (`apps/api/src/timeline/**` в списке файлов); бриф требует брать охват только из `apps/api/src/tasks/scope.ts` (тикет 03). Почему удалённая задача — одна строка «удалена», а не две (выполнение и удаление), не записано в тикете: так решено здесь, чтобы у строки ленты оставался один `id` (по нему ключ строки экрана и курсор).
- Без него: история не показала бы задачи вовсе; без `inScope` менеджер с охватом «свои» увидел бы в ленте своей сделки темы и результаты чужих задач, а роль без права «задачи: смотреть» — все задачи.
- Требование: [Done when](issues/06-focus-and-history.md#done-when), пункты 1 и 4; [Права](spec.md#права-тикет-03)
- Риски и пробелы test-ов: два мутанта (`inScope` = `true`; `ownerInScope` без проверки права) красят тест охвата — записано в «Результат» тикета. Задача, выполненная ключом API, приходит без автора (`done_by` пуст, ключа выполнения в таблице нет) и показывается от имени «Система».

## PR #114 · 07 — Метка следующей задачи в канбане и списке, колонка «Наступна задача»

### 8. Ближайшая задача и «сегодня» — одним правилом в SQL

Code: `apps/api/src/deals/next-task.ts:35-58` · key lines: 36, 40, 44, 45, 55, 56
```ts
/** Начало задачи `t` для порядка «ближайшая»: задача на день — конец её дня. */
const TASK_START = sql`(t.start_date + coalesce(t.start_time, time '23:59:59.999999'))`

/** Задача `t` — открытая задача сделки строки `deal`: не выполнена и не в корзине. */
const OPEN_TASK_OF_DEAL = sql`t.project_id = deal.project_id and t.deal_id = deal.id
  and t.done_at is null and t.deleted_at is null`

/** «Сейчас» `now` в часовом поясе проекта строки `table` (timestamp без пояса). */
function localNow(now: Date, table: 'deal' | 't'): RawBuilder<unknown> {
  return sql`(cast(${now.toISOString()} as timestamptz) at time zone
    (select p.timezone from project p where p.id = ${sql.ref(`${table}.project_id`)}))`
}

/** Состояние по началу ближайшей задачи `start` (null — задач нет) и местному «сейчас» `now`. */
function stateByStart(start: RawBuilder<unknown>, now: RawBuilder<unknown>) {
  // Значения состояний — параметрами, как все значения фильтра (filters/compile.ts): текст
  // запроса не содержит значений из белого списка поля.
  const state = (value: NextTaskState) => sql`cast(${value} as text)`
  return sql<NextTaskState>`(case
    when ${start} is null then ${state('none')}
    when ${start} < ${now} then ${state('overdue')}
    when ${start} < cast(${now} as date) + 1 then ${state('today')}
    else ${state('future')} end)`
}
```
- Что делает: начало задачи на день считается концом её дня. Тогда состояние определяется одним сравнением начала ближайшей задачи с «сейчас» в поясе проекта: раньше — просрочена, до конца сегодняшнего дня — сегодня, позже — будущая, задач нет — нет. «Сейчас» — момент запроса из часов процесса API, пояс — `project.timezone`.
- Почему здесь: спецификация определяет метку («Сегодня» — задача на сегодня, время которой ещё не прошло, или задача на день; прошедшая — просрочена; всё — в часовом поясе проекта). Одно правило нужно ответу, фильтру и сортировке, поэтому оно в одном модуле. Значения — параметрами: этого требует тест построителя фильтра (`apps/api/src/filters/lists.test.ts`, «только параметризованный SQL»).
- Без него: по UTC сделка с задачей на день после 22:00 UTC (полночь по Киеву) ещё сутки показывалась бы «сегодня». Выполненная задача делала бы сделку просроченной навсегда.
- Требование: [Done when](issues/07-next-task-label-and-column.md#done-when), пункты 1 и 5
- Риски и пробелы test-ов: тест полуночи — только в марте (UTC+2). Переход на летнее время отдельно не проверен. Мутанты «без `done_at is null`» и «пояс UTC» красные (записано в «Результат» тикета).

## PR #115 · 11 — Колокольчик CRM: напоминание о задаче и «вам призначили задачу»

### 9. Запись «вам призначили»: одна функция для одной задачи и для массовой передачи

Code: `apps/api/src/notifications/notifications.ts:51-70` · key lines: 57, 64, 65
```ts
export async function notifyTaskAssignment(
  db: Kysely<Database>,
  assignment: TaskAssignment,
): Promise<void> {
  const taskIds = [...new Set(assignment.taskIds)]
  const [first] = taskIds
  if (first === undefined || assignment.recipientId === assignment.actorId) return
  await db
    .insertInto('notification')
    .values({
      project_id: assignment.projectId,
      user_id: assignment.recipientId,
      kind: 'task_assigned' satisfies NotificationKind,
      task_id: taskIds.length === 1 ? first : null,
      count: taskIds.length,
      actor_user_id: assignment.actorId,
      actor_api_key_id: assignment.actorApiKeyId,
    })
    .execute()
}
```
- Что делает: пишет одно уведомление новому ответственному. Себе не пишет. Одна задача — со ссылкой на неё; несколько — «вам передали N задач» без ссылки. Автор — пользователь или ключ API.
- Почему здесь: тикет требует, чтобы функция экспортировалась из `apps/api/src/notifications/`: массовая передача (тикет 09) пишет через неё, не правя модуль. Проверка «себе — нет» внутри функции, чтобы ни один вызывающий её не забыл.
- Без него: тикету 09 пришлось бы повторять форму уведомления. Форму держит и база: проверки `notification_task_or_count` и `notification_assigned_shape` в миграции 0038.
- Требование: [Что сделать](issues/11-bell-and-reminders.md#что-сделать), пункт 3
- Риски и пробелы test-ов: массовая передача проверена прямым вызовом функции; маршрута массовой передачи ещё нет (тикет 09).

## PR #117 · 08 — Окно «Запланувати наступну задачу» и подсказка после выигрыша

### 10. Хук «виконано» предлагает следующую задачу

Code: `apps/web/src/components/task-form/use-complete-task.ts:30-45` · key lines: 33, 37, 38
```ts
): UseMutationResult<Task, unknown, CompleteTaskVariables> {
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const offerNextTask = useOfferNextTask()
  return useMutation({
    mutationFn: ({ taskId, result }: CompleteTaskVariables) =>
      api.complete(projectId, taskId, result),
    onSuccess: (task, { offerNext = true }) => {
      if (offerNext) offerNextTask(projectId, task)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
    },
  })
}
```
- Что делает: после ответа API хук передаёт выполненную задачу в окно через контекст (`next-task-offer.ts`). Переменная `offerNext: false` отключает предложение: так сделает массовое «виконано» экрана «Задачі», и так делает форма при смене «Результату» у уже выполненной задачи.
- Почему здесь: спецификация (раздел «Волны», файлы волны 4) записывает, что «виконано» во всех местах идёт через один хук `useCompleteTask` и тикет 08 подключает окно только в нём. Тогда окно работает из формы, «Фокуса», окна метки и будущего списка задач без правок в них.
- Без него: окно пришлось бы подключать в каждом месте отдельно. «Фокус» и окно метки вне файлов тикета.
- Требование: [Что сделать](issues/08-next-task-prompt-and-won-hint.md#что-сделать), пункт 1
- Риски и пробелы test-ов: колбэк `onSuccess` задан в `useMutation`, а не в `mutate`, поэтому он срабатывает и после того, как строка «Фокуса» исчезла. Мутант «без условия `offerNext`» красный.

## PR #119 · 09 — Экран «Задачі»: список с фильтрами, колонки, массовые «виконано» и «передати»

### 11. Изменение, история, события и одно уведомление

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
- Требование: [Done when](issues/09-tasks-list-screen.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: история и события пишутся по одной задаче за раз, это до 500 пар запросов в одной транзакции. Время при 500 задачах не измерено.

## PR #121 · 10 — Календарь задач: день, неделя, месяц, перетаскивание

### 12. Перенос сохраняет длительность

Code: `apps/web/src/components/task-calendar/task-move.ts:81-114` · key lines: 92, 96, 104, 106, 107, 111
```ts
export function taskMove(task: DayColumnTask, target: TaskDropTarget): TaskChange {
  const span = Math.max(daysBetween(task.startDate, task.endDate), 0)
  if (target.time === undefined) {
    const shift = daysBetween(task.startDate, target.date)
    return {
      startDate: target.date,
      startTime: task.startTime,
      endDate: addDays(task.endDate, shift),
      endTime: task.endTime,
    }
  }
  if (target.time === null) {
    return {
      startDate: target.date,
      startTime: null,
      endDate: addDays(target.date, span),
      endTime: null,
    }
  }
  const start = toMs(target.date, target.time)
  if (task.startTime !== null && task.endTime === null) {
    return { startDate: target.date, startTime: target.time, endDate: target.date, endTime: null }
  }
  const duration =
    task.startTime !== null && task.endTime !== null
      ? Math.max(toMs(task.endDate, task.endTime) - toMs(task.startDate, task.startTime), 0)
      : DEFAULT_DURATION_MINUTES * 60_000
  return {
    startDate: target.date,
    startTime: target.time,
    endDate: dateOf(start + duration),
    endTime: timeOf(start + duration),
  }
}
```
- Что делает: считает тело `PATCH /v1/tasks/:id` — всегда четыре поля периода. Бросок на время ставит начало туда, а конец — через ту же длительность, даже через полночь. Строка «Без часу» снимает время и сохраняет число дней задачи. Клетка месяца меняет только день. Задача без времени на сетке получает 30 минут — `DEFAULT_DURATION_MINUTES` формы задачи. Дата и время считаются «наивными», через UTC, как в черновике формы.
- Почему здесь: тикет требует «длительность сохраняется» и «в строку «без часу» — снимает время». Почему задача без времени получает именно длительность новой задачи формы — не записано: тикет этого не оговаривает.
- Без него: перенос с 10:00–11:30 на 15:00 отправил бы конец 11:30, раньше начала, и API отказал бы.
- Требование: [Done when](issues/10-tasks-calendar.md#done-when), пункт 2
- Риски и пробелы test-ов: переход на летнее время не проверен. Расчёт «наивный» и сдвига на час не делает — так задумано, как в форме.

## PR #123 · 13 — Приёмка: задачи от карточки до колокольчика и ключа API

### 13. Менеджер сценария выбирается по меткам сделок seed

Code: `apps/api/src/acceptance/crm-tasks.acceptance.test.ts:273-290` · key lines: 275, 276, 281, 284, 286
```ts
    // «Сегодня» — задача на день или со временем не раньше чем через 20 минут: метка не
    // станет «просрочено», пока сценарий дойдёт до шага 3.
    const soon = new Date(Date.now() + 20 * MINUTE)
    const todayDeal = todayDeals.find(
      (d) =>
        d.nextTask?.startTime === null ||
        (localDate(soon) === today && (d.nextTask?.startTime ?? '') >= localTime(soon)),
    )
    if (!none[0] || !future[0] || !todayDeal) return null
    for (const deal of overdue) {
      const open = await tasks(admin, { deal: deal.id })
      const due = open.filter((t) => t.startDate <= today)
      const only = due[0]
      if (due.length === 1 && only && only.ownerId === ownerId) {
        return {
          none: none[0],
          future: future[0],
          today: todayDeal,
```
- Что делает: для менеджера команды 1 ищет сделки воронки ALPI с метками none, future и today. Для today годится только задача на день или задача, которая начнётся не раньше чем через 20 минут. Затем ищет просроченную сделку, у которой ровно одна открытая задача не позже сегодня и её ответственный — этот же менеджер. Если что-то не нашлось — `null`, и проверяется следующий менеджер.
- Почему здесь: метки seed случайны (`apps/api/src/seed/tasks-plan.ts`, `labelSlot`), а шаг 3 тикета требует четыре сделки seed с разными метками. Порог в 20 минут — замечание раннего обзора о зависимости от времени суток. Сама величина 20 минут нигде не обоснована.
- Без него: при неудачном seed шаг 3 падал бы не на защите, а на данных. Ещё он падал бы, если «сегодняшняя» задача успела бы стать просроченной. Или после «виконано» ближайшей осталась бы вторая сегодняшняя задача, а не новая — на послезавтра.
- Требование: [Что сделать](issues/13-acceptance-e2e.md#что-сделать), шаг 3
- Риски и пробелы test-ов: если ни у одного из `seed.manager02…05` нет всех четырёх меток, `beforeAll` падает с сообщением «ни у одного менеджера команды 1 нет сделок со всеми метками». Около полуночи по Киеву «сегодняшняя» задача со временем не выбирается, остаются только задачи на день.

## PR #126 · 14 — Ответственным задачи можно назначить любого действующего участника проекта

### 14. Участие в проекте — единственная проверка нового ответственного

Code: `apps/api/src/tasks/store.ts:240-250` · key lines: 241, 247, 249
```ts
export async function checkTaskOwner(ctx: TaskContext, ownerId: string): Promise<Result<null>> {
  if (!taskOwnerAllowed(ctx)) return refuse(403, 'PERMISSION_DENIED', { path: 'ownerId' })
  const member = await ctx.db
    .selectFrom('project_member')
    .select('user_id')
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', ownerId)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(null) : refuse(422, 'OWNER_NOT_MEMBER')
}
```
- Что делает: роль с правом «задачі: бачити» может назначить ответственным любого. `taskOwnerAllowed` больше не смотрит на охват записи. Новый ответственный должен быть действующим участником этого проекта — при создании задачи, при одиночной и при массовой передаче. Отключённый участник и пользователь другого проекта получают `422 OWNER_NOT_MEMBER`. `GET /v1/tasks/owners?for=write` теперь отдаёт всех действующих участников, а `for=filter` по-прежнему сужен охватом чтения.
- Почему здесь: `checkTaskOwner` зовут `tasks.ts` (создание и PATCH) и `bulk.ts` («Передати»), поэтому правило одно для всех трёх путей. Сама передача по-прежнему требует права менять текущую задачу: `writableTask` и `taskWritePredicate` не менялись. Ключ API подчиняется тому же правилу (решение владельца 2026-12-03).
- Без него: менеджер с охватом «свои» назначал только себя — на любого другого получал `403 PERMISSION_DENIED`. А внешний ключ `task_owner_fkey` без проверки участия пропустил бы отключённого участника.
- Требование: [Что сделать](issues/14-assign-any-member.md#что-сделать), пункты 1, 2 и 4; [Done when](issues/14-assign-any-member.md#done-when), пункт 2
- Риски и пробелы test-ов: на отключённого или чужого менеджер «свои» раньше получал `403`, теперь `422`, как администратор. Пункт 2 «Done when» тикета говорит «400/403, как сейчас»; решения владельца о коде ответа нет (замечание проверки, low). Календарь «Задачі» читает `for=write` как «чьи задачи можно менять» — открытый стык с тикетом 10, шаг 16. Мутант «вернуть охват записи» даёт 9 красных тестов. Экраны Playwright проверены только в CI.

## PR #127 · 15 — Полировка вида задач как в Pipedrive

### 15. Короткий блок календаря — не тоньше строки

Code: `apps/web/src/components/task-calendar/day-column.tsx:66-72` · key lines: 70, 72
```tsx
/**
 * Блок не короче одной строки текста (тикет crm-tasks/15): 30 минут — 20 px сетки (40 px в час,
 * day-column.css), а строка блока — 18 px текста и 2 px рамки. Задача на 15 минут — не полоска.
 */
const MIN_BLOCK_MINUTES = 30
/** Короче часа — время и название в одну строку с обрезкой, как в Pipedrive. */
const SHORT_BLOCK_MINUTES = 60
```
- Что делает: самый короткий блок на сетке — 30 минут, то есть 20 px при 40 px в час; было 20 минут и 13 px. Блок короче часа получает класс `day-column__block--short`: одна строка с обрезкой «…». Это одна из пяти правок тикета. Остальные четыре: дата ближайшей задачи рядом с меткой в колонке «Наступна задача» списка сделок; «Типи задач» — таблица, строка на тип; окно «Колонки» появляется без нарастания прозрачности; место строки «Вибрано» зарезервировано, а списки «Тип» и «Відповідальний» закрываются выбором и щелчком вне.
- Почему здесь: та же колонка `DayColumn` рисует «День» и «Тиждень» календаря и день в форме задачи. Минимум задан в минутах, а не высотой в CSS: по этим же минутам `blockLanes` раскладывает пересекающиеся задачи по дорожкам. Блок, растянутый только в CSS, лёг бы поверх соседа.
- Без него: задача на 15 минут — полоска 13 px с обрезанным временем и без названия.
- Требование: [Done when](issues/15-view-polish.md#done-when), пункт 2; [Что сделать](issues/15-view-polish.md#что-сделать)
- Риски и пробелы test-ов: задачи 10:00–10:15 и 10:15–10:45 теперь пересекаются как блоки и встают рядом. Высоту в px тест считает из процента сетки (jsdom не верстает); 20 px показал замер Playwright. По правке окна «Колонки» проверка нашла: правило `background: var(--surface)` ничего не меняет, фон уже задан в `ui.css`, работает только анимация. Прозрачность, которую видел владелец, исполнитель не воспроизвёл — это ручной пункт владельца. Общий `MultiFilter` закрывается выбором и в календаре; при выборе с клавиатуры фокус уходит в начало страницы.

## 16. Стыки между Ticket-ами

Тикеты эпика передают друг другу таблицы, функции охвата, маршруты API, хуки и окна клиента, данные seed. Таблицы под RLS (тикет 01) — основа всего: на них стоят типы задач (02), охват (03), API (04) и задачи `pnpm seed` (12). Охват задач (03) — одно место для правила «кто что видит»: его берут API (04), история ленты (06), метка (07), массовые действия (09) и колокольчик (11). API задач (04) несёт форму (05), а форма даёт остальным экранам окно `TaskDialog`, хук `useCompleteTask` и колонку дня `DayColumn`. Хук «виконано» — единственное место окна «следующая задача» (08). Функция уведомления (11) пишет «вам передали N задач» для массовой передачи (09). На всём этом и на данных `pnpm seed` (12) стоит приёмка (13). Ручная приёмка тикета 13 владельцем дала тикеты 14 (правило назначения) и 15 (вид задач).

Три передачи не доделаны. Хук «виконано» не сбрасывает кэш меток сделок. Задача, закрытая ключом API, приходит в историю записи без автора. Календарь (10) читает список `for=write` в прежнем смысле, хотя тикет 14 его расширил.

- 01 → 02: таблица `task_type` под RLS, название уникально среди неархивных — API типов и стартовый набор · done: yes
- 01 → 03: таблица `task` с ответственным `owner_id` — охват по ответственному · done: yes
- 01 → 04: таблицы `task` и `task_contact`, проверки данных в базе, списки столбцов для вставки и правки, история задачи при удалении — API задач и корзина · done: yes
- 01 → 12: таблицы задач — seed пишет задачи прямой вставкой, без событий и строк истории · done: yes
- 02 → 04: типы задач проекта — задача создаётся с типом своего проекта · done: yes
- 02 → 05: `GET /v1/task-types` и значок типа `TaskTypeIcon` — выбор типа в форме · done: yes
- 02 → 12: стартовые типы для проектов, созданных служебной `createProject` из `@alpi/db` (`pnpm seed`, стенд e2e) — seed ставит их своим кодом · done: yes
- 03 → 04: `taskReadPredicate`, `taskInScope`, `taskOwnerAllowed`, `taskDealLinkAllowed` и четыре условия проверки PR #105 (корзину отсекает запрос, передача — запись в текущую задачу, отключённого участника не назначить, ключ «свои»/«команда» задач не видит) · done: yes
- 03 → 06: `taskReadPredicate` — ветка `task` ленты показывает только задачи в охвате · done: yes
- 03 → 07: охват чтения задач — окно метки показывает «задача поза вашим охопленням» без темы · done: yes
- 03 → 09: охват записи — массовое действие читает только задачи, которые роль может менять · done: yes
- 03 → 11: охват чтения — в колокольчике видна только задача в охвате · done: yes
- 04 → 05: `/v1/tasks`, `complete`, `reopen` и `GET /v1/tasks/owners?for=write` — сохранение формы и выбор ответственного · done: yes
- 04 → 06: список задач записи и удаление в корзину — блок «Фокус» и история · done: yes
- 04 → 06: автор выполнения задачи ключом API — строка истории ленты · done: no — в `task` нет столбца ключа выполнения; такая задача показывается от имени «Система» (замечание проверки PR #113)
- 04 → 09: `checkTaskOwner`, `TASK_LOGGED_FIELDS` и `emitTaskEvent` — массовые действия пишут историю и события как одиночные · done: yes
- 04 → 11: смена ответственного в `tasks.ts` — «вам призначили» пишется той же транзакцией · done: yes
- 04 → 13: события `task.created`, `task.updated`, `task.completed` и задачи ключом — шаг 9 приёмки на тестовом вебхуке · done: yes
- 05 → 06: `TaskDialog` и `useCompleteTask` — «Фокус» открывает и закрывает задачи · done: yes
- 05 → 07: хук `useCompleteTask` — метка сделки пересчитывается после «виконано» из любого места · done: no — хук сбрасывает только кэш задач и ленты (замечание проверки PR #114); задача, закрытая из формы, «Фокуса» или экрана «Задачі», обновит метку при следующем запросе канбана или списка
- 05 → 08: хук `useCompleteTask` — единственное место, где подключено окно «Запланувати наступну задачу» · done: yes
- 05 → 10: колонка дня `DayColumn` — день и неделя календаря · done: yes
- 05 → 11: окно `TaskDialog` — клик по уведомлению открывает задачу · done: yes
- 07 → 08: окно метки с «виконано» и «+ Заплануй задачу» — после «виконано» в метке появляется окно «следующая задача» · done: yes
- 08 → 09: `offerNext: false` для массового «виконано»; массовое «виконано» идёт маршрутом `POST /v1/tasks/bulk` мимо хука, и окно «следующая задача» не появляется · done: yes
- 11 → 09: `notifyTaskAssignment` — одно уведомление «вам передали N задач» при массовой передаче · done: yes
- 09 → 10: экран «Задачі» с выключенной кнопкой «Календар» и фильтрами типа и ответственного — календарь · done: yes
- 11 → 13: функция фоновой задачи `task-reminders` — шаг 8 проверяет напоминание с подменённым временем, без ожидания 15 минут · done: yes
- 12 → 13: сделки seed с четырьмя метками у менеджеров команды 1 — шаг 3 приёмки · done: yes
- 09 → 13: быстрые фильтры, массовые «Виконано» и «Передати» — шаг 6 в автотесте и в `pnpm e2e` · done: yes
- 10 → 13: перетаскивание в календаре — шаг 7 в автотесте и в `pnpm e2e` · done: yes
- 13 → 14: шаг 6 приёмки «Передати» — массовую передачу теперь делает сам менеджер с охватом «свои», без тимлида · done: yes
- 14 → 10: `GET /v1/tasks/owners?for=write` теперь значит «кого можно назначить», а календарь `apps/web/src/routes/tasks/calendar/` по-прежнему читает его как «чьи задачи можно менять» для перетаскивания · done: no — касается только своих ролей, где охват чтения задач шире охвата записи: календарь предложит перетащить чужую видимую задачу, а сервер откажет; предложен отдельный тикет
- 13 → 15: пять замечаний владельца к виду задач с ручной приёмки тикета 13 — дата в колонке «Наступна задача», короткий блок календаря, таблица «Типи задач», окно «Колонки», строка «Вибрано» и списки фильтров; ручная проверка владельцем ещё открыта · done: yes

## Итог

CRM ведёт задачи как наш Pipedrive. Задачу ставят в карточке сделки (вкладка «Задача») или окном, справа виден день ответственного. Над историей сделки, контакта и организации стоит блок «Фокус», выполненные и удалённые задачи попадают в историю. На канбане и в списке у открытой сделки есть метка следующей задачи, в списке — колонка «Наступна задача» с сортировкой и фильтром. После «виконано» CRM предлагает следующую задачу, после выигрыша — задачу через 3 месяца; сама она задач не создаёт. Экран «Задачі» даёт список с быстрыми периодами, фильтрами и массовыми «Виконано» и «Передати», а также календарь день/неделя/месяц с перетаскиванием. Колокольчик напоминает о задаче и сообщает о назначенной. Ключом API задачи создаются, меняются и закрываются, события `task.*` уходят на вебхуки. После приёмки владельцем ответственным задачи можно назначить любого действующего участника проекта, а охват решает только, какие задачи видны и меняются (тикет 14). Вид задач доведён до Pipedrive по пяти замечаниям владельца (тикет 15).

Главные решения. Изоляция проектов — RLS на трёх таблицах и права роли приложения по спискам столбцов. Правило «кто какую задачу видит и меняет» живёт в одном модуле `apps/api/src/tasks/scope.ts`, и его берут все потребители. История и событие пишутся той же транзакцией, что изменение. Метка следующей задачи не хранится: состояние считается одним выражением SQL в поясе проекта, и его используют ответ, фильтр и сортировка. «Виконано» во всём клиенте идёт через один хук. Уведомление «вам призначили» пишет одна функция и для одной задачи, и для массовой передачи.

Остались долги. Хук «виконано» не сбрасывает кэш меток. Задача, закрытая ключом, в истории без автора. «Сьогодні» и «просрочено» в «Фокусе» и календаре считаются по часам браузера, а не в поясе проекта. Выгрузка CSV отдаёт колонку «Наступна задача» пустой. Экран «Задачі» запрашивает подписи сделок, людей и организаций по одной записи (до ~2000 запросов при 1000 задач). Организация задачи проверяется без права роли «организации: смотреть». Блок 15-минутной задачи в календаре высотой 10 px, в узкой дорожке недели не видно темы. Переход на летнее время нигде не проверен. Календарь читает `for=write` как «можно менять», хотя после тикета 14 это «можно назначить». Дата в колонке «Наступна задача» без года. Решено без владельца и ждёт подтверждения: читать типы — право «задачі: смотреть», менять — «воронки и этапы»; значки типов взяты из `spec.md` и не сверены с Pipedrive; массовые действия — право «задачі: змінювати» без права массовых операций; курсор сортировки «Наступна задача» несёт начало скрытой задачи; задача через полночь попадает в строку «Без часу»; на отключённого или чужого ответственного API отвечает `422`, а не `403`, как написано в тикете 14.

## Проверка

Эпик целиком проверяет тикет 13. Автотест `apps/api/src/acceptance/crm-tasks.acceptance.test.ts` проходит 10 шагов сценария приёмки владельцем на настоящем API, данных `pnpm seed`, ключе API и тестовом вебхуке — exit 0, 10 тестов. `pnpm e2e --project crm-tasks` проходит экраны шагов 2, 3, 6, 7 и 8 в Playwright — exit 0, 5 тестов; шаги 1, 4, 5, 9 и 10 проверены только через API. `pnpm verify` — exit 0, 152 файла, 1921 тест; `gate fast` — exit 0. Две мутации кода приложения красят приёмку: без охвата в списке задач (`list.ts`) — красные шаги 6, 8 и 10; без условия «не выполнена» в метке (`next-task.ts`) — красные шаги 3, 4 и 9.

Каждый PR эпика до слияния прошёл проверку с вердиктом `VERIFIED`, глубина low. PR #102, #105, #108 и #115 — ещё и расширенную проверку (`MAX-REVIEW: VERIFIED`). Проверяющий PR #123 не запускал локально `pnpm e2e` и `pnpm verify` и опирается на зелёный CI на голове. Мутацию метки (шаг 3) он не повторял.

Волна 9 после ручной приёмки владельцем. PR #126 (тикет 14): `pnpm vitest run` по `apps/api/src/tasks/` и приёмке — exit 0, 98 тестов; шаг 6 приёмки теперь делает сам менеджер «свои». Проверяющий повторил мутант «вернуть охват записи» — exit 1, 9 красных тестов; `pnpm e2e` локально не запускал. PR #127 (тикет 15): `pnpm verify` — exit 0, 1929 тестов (первый прогон упал на взаимоблокировке базы в файле вне диффа, повтор зелёный); `pnpm e2e --project crm-tasks` — exit 0, 5 тестов. Восемь мутантов красные, скриншоты Playwright пяти мест в двух темах просмотрены. Оба PR — вердикт `VERIFIED`, `gate fast` — exit 0. Ручную проверку пяти правок вида, и прежде всего прозрачности окна «Колонки» в браузере владельца, эта история не фиксирует.

## Проверить себя

1. Почему охват задач проверяет право «задачи: смотреть» внутри `taskReadPredicate`, а не оставляет это маршруту?
   - Ответ: охват берут места без `requirePermission('tasks', 'view')` — метка сделки и уведомления. Без проверки внутри роль без права на задачи при охвате «все» увидела бы их в метке сделки.
   - Строки: `apps/api/src/tasks/scope.ts:56-62`
2. Почему задача на день в метке следующей задачи считается начавшейся в конце своего дня?
   - Ответ: тогда одно сравнение начала ближайшей задачи с «сейчас» в поясе проекта даёт все состояния: задача на день сегодня — «сегодня», а не «просрочена» с полуночи. Одно и то же выражение нужно ответу, фильтру и сортировке.
   - Строки: `apps/api/src/deals/next-task.ts:35-58`
3. После тикета 14 менеджер «свои» передал свою задачу коллеге. Почему он не может сразу вернуть её себе?
   - Ответ: передача — это изменение задачи, а задача коллеги уже вне его охвата. `writableTask` отвечает `404` раньше, чем запрос дойдёт до `checkTaskOwner`: тикет 14 расширил, кого можно назначить, но не какие задачи можно менять.
   - Строки: `apps/api/src/tasks/store.ts:203-213`, `apps/api/src/tasks/store.ts:240-250`
