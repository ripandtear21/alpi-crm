# Code story — crm-tasks 04: API задач /v1 (сессией и ключом) и события task.*

Kind: pr · Epic: crm-tasks · Ticket: 04 · PR: #108 · Language: ru

## 1. Что было не так

Таблицы задач (тикет 01), типы (02) и охват (03) есть, но API задач не было: ни экран, ни автоматизация ключом не могли создать, изменить или закрыть задачу, события `task.*` не уходили, удалённую задачу нельзя было вернуть из «Кошика». Ревью тикета 03 оставило четыре условия для API: корзину отсекает сам запрос; передача — запись в текущую задачу и новый ответственный в охвате; отключённого участника назначить нельзя; ключ с охватом «свои» и «команда» задач не видит.
- Требование: [Что сделать](../issues/04-tasks-api-events.md#что-сделать), [API и события (тикет 04)](../spec.md#api-и-события-тикет-04)

## 2. Задача для изменения: 404 вне чтения, 403 без записи

Code: `apps/api/src/tasks/store.ts:203-214` · key lines: 208, 209, 212
```ts
export async function writableTask(
  ctx: TaskContext,
  id: string,
  trash: 'live' | 'any' = 'live',
): Promise<Result<TaskRow>> {
  const row = await findTask(ctx, id, { lock: true })
  if (!row || (trash === 'live' && row.deleted_at !== null) || !taskInScope(ctx, row, 'read')) {
    return refuse(404, 'TASK_NOT_FOUND')
  }
  if (!taskInScope(ctx, row, 'write')) return refuse(403, 'PERMISSION_DENIED')
  return ok(row)
}
```
- Что делает: каждое изменение (PATCH, закрыть, открыть, удалить, восстановить, стереть) читает строку `FOR UPDATE`; вне охвата чтения или в корзине — 404, как несуществующая; в охвате чтения, но не записи — 403. Восстановление и стирание берут строку и из корзины (`any`).
- Почему здесь: спецификация, «Права»: охват чтения и записи отдельно, как у сделок; «корзину условие охвата не трогает» — записано в `tasks/scope.ts` тикета 03, поэтому `deleted_at` проверяется здесь.
- Без него: менеджер с охватом записи «свои» и чтения «все» менял бы и удалял задачи, которые только видит.
- Требование: [Права (тикет 03)](../spec.md#права-тикет-03), [Done when](../issues/04-tasks-api-events.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант «без проверки записи» красит тест «задачу в охвате чтения, но не записи… — 403» (PATCH ответственного и темы, закрытие, DELETE).

## 3. Ответственный: охват записи и действующий участник

Code: `apps/api/src/tasks/tasks.ts:157-167` · key lines: 158, 164, 166
```ts
async function checkOwner(ctx: TaskContext, ownerId: string): Promise<Result<null>> {
  if (!taskOwnerAllowed(ctx, ownerId)) return refuse(403, 'PERMISSION_DENIED', { path: 'ownerId' })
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
- Что делает: новый ответственный — в охвате записи задач роли (иначе 403 с `details.path = ownerId`) и действующий участник проекта (иначе 422, как у сделок). Вызывается при создании и при смене ответственного; вместе с `writableTask` это «передача = запись в текущую задачу И новый ответственный в охвате».
- Почему здесь: условия ревью тикета 03 записаны в комментарии `tasks/scope.ts` (`taskOwnerAllowed`): «участник ли он проекта и не отключён ли — проверяет вызывающий (тикет 04); task_owner_fkey отключённого пропустит».
- Без него: задачу можно было бы назначить отключённому участнику — база это пропускает.
- Требование: [Done when](../issues/04-tasks-api-events.md#done-when), пункт 3
- Риски и пробелы test-ов: мутанты «без охвата ответственного» и «без проверки отключённого» красят тесты охвата. Ключ без `ownerId` получает 400 ещё раньше (`prepare`, решение без владельца в «Результат»).

## 4. Все проверки — до первой записи

Code: `apps/api/src/tasks/tasks.ts:258-266` · key lines: 258, 262, 264
```ts
  if (ownerId !== before?.owner_id) {
    const owner = await checkOwner(ctx, ownerId)
    if (!owner.ok) return owner
  }
  if (values.deal_id !== null && values.deal_id !== before?.deal_id) {
    if (!(await taskDealLinkAllowed(ctx, values.deal_id))) {
      return refuse(403, 'PERMISSION_DENIED', { path: 'dealId' })
    }
  }
```
- Что делает: `prepare` проверяет только то, что меняется: ответственного, сделку (охват сделок, `taskDealLinkAllowed` тикета 03), организацию и людей; вставка и правка идут после неё.
- Почему здесь: ответ 4xx фиксирует транзакцию запроса (`emit.ts`: «отказ (4xx фиксирует транзакцию запроса, middleware/project-context.ts) не оставил события»), поэтому отказ не должен ничего успеть записать.
- Без него: отказ после частичной записи оставил бы строку, людей задачи или событие.
- Требование: [Общие правила для всех тикетов](../spec.md#общие-правила-для-всех-тикетов), [Done when](../issues/04-tasks-api-events.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: тест «люди и организация» сверяет число задач до и после отказов; тест «отказ запроса (403, 422) события не оставляет» — строку и события. Проверка сделки — только при её смене: задача, чья сделка ушла из охвата позже, правится без новой проверки. Отвязка от сделки (`dealId: null`) охват сделки не проверяет — сознательно, см. раздел «Что сознательно не меняли».

## 5. Люди задачи: охват контактов роли, как у сделки

Code: `apps/api/src/tasks/tasks.ts:187-207` · key lines: 190, 198, 199, 201
```ts
async function checkContacts(ctx: TaskContext, ids: readonly string[]): Promise<Result<null>> {
  if (ids.length === 0) return ok(null)
  const { read, write } = ctx.permissions.scopes.contacts
  const rows = can(ctx.permissions, 'contacts', 'view')
    ? await ctx.db
        .selectFrom('contact')
        .select('id')
        .where('id', 'in', [...ids])
        .where('project_id', '=', ctx.projectId)
        .where('deleted_at', 'is', null)
        // Слитый контакт скрыт (тикет crm-intake/01): условие охвата отсекает и его.
        .where((eb) => contactScopePredicate(eb, read, ctx.viewer))
        .where((eb) => contactScopePredicate(eb, write, ctx.viewer))
        .orderBy('id')
        .forShare()
        .execute()
    : []
  const found = new Set(rows.map((r) => r.id))
  const missing = ids.find((id) => !found.has(id))
  return missing === undefined ? ok(null) : refuse(404, 'CONTACT_NOT_FOUND', { contactId: missing })
}
```
- Что делает: контакт привязывается к задаче, только если он живой, не слит, в охвате контактов роли и на чтение, и на изменение, а у роли есть право «контакты: смотреть». Контакт вне охвата отвечает тем же 404 `CONTACT_NOT_FOUND` с его id, что и несуществующий. `prepare` передаёт сюда только добавленных людей (строки 278–281): человек, привязанный раньше и позже ушедший из охвата, не мешает менять задачу и его можно отвязать. Строки берутся `FOR SHARE`: удаление контакта (`writableContact` в `contacts/contacts.ts` берёт строку `FOR UPDATE`) ждёт конца транзакции задачи.
- Почему здесь: ревью PR (доработка 1): менеджер с охватом контактов «свои» по 201 или 404 узнавал, есть ли невидимый ему контакт, и привязывал его к своей задаче. Образец — привязка контакта к сделке, `liveContact(..., 'bind')` в `deals/deals.ts`.
- Без него: чужой контакт становился видимым через задачу, а слитый — привязывался вместо живого.
- Требование: [Права (тикет 03)](../spec.md#права-тикет-03), [Что сделать](../issues/04-tasks-api-events.md#что-сделать), пункт 1
- Риски и пробелы test-ов: старый код красит пять тестов раздела «люди задачи — по охвату контактов роли»; пять мутантов (без условия чтения, без условия изменения, без обоих, без права «смотреть», проверка всех людей, а не добавленных) — каждый красит хотя бы один тест. Гонка «удаление контакта во время привязки» тестом не покрыта: её закрывает блокировка строки.

## 6. История и событие — той же транзакцией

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
- Требование: [Что сделать](../issues/04-tasks-api-events.md#что-сделать), пункты 2 и 3
- Риски и пробелы test-ов: тест отката оборачивает `emitTaskEvent` в транзакцию, которая бросает ошибку, — проверяет функцию события, а не обработчик маршрута; отказ маршрута проверяет отдельный тест (пункт 4 выше).

## 7. Событие тонкое: задача, сделка, ответственный

Code: `apps/api/src/events/task-events.ts:19-30` · key lines: 25, 27, 28
```ts
/** Событие `task.<kind>` по состоянию задачи `task` той же транзакцией `author.db`. */
export async function emitTaskEvent(
  author: ChangeAuthor,
  kind: TaskEventKind,
  task: TaskEventState,
): Promise<void> {
  await emitEvent(author, `task.${kind}`, {
    task_id: task.id,
    deal_id: task.deal_id,
    owner_id: task.owner_id,
  })
}
```
- Что делает: одна функция для четырёх типов; факты — id задачи, сделки (или null) и ответственного после изменения, автор — в `actor` (`emit.ts`). Каталог (`packages/shared/src/events/index.ts`) получил типы `task.*`, сущность `task` и вид факта `user` (id, не null).
- Почему здесь: тикет, пункт 3, называет образец `deal-events.ts` и состав «id задачи, сделки, ответственного, автор изменения».
- Без него: автоматизация не узнала бы о задачах без опроса API.
- Требование: [Что сделать](../issues/04-tasks-api-events.md#что-сделать), пункт 3
- Риски и пробелы test-ов: тестовый вебхук проверяет подпись и факты пяти событий (с передачей ответственного и сделкой); порядок доставки не обещан — тест сравнивает наборы.

## 8. Список: охват, корзина и курсор по началу

Code: `apps/api/src/tasks/list.ts:57-62` · key lines: 59, 60
```ts
const START = sql`task.start_date + coalesce(task.start_time, time '00:00')`
const START_KEY: SortKey = {
  order: sql`((${START}) at time zone 'UTC')`,
  text: sql<string>`to_char(${START}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  cast: 'timestamptz',
}
```
- Что делает: начало задачи — дата и время (задача на день — как 00:00), переведённое в `timestamptz` «как есть», чтобы значение в курсоре и в сравнении `afterPosition` было одним и тем же; при равном начале — по id. Сам запрос отбирает `deleted_at is null` и `taskReadPredicate(ctx)` (строки 88–89).
- Почему здесь: тикет — «сортировка по началу; курсоры как у сделок»; курсор сделок — пара «значение, id» (`filters/page.ts`).
- Без него: строки с равным началом терялись бы или повторялись между страницами.
- Требование: [Done when](../issues/04-tasks-api-events.md#done-when), пункт 5
- Риски и пробелы test-ов: тест листает страницами по 1, 2 и 3 строки: в один день — четыре задачи с одним временем и две задачи на день. «Просрочено» считается по `now()` базы в часовом поясе проекта (строки 112–119); тест берёт даты ±2 дня в своём проекте, чтобы не зависеть от часа запуска.

## 9. Вкладка «Задачі» в корзине

Code: `apps/api/src/trash/routes.ts:254-255` · key lines: 255
```ts
        .where('task.deleted_at', 'is not', null)
        .where(taskReadPredicate({ permissions, viewer }))
```
- Что делает: `GET /v1/trash?type=task` показывает удалённые задачи в охвате чтения задач; кто удалил — пользователь или название ключа. Восстановить и стереть — `/v1/tasks/:id/restore` и `…/permanent`, только сессией; очистка через 30 дней — `TASK_PURGER` (`trash/purgers.ts`). Экран — `TYPES` в `trash-page.tsx`, путь — `trashItemPath` в `lists-api.ts`.
- Почему здесь: тикет, пункт 4, называет `trash/routes.ts`, `purgers.ts` и `trash-page.tsx`; `lists-api.ts` — вне списка файлов, правка принята на раннем обзоре.
- Без него: менеджер «свои» видел бы в корзине чужие удалённые задачи.
- Требование: [Что сделать](../issues/04-tasks-api-events.md#что-сделать), пункт 4
- Риски и пробелы test-ов: мутант «без охвата во вкладке» красит тест «чужая задача в корзине не видна менеджеру «свои»». Восстановление события не даёт, стирание не пишется в журнал проекта (решения без владельца в «Результат»).

## 10. Что сознательно не меняли

`apps/api/src/tasks/scope.ts` тикета 03 не менялся: всё, что ревью оставило для API, сделано вызывающим кодом. Журнал опасных действий (`packages/shared/src/audit.ts`) и названия записей в «Історії операцій» (`history/titles.ts`) не трогали: откат изменений ключа задачи пропускает как `NOT_UNDOABLE`, как и сказано в спецификации.

Организация задачи проверяется только на «есть в проекте и не в корзине» (`checkOrganization`): у организаций нет охвата роли — `SCOPED_RESOURCES` в `packages/shared/src/permissions.ts` это сделки, контакты, задачи и платежи. Отвязка задачи от сделки (`dealId: null`) охват сделки не проверяет (ревью PR, замечание low): `taskDealLinkAllowed` отказывает и для сделки в корзине или слитой, поэтому проверка при отвязке не дала бы снять задачу с удалённой сделки; сама задача при этом — в охвате записи (`writableTask`), а отвязка не открывает ничего о сделке.

## 11. Как проверено

`pnpm vitest run apps/api/src/tasks` — exit 0, 62 теста. `pnpm verify` — exit 0 (130 файлов, 1727 тестов). Мутант пункта 6 тикета (карточка без охвата) — exit 1, тест «менеджер «свои»…» красный. Восемь мутантов самопроверки (охват записи, охват ответственного, отключённый участник, охват сделки, охват и корзина списка, событие удаления, охват вкладки корзины) — каждый красит хотя бы один тест. `gate fast` — exit 0.

Доработка 1 (охват контактов): `pnpm vitest run apps/api/src/tasks` — exit 0, 68 тестов; `pnpm verify` — exit 0 (130 файлов, 1733 теста; первый прогон упал на двух тестах гонки `webhook-endpoints/catch-up.test.ts` с взаимоблокировкой базы, отдельно и при повторе — зелёные); `gate fast` — exit 0.

## Проверить себя

1. Почему отказ 403 или 422 нельзя вернуть после вставки задачи, хотя запрос отвечает ошибкой?
   - Ответ: ответ 4xx фиксирует транзакцию запроса, поэтому всё записанное до отказа осталось бы; проверки идут до записи.
   - Строки: `apps/api/src/tasks/tasks.ts:258-266`
2. Пользователь с охватом задач «чтение все, запись свои» передаёт задачу администратора себе. Что он получит и почему?
   - Ответ: 403: задача в охвате чтения, но не записи — `writableTask` отказывает раньше, чем проверяется новый ответственный.
   - Строки: `apps/api/src/tasks/store.ts:203-214`
3. Зачем начало задачи в ключе сортировки переводится `at time zone 'UTC'`?
   - Ответ: курсор хранит текст `…Z` и сравнивается как `timestamptz`; без перевода значение строки зависело бы от часового пояса сессии базы и не совпало бы со значением в курсоре.
   - Строки: `apps/api/src/tasks/list.ts:57-62`

## 12. Что нашёл review и что осталось

> VERIFIED; debt: apps/api/src/tasks/tasks.ts:168-177 — checkOrganization не проверяет право роли «организации: смотреть» (по 201/404 ORGANIZATION_NOT_FOUND видно существование организации); проверять can(organizations, view), как контакты в tasks.ts:190.
> Noted: пункт 1 раунда 1 исправлен — tasks.ts:187-207 проверяет охват контактов на чтение и изменение и право «контакты: смотреть»; слитые отсекает contactScopePredicate; вне охвата — тот же 404; в PATCH проверяются только добавленные (tasks.ts:278-281); отказ без изменений и без события.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 47604
>
> Could not verify: четыре из пяти мутантов исполнителя не повторялись (повторён tasks.ts:199 — красный).
> Could not verify: полный pnpm verify во втором раунде не запускался (ci-ok зелёный на 7ffbe97).
> Could not verify: гонка «удаление контакта во время привязки» тестом не покрыта (закрыта FOR SHARE).

Code: `apps/api/src/tasks/tasks.ts:168-177` · key lines: 168

```ts

async function checkOrganization(ctx: TaskContext, id: string): Promise<Result<null>> {
  const row = await ctx.db
    .selectFrom('organization')
    .select('id')
    .where('id', '=', id)
    .where('project_id', '=', ctx.projectId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row ? ok(null) : refuse(404, 'ORGANIZATION_NOT_FOUND')
```
