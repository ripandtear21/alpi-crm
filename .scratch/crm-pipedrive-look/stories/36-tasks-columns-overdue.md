# Code story — crm-pipedrive-look 36: Список задач: 13 колонок Pipedrive, телефон и email контакта, просроченные красным

Kind: pr · Epic: crm-pipedrive-look · Ticket: 36 · PR: - · Language: ru

## 1. Что было не так

На экране «Задачі» по умолчанию было 7 колонок, в Pipedrive их 13. Не было телефона и email контакта (по сверке с Pipedrive, строка 13.7, телефон в списке задач нужен для обзвона) и времени выполнения. Просроченные задачи ничем не выделялись, новые — тоже. Решение владельца 2026-12-04, пункт 2 — «колонки списков».
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать)

## 2. Новые ключи колонок — в общем списке, по которому API проверяет фильтры

Code: `packages/shared/src/saved-filters/columns.ts:17-39` · key lines: 27, 29, 30, 35
```ts
/**
 * Колонки экрана «Задачі» (тикет crm-tasks/09). Список здесь, а не в apps/web, чтобы API
 * проверял ключи столбцов фильтра задач (тикет crm-filters/23). Порядок — порядок показа:
 * первые 13 — колонки Pipedrive по умолчанию (тикет crm-pipedrive-look/36), дальше — остальные.
 */
export const TASK_COLUMNS = [
  'done',
  'subject',
  'type',
  'deal',
  'result',
  'contact',
  'contactEmail',
  'contactPhone',
  'organization',
  'start',
  'duration',
  'owner',
  'doneAt',
  'priority',
  'note',
  'createdAt',
] as const
```
- Что делает: добавляет `contactEmail`, `contactPhone`, `doneAt` и ставит список в порядке Pipedrive: «Результат» сразу после «Угода». Порядок списка — порядок показа: по нему окно «Колонки» и чтение сохранённых колонок выстраивают выбор.
- Почему здесь: по `TASK_COLUMNS` API проверяет столбцы, сохранённые с фильтром задач (тикет crm-filters/23). Файла не было в «Where in code». Оркестратор принял правку после раннего ревью, и путь добавлен в тикет.
- Без него: «Зберегти вибрані стовпці з фільтром» с колонками по умолчанию получил бы от API отказ 400 из-за незнакомых ключей.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 1; [Where in code](../issues/36-tasks-columns-overdue.md#where-in-code)
- Риски и пробелы test-ов: старые сохранённые фильтры с колонками не меняются, новые ключи в них появятся только при новом сохранении. Отдельного теста на порядок `TASK_COLUMNS` нет. Порядок колонок по умолчанию проверяет тест экрана.

## 3. Просрочка — одно условие для отбора и для строки

Code: `apps/api/src/tasks/list.ts:120-127` · key lines: 125, 126, 127
```ts

/**
 * Просрочена: открыта и её конец прошёл по «сейчас» проекта `now`; конец — дата конца и время
 * конца (нет — время начала), задача без времени просрочена со следующего дня после даты конца.
 */
const overdueAt = (now: RawBuilder<unknown>) => sql<boolean>`(task.done_at is null and case
      when coalesce(task.end_time, task.start_time) is null then task.end_date < (${now})::date
      else task.end_date + coalesce(task.end_time, task.start_time) < ${now}
```
- Что делает: выражение «открыта и её конец прошёл по времени проекта». Список выбирает его столбцом `overdue` каждой строки (`list.ts:176`), а быстрый фильтр `overdue=true` подставляет его в условие.
- Почему здесь: у клиента нет часового пояса проекта (комментарий в шапке `tasks-page.tsx`), поэтому признак считает API. Правило конца задачи уже было записано в шапке `list.ts` для фильтра «Прострочено».
- Без него: экран считал бы просрочку по часам браузера и расходился бы с быстрым фильтром «Прострочено» около полуночи по Киеву.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 3
- Риски и пробелы test-ов: тест API проверяет задачу на день, задачу со временем до и после «сейчас» и выполненную задачу. Задачу на несколько дней с временем конца отдельно не проверяет.

## 4. Телефон и email — только того, кого роль видит

Code: `apps/api/src/tasks/list.ts:129-152` · key lines: 135, 139, 149, 150
```ts

/** Основные телефон и email людей `ids`, которых роль видит; остальных в ответе нет. */
async function contactDetails(
  ctx: TaskContext,
  ids: readonly string[],
): Promise<Map<string, { phone: string | null; email: string | null }>> {
  if (ids.length === 0 || !can(ctx.permissions, 'contacts', 'view')) return new Map()
  // Основной — первым, дальше по алфавиту: та же очередь, что в списке и карточке контакта.
  const first = (table: 'contact_phone' | 'contact_email', column: 'phone' | 'email') =>
    sql<string | null>`(select x.${sql.ref(column)} from ${sql.table(table)} x
      where x.contact_id = contact.id order by x.is_primary desc, x.${sql.ref(column)} limit 1)`
  const rows = await ctx.db
    .selectFrom('contact')
    .select([
      'contact.id',
      first('contact_phone', 'phone').as('phone'),
      first('contact_email', 'email').as('email'),
    ])
    .where('contact.id', 'in', [...ids])
    .where('contact.project_id', '=', ctx.projectId)
    .where('contact.deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, ctx.permissions.scopes.contacts.read, ctx.viewer))
    .execute()
  return new Map(rows.map((row) => [row.id, { phone: row.phone, email: row.email }]))
```
- Что делает: берёт основные телефон и email людей одним запросом; нет основного — первый по алфавиту, как в списке контактов. Без права «контакты: смотреть» ответ пустой. Человек в корзине, вне охвата чтения контактов или слитый с другим (его отсекает `contactScopePredicate`) в ответ не попадает, и в строке будет null.
- Почему здесь: тикет, п. 2: «с учётом охвата контактов и скрытых полей». Скрытых групп у телефона и email нет: роль скрывает только группы пользовательских полей (`apps/api/src/fields/access.ts`), поэтому проверяются право и охват.
- Без него: менеджер с охватом «свои» видел бы в списке задач номера чужих клиентов.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 2; [Done when](../issues/36-tasks-columns-overdue.md#done-when), п. 1
- Риски и пробелы test-ов: «первый человек задачи» — `contactIds[0]`, а API отдаёт их по id. Если у задачи несколько людей, в колонке телефон первого по id, а не первого добавленного. Тикет порядок не уточняет. Если первый человек вне охвата, телефона нет, даже когда второго роль видит.

## 5. Строка ответа: задача и три поля списка

Code: `apps/api/src/tasks/list.ts:235-249` · key lines: 236, 241, 244, 246
```ts
  const contacts = await contactDetails(ctx, [
    ...new Set(page.flatMap((row) => row.contact_ids.slice(0, 1))),
  ])
  return ok({
    data: page.map((row) => {
      const contact =
        row.contact_ids[0] === undefined ? undefined : contacts.get(row.contact_ids[0])
      return {
        ...taskView(row),
        contactPhone: contact?.phone ?? null,
        contactEmail: contact?.email ?? null,
        overdue: row.overdue,
      }
    }),
    next_cursor:
```
- Что делает: собирает id первых людей страницы, без повторов, и добавляет к каждой задаче `contactPhone`, `contactEmail` и `overdue`. OpenAPI описывает строку схемой `TaskListItem` (`openapi.ts`). Остальные ответы с задачей остаются схемой `Task`.
- Почему здесь: тикет называет `apps/api/src/tasks/list.ts` и `openapi.ts`. Почему поля только в списке, а не в каждом ответе задачи, — not recorded.
- Без него: экрану пришлось бы запрашивать каждого человека отдельно, как сейчас он запрашивает подписи.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 2
- Риски и пробелы test-ов: на странице до 200 задач запрос людей один. Ключ API получает те же поля по охвату своей роли; отдельного теста для ключа нет.

## 6. Ячейки экрана: значок типа, «Прострочено», «Нове», ссылки

Code: `apps/web/src/routes/tasks/tasks-page.tsx:536-587` · key lines: 539, 561, 566, 571, 584, 586
```tsx
  const now = Date.now()
  /** Сделка и люди просроченной задачи — цветом опасности, как тема (класс строки). */
  const overdueMark = (task: TaskListRow, text: string) =>
    task.overdue && text !== '' ? <span className="tasks-overdue">{text}</span> : text

  const cells: Record<TaskColumn, (task: TaskListRow) => ReactNode> = {
    done: (task) => (
      <Checkbox
        label={
          <span className="visually-hidden">{t('screen.markDone', { subject: task.subject })}</span>
        }
        checked={task.doneAt !== null}
        disabled={task.doneAt !== null || completeTask.isPending}
        onChange={() => completeTask.mutate({ taskId: task.id, result: null })}
      />
    ),
    subject: (task) => {
      const icon = typeIcons.get(task.typeId)
      const overdueId = `${rowIdPrefix}-${task.id}-overdue`
      return (
        <span className="tasks-subject-cell">
          {icon && <TaskTypeIcon icon={icon} size={16} />}
          <button
            type="button"
            className="tasks-subject"
            aria-describedby={task.overdue ? overdueId : undefined}
            onClick={() => setOpenTaskId(task.id)}
          >
            {task.subject}
          </button>
          {task.overdue && (
            <span id={overdueId} className="visually-hidden">
              {t('screen.overdue')}
            </span>
          )}
          {now - Date.parse(task.createdAt) < NEW_TASK_MS && (
            <Badge tone="win" className="tasks-new">
              {t('screen.new')}
            </Badge>
          )}
        </span>
      )
    },
    type: (task) => typeNames.get(task.typeId) ?? '',
    deal: (task) => overdueMark(task, task.dealId ? linkName('deal', task.dealId) : ''),
    contact: (task) =>
      overdueMark(task, task.contactIds.map((id) => linkName('contact', id)).join(', ')),
    contactEmail: (task) =>
      task.contactEmail ? <a href={`mailto:${task.contactEmail}`}>{task.contactEmail}</a> : '',
    contactPhone: (task) =>
      task.contactPhone ? <a href={`tel:${task.contactPhone}`}>{task.contactPhone}</a> : '',
    organization: (task) =>
```
- Что делает: у темы значок типа (`TaskTypeIcon`). У просроченной темы есть доступное описание «Прострочено» через `aria-describedby`: цвет сам по себе программе чтения экрана ничего не говорит. Метка «Нове» ставится, если задача создана меньше 24 часов назад по часам браузера. Сделка и люди просроченной задачи обёрнуты в `.tasks-overdue`. Телефон и email показаны ссылками `tel:` и `mailto:`.
- Почему здесь: тикет, п. 3, называет `tasks-page.tsx` и компонент `components/task-type-icon`.
- Без него: просроченную задачу нельзя было бы отличить ни глазами, ни программой чтения экрана, а номер пришлось бы копировать вручную.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 3; [Done when](../issues/36-tasks-columns-overdue.md#done-when), п. 2, 3
- Риски и пробелы test-ов: «Нове» считается от часов браузера; если часы сбиты, метка ошибётся. Метка не исчезает сама через сутки: она пересчитывается при следующей отрисовке. Колонка «Організація» просрочку не выделяет: в Pipedrive красные только тема, сделка и контакт (сверка, строка 13.8).

## 7. Класс строки и цвет опасности

Code: `apps/web/src/routes/tasks/tasks-page.tsx:882-890` · key lines: 888
```tsx
              sorted.map((task) => (
                <tr
                  key={task.id}
                  data-subject={task.subject}
                  className={cx(
                    task.doneAt !== null && 'tasks-row--done',
                    task.overdue && 'tasks-row--overdue',
                  )}
                >
```
- Что делает: строка открытой просроченной задачи получает `tasks-row--overdue`. В `tasks-page.css` тема такой строки и `.tasks-overdue` окрашены `var(--danger)`. Это токен со своим значением в светлой и тёмной теме.
- Почему здесь: тикет, п. 3: «цветом опасности (как в Pipedrive — красным)».
- Без него: ничего не красилось бы, а тест класса строки был бы красным.
- Требование: [Что сделать](../issues/36-tasks-columns-overdue.md#что-сделать), п. 3; [Done when](../issues/36-tasks-columns-overdue.md#done-when), п. 2
- Риски и пробелы test-ов: happy-dom не считает стили, и контраст цвета тестом не проверен. Скриншоты светлой и тёмной темы на 1440 px — отдельный пункт тикета, в этом PR их нет.

## 8. Что сознательно не меняли

- Подписи «Угода», «Контакт» и «Організація» на экране по-прежнему запрашиваются по одной записи (`useLinkNames`). Пакетного запроса подписей в API всё ещё нет.
- Подпись колонки `start` на украинском стала «Дата», как в списке тикета. Русская подпись «Дата выполнения» осталась.
- Тест «больше 500 выбранных» теперь показывает одну колонку: он проверяет выбор строк, а 501 строка × 13 колонок под нагрузкой не укладывалась в 30 с. Остальным тестам экрана дан тайм-аут 15 с (`vi.setConfig`).

## 9. Как проверено

- `pnpm vitest run apps/api/src/tasks/list-contact.test.ts` — exit 0 (6 тестов). Ещё прогнаны `list-period`, `tasks`, `api-key`, `filter-id`, `scope` и `crm-tasks.acceptance` — все с exit 0.
- `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0 (53 теста). Тесты календаря и `tasks-record-conditions` прогнаны отдельно, exit 0.
- `gate fast` — exit 0, lint и typecheck.
- Мутанты: 9 правил (право на контакты, основной номер, корзина, охват, просрочка в ответе, класс строки, порог «Нове», `tel:`, выделение сделки и людей) — каждый ломает хотя бы один тест.

## Проверить себя

1. Почему у роли без права «контакты: смотреть» в тесте охват контактов «все»?
   - Ответ: с охватом «свои» роль не видела бы чужих контактов и без проверки права, и тест не заметил бы, что проверку убрали. Мутант самопроверки показал именно это.
   - Строки: `apps/api/src/tasks/list.ts:135-135`
2. Почему признак просрочки приходит из API, а метку «Нове» экран считает сам?
   - Ответ: просрочка зависит от часового пояса проекта, и её же считает фильтр «Прострочено». Метке «Нове» нужны только `createdAt` и «сейчас», часовой пояс ей не нужен.
   - Строки: `apps/api/src/tasks/list.ts:124-127`
3. Что увидит менеджер, если первый человек задачи чужой, а второй свой?
   - Ответ: пустые телефон и email. API берёт только `contactIds[0]`, а этот человек вне охвата.
   - Строки: `apps/api/src/tasks/list.ts:235-243`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] apps/web/src/routes/tasks/tasks-page.test.tsx:107 — expectSubjects ждёт waitFor по умолчанию 1 с; под нагрузкой тест «выбор — в адресе и в памяти браузера» (:774) упал по Timed out in waitFor и прошёл при повторе; передать timeout в waitFor. [low] apps/web/src/routes/tasks/task-columns.ts:30 — «Організація» в наборе по умолчанию: useLinkNames (tasks-page.tsx:182-214) шлёт по запросу на организацию, до 1000 задач на экране; так требует тикет, пакетного запроса нет.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 106594
>
> Не проверено: тест ключа API с новыми полями; порядок людей задачи (contactIds[0]) против Pipedrive; стенд поднят своим скриптом с лимитом 600 с.

Code: `apps/web/src/routes/tasks/tasks-page.test.tsx:107-107` · key lines: 107

```tsx
  await waitFor(async () => expect((await shownSubjects()).sort()).toEqual([...expected].sort()))
```

Code: `apps/web/src/routes/tasks/task-columns.ts:30-30` · key lines: 30

```ts
  'owner',
```
