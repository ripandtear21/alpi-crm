# Code story — crm-tasks 10: Календарь задач: день, неделя, месяц, перетаскивание

Kind: pr · Epic: crm-tasks · Ticket: 10 · PR: #121 · Language: ru

## 1. Что было не так

На экране «Задачі» был только список. Кнопка «Календар» стояла выключенной с подписью «незабаром». Менеджер не видел задачи по дням и часам и не мог перенести задачу на другое время иначе как через форму.
- Требование: [Что сделать](../issues/10-tasks-calendar.md#что-сделать), [Экраны](../spec.md#экраны)

## 2. Перенос сохраняет длительность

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
- Требование: [Done when](../issues/10-tasks-calendar.md#done-when), пункт 2
- Риски и пробелы test-ов: переход на летнее время не проверен. Расчёт «наивный» и сдвига на час не делает — так задумано, как в форме.

## 3. Без права записи задача не тащится — два рубежа

Code: `apps/web/src/components/task-calendar/day-column.tsx:146-159` · key lines: 146, 152, 154, 158
```tsx
  const movable = actions.canDrag(task)
  return (
    <li
      className={cx(className, movable && 'day-column__task--movable')}
      style={style}
      aria-current={current ? 'true' : undefined}
      draggable={movable}
      onDragStart={(event) => {
        if (!movable) {
          event.preventDefault()
          return
        }
        event.dataTransfer.setData(TASK_DRAG_TYPE, task.id)
        event.dataTransfer.effectAllowed = 'move'
```
- Что делает: колонка дня спрашивает календарь, можно ли тащить задачу. Без права у элемента нет `draggable`, а если перетаскивание всё же началось, оно отменяется и не несёт id задачи. Месяц берёт тот же элемент `DraggableTask`.
- Почему здесь: тикет называет колонку дня тикета 05 частью календаря и требует «без права записи — перетаскивания нет».
- Без него: задача выглядела бы перетаскиваемой, и менеджер получал бы отказ API только после броска.
- Требование: [Done when](../issues/10-tasks-calendar.md#done-when), пункты 2 и 4
- Риски и пробелы test-ов: перетаскивание мышью в настоящем браузере не проверено. Тесты идут в happy-dom с подставным `DataTransfer`.

## 4. Право записи считает экран и проверяет его ещё раз при броске

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:178-210` · key lines: 180, 183, 185, 202, 209
```tsx
  const writable = new Set((writeOwners.data ?? []).map((owner) => owner.id))
  const ownerOf = new Map(tasks.map((task) => [task.id, task.ownerId] as const))
  const canEdit = permissions !== undefined && can(permissions, 'tasks', 'edit')
  const canCreate = permissions !== undefined && can(permissions, 'tasks', 'create')
  /** Право записи задачи: «задачі: змінювати» и ответственный в охвате записи. */
  const canWrite = (task: DayColumnTask) => {
    const ownerId = ownerOf.get(task.id)
    return canEdit && ownerId !== undefined && writable.has(ownerId)
  }

  const move = useMutation({
    mutationFn: ({ taskId, change }: { taskId: string; change: TaskChange }) =>
      tasksApi.update(projectId, taskId, change),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ]),
    onError: (error) => setNotice(t('moveFailed', { reason: errorText(error) })),
  })

  /** Перенос: только задачи с правом записи; без изменений — без запроса. */
  const drop = (taskId: string, target: TaskDropTarget) => {
    const task = tasks.find((row) => row.id === taskId)
    if (!task || !canWrite(task)) return
    const change = taskMove(task, target)
    const same = (Object.keys(change) as (keyof TaskChange)[]).every(
      (key) => change[key] === task[key as keyof typeof task],
    )
    if (same) return
    setNotice(null)
    move.mutate({ taskId, change })
  }
```
- Что делает: задачу можно менять, если у роли есть «задачі: змінювати» и ответственный задачи есть в `GET /v1/tasks/owners?for=write`. Пока права или список не загружены, тащить нельзя. Бросок проверяет право ещё раз: перетаскивание, которое уже несёт id (например, из другой вкладки), запроса не отправит. После переноса кэш задач и лент проекта сбрасывается, как после сохранения формы. Отказ API показывается сообщением.
- Почему здесь: спецификация называет `owners?for=write` списком охвата записи задач (`taskOwnerAllowed` тикета 03). На ранней проверке тест «без права записи» приняли как ловушку для мутанта.
- Без него: менеджер с охватом «свои» тащил бы задачу коллеги и получал бы `403` после броска. Мутант `canWrite = true` проверен: оба теста права красные.
- Требование: [Done when](../issues/10-tasks-calendar.md#done-when), пункты 2 и 4; [Права](../spec.md#права-тикет-03)
- Риски и пробелы test-ов: отключённого участника нет в `owners?for=write`, поэтому его задачу на клиенте перетащить нельзя, даже если API разрешил бы. Охват «команда» отдельно не проверен: экран доверяет списку API.

## 5. Месяц: «ще N» и бросок в другой день

Code: `apps/web/src/components/task-calendar/month-grid.tsx:75-85` · key lines: 76, 80, 84
```tsx
            onDragOver={(event) => {
              if (!carriesTask(event)) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onDrop={(event) => {
              const taskId = event.dataTransfer.getData(TASK_DRAG_TYPE)
              if (!taskId) return
              event.preventDefault()
              actions.onDrop(taskId, date)
            }}
```
- Что делает: клетка месяца принимает только перетаскивание задачи календаря и переносит её на свой день без смены времени. В клетке видно не больше трёх задач (`MONTH_CELL_LIMIT`), остальные — кнопкой «ще N», она открывает вид «День» этого числа.
- Почему здесь: тикет требует «Месяц — задачи списком в клетке дня, «ще N» при переполнении» и перенос «на другое время или день». Почему лимит именно три — не записано.
- Без него: в месяце нельзя было бы перенести задачу на другой день, а длинный день растягивал бы всю строку недели.
- Требование: [Done when](../issues/10-tasks-calendar.md#done-when), пункт 1
- Риски и пробелы test-ов: задача на несколько дней в месяце видна в каждой клетке своего периода. При переносе за любую из них сдвигается её начало, а не тот день, за который её взяли.

## 6. Список ведёт в календарь

Code: `apps/web/src/routes/tasks/tasks-page.tsx:315-326` · key lines: 320, 322
```tsx
        <fieldset className="tasks-view">
          <legend className="visually-hidden">{t('screen.view.label')}</legend>
          <Button size="sm" variant="primary" aria-pressed="true">
            {t('screen.view.list')}
          </Button>
          <a
            className={buttonClass({ size: 'sm' })}
            href={projectHref(projectCode, '/tasks/calendar')}
          >
            {t('screen.view.calendar')}
          </a>
        </fieldset>
```
- Что делает: выключенная кнопка «Календар» на списке стала ссылкой на `/p/<код>/tasks/calendar`. На календаре такая же ссылка «Список» ведёт обратно.
- Почему здесь: тикет ссылается на переключатель тикета 09, а тот оставил кнопку выключенной. Файла списка не было в списке файлов тикета. На ранней проверке оркестратор решил включить кнопку и добавил файл в трейл (без владельца).
- Без него: календарь открывался бы только набранным вручную адресом.
- Требование: [Where in code](../issues/10-tasks-calendar.md#where-in-code), [Что сделать](../issues/10-tasks-calendar.md#что-сделать), пункт 1
- Риски и пробелы test-ов: это обычная ссылка, как ссылки канбана, — переход перезагружает страницу. Ключ `screen.view.calendarSoon` больше не используется и оставлен.

## 7. Прокручиваются только часы

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:350-384` · key lines: 352, 363, 367, 375
```tsx
        <div className="tasks-calendar__week" style={{ '--days': days.length } as CSSProperties}>
          {/* Шапка дней и строки «без часу» стоят над прокруткой: прокручиваются только часы. */}
          <div className="tasks-calendar__head">
            {days.map((date) => (
              <section
                key={date}
                className="tasks-calendar__day"
                aria-label={formatDay(date, i18n.language)}
                aria-busy={loading}
              >
                <div className="tasks-calendar__day-name">
                  {upperFirst(formatDay(date, i18n.language, { weekday: 'short', day: 'numeric' }))}
                </div>
                <DayAllDay date={date} tasks={tasksOn(date)} actions={actions} />
              </section>
            ))}
          </div>
          <div className="tasks-calendar__scroll" key={`${view}:${from}`} ref={scrollToWorkday}>
            {days.map((date, index) => (
              <section
                key={date}
                className="tasks-calendar__hours"
                aria-label={t('hours', { date: formatDay(date, i18n.language) })}
                aria-busy={loading}
              >
                <DayHours
                  date={date}
                  tasks={tasksOn(date)}
                  actions={actions}
                  label={formatDay(date, i18n.language)}
                  showHours={index === 0}
                />
              </section>
            ))}
          </div>
```
- Что делает: день и неделя состоят из двух частей с одинаковыми колонками. Сверху стоит шапка дней со строками «Без часу», она не прокручивается. Ниже — прокрутка, в которой только часы; при открытии она стоит на 8:00 (`scrollToWorkday`). Колонка дня для этого разделена на `DayAllDay` и `DayHours`. Форма задачи по-прежнему берёт `DayColumn` целиком, со своей прокруткой.
- Почему здесь: проверка PR (раунд 1) нашла, что неделя открывалась прокрученной на 8:00 целиком, и шапка с датами и задачи без времени уезжали вверх.
- Без него: менеджер не видел бы при открытии ни дат, ни задач без времени — на seed-неделе 30.11–06.12 их восемь.
- Требование: [Что сделать](../issues/10-tasks-calendar.md#что-сделать), пункт 2
- Риски и пробелы test-ов: колонки шапки и часов совпадают за счёт `scrollbar-gutter: stable`. Это проверяется только глазами, в браузере я это не смотрел. Мутанты красные: вся неделя в прокрутке, строка «Без часу» внутри прокрутки.

## 8. Пересекающиеся задачи стоят рядом

Code: `apps/web/src/components/task-calendar/block-layout.ts:19-48` · key lines: 28, 35, 36, 39, 44
```ts
export function blockLanes(blocks: readonly TimedBlock[]): Map<string, BlockLane> {
  const sorted = [...blocks].sort((a, b) => a.start - b.start || b.end - a.end)
  const result = new Map<string, BlockLane>()
  let group: { id: string; lane: number }[] = []
  /** Где кончается последний блок каждой дорожки текущей группы. */
  let laneEnds: number[] = []
  let groupEnd = Number.NEGATIVE_INFINITY

  const closeGroup = () => {
    for (const { id, lane } of group) result.set(id, { lane, lanes: laneEnds.length })
    group = []
    laneEnds = []
  }

  for (const block of sorted) {
    // Блок начинается после конца всей группы — группа закрыта, ширина её блоков известна.
    if (block.start >= groupEnd) closeGroup()
    let lane = laneEnds.findIndex((end) => end <= block.start)
    if (lane === -1) {
      lane = laneEnds.length
      laneEnds.push(block.end)
    } else {
      laneEnds[lane] = block.end
    }
    group.push({ id: block.id, lane })
    groupEnd = group.length === 1 ? block.end : Math.max(groupEnd, block.end)
  }
  closeGroup()
  return result
}
```
- Что делает: раскладывает блоки задач по дорожкам. Блок встаёт на первую дорожку, где предыдущий блок уже кончился, иначе открывает новую. Группа — блоки, связанные цепочкой пересечений; все блоки группы одной ширины, 1 / (число дорожек группы). Задача встык после группы начинает новую группу на всю ширину. Конец блока — как его рисуют, не короче 20 минут.
- Почему здесь: проверка PR (раунд 1) нашла, что задачи в одно время лежали друг на друге: нижнюю нельзя было ни открыть, ни перетащить. Раскладку берёт `DayHours`, поэтому она одна для календаря и формы задачи.
- Без него: из двух задач 03.12 в 11:30 на seed-стенде видна и доступна только одна.
- Требование: [Что сделать](../issues/10-tasks-calendar.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: при многих пересечениях блоки становятся узкими, и текст обрезается; предела числа дорожек нет. Мутанты красные: все блоки на всю ширину, колонка без дорожек, блок встык попадает в прежнюю группу.

## 9. Что сознательно не меняли

- Форма задачи: колонка дня рисуется в ней как раньше, пропс `actions` форма не передаёт. С этой доработки пересекающиеся задачи в ней тоже стоят рядом. Переводы `tasks` не менялись: календарь берёт из них только подписи фильтров, свои строки — в новом пространстве `calendar`.
- `i18next.d.ts`: типы переводов выводятся из `resources.ts`, новое пространство попало туда само.
- «Сьогодні» считается по часам браузера (`todayIso`, как в форме и «Фокусе»): часового пояса проекта у клиента нет. В коде это помечено комментарием `shortcut:`.

## 10. Как проверено

- `pnpm vitest run apps/web/src/components/task-calendar/ apps/web/src/routes/tasks/ apps/web/src/components/task-form/` — exit 0 (7 файлов): форма с колонкой дня не сломалась.
- `pnpm verify` — exit 0; `gate fast` — exit 0, `[gate] green`.
- Мутанты, все красные: `canWrite = true`; без проверки права в `dragStart`; без проверки при броске; без предела клетки месяца; ответственные не в ключе запроса. Раунд 1: вся неделя в прокрутке; строка «Без часу» в прокрутке; колонка без дорожек; все блоки на всю ширину; блок встык в прежней группе.

## Проверить себя

1. Задачу 10:00–11:30 во вторник бросили на 23:30 среды. Что уйдёт в `PATCH`?
   - Ответ: начало — среда 23:30, конец — четверг 01:00. Конец считается от нового начала через ту же длительность 90 минут, и дата конца переходит через полночь.
   - Строки: `apps/web/src/components/task-calendar/task-move.ts:106`, `apps/web/src/components/task-calendar/task-move.ts:111`
2. У менеджера «задачі: змінювати» есть, но охват записи — «свои». Можно ли перетащить задачу коллеги, которую ему видно по фильтру?
   - Ответ: нет. Коллеги нет в `owners?for=write`, поэтому `canWrite` ложно: колонка не даёт `draggable`, а бросок с готовым id экран не отправит.
   - Строки: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:185`, `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:202`
3. Зачем проверять право и в колонке, и при броске, если колонка уже не даёт тащить?
   - Ответ: перетаскивание может прийти не из этой колонки и уже нести id — например, начатое до загрузки прав или в другой вкладке. Бросок не доверяет данным перетаскивания и сверяет право с задачей периода.
   - Строки: `apps/web/src/components/task-calendar/day-column.tsx:154`, `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:202`
4. Задачи 9:00–10:00 и 9:30–10:00 пересекаются, следом идёт 10:00–11:00. Какой ширины будет третья задача и почему?
   - Ответ: на всю ширину. Она начинается ровно в конце группы первых двух, поэтому группа закрывается, и третья открывает новую группу с одной дорожкой.
   - Строки: `apps/web/src/components/task-calendar/block-layout.ts:35`, `apps/web/src/components/task-calendar/block-layout.ts:28`

## 11. Что нашёл review и что осталось

> VERIFIED; debt: [low] apps/web/src/components/task-calendar/day-column.tsx:285 — в узкой дорожке недели (~75 px) видна только «11:30–», темы и подсказки title нет; [low] apps/web/src/components/task-calendar/day-column.tsx:82-83 — блок 15-минутной задачи высотой 10 px, текст не читается (было и до доработки)
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 108292
>
> could not verify: pnpm verify и мутанты исполнителя на этом HEAD не повторялись (второй раунд — только доработка, CI ci-ok зелёный); перетаскивание мышью и два быстрых броска подряд (параллельные PATCH) не автоматизированы; совпадение колонок проверено только в Chromium при ширине 1440 px.

Code: `apps/web/src/components/task-calendar/day-column.tsx:285-285` · key lines: 285

```tsx
      <div
```

Code: `apps/web/src/components/task-calendar/day-column.tsx:82-83` · key lines: 82

```tsx
  const start = minutesOf(task.startTime ?? '00:00')
  const end = task.endTime === null ? start : minutesOf(task.endTime)
```
