# Code story — crm-tasks 07: Метка следующей задачи в канбане и списке, колонка «Наступна задача»

Kind: pr · Epic: crm-tasks · Ticket: 07 · PR: - · Language: ru

## 1. Что было не так

Задачи сделки уже есть (тикеты 01–05), но на канбане и в списке сделок не видно, что по сделке дальше: на карточке канбана пустой слот `data-slot="next-task"`, в списке нет колонки и фильтра «Наступна задача». Менеджер не видит сделки без задач и с просроченными задачами, а это главный сценарий перехода с Pipedrive.
- Требование: [Что сделать](../issues/07-next-task-label-and-column.md#что-сделать), [Термины](../spec.md#термины)

## 2. Ближайшая задача и «сегодня» — одним правилом в SQL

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
- Требование: [Done when](../issues/07-next-task-label-and-column.md#done-when), пункты 1 и 5
- Риски и пробелы test-ов: тест полуночи — только в марте (UTC+2). Переход на летнее время отдельно не проверен. Мутанты «без `done_at is null`» и «пояс UTC» красные (записано в «Результат» тикета).

## 3. Подробности — только задачи в охвате задач

Code: `apps/api/src/deals/next-task.ts:126-140` · key lines: 129, 130
```ts
  const nearest = new Map(rows.map((row) => [row.deal_id, row]))
  for (const id of open) {
    const row = nearest.get(id)
    if (!row) result.set(id, { state: 'none' })
    else if (!taskInScope(ctx, row, 'read')) result.set(id, { state: row.state, hidden: true })
    else {
      result.set(id, {
        state: row.state,
        taskId: row.id,
        startDate: row.start_date,
        startTime: row.start_time,
        typeId: row.type_id,
      })
    }
  }
```
- Что делает: состояние метки считается по всем открытым задачам сделки. Id, тип, дата и время ближайшей задачи уходят в ответ, только если задача в охвате чтения задач того, кто смотрит (`taskInScope` из `apps/api/src/tasks/scope.ts`). Иначе ответ — `{ state, hidden: true }`.
- Почему здесь: в спецификации записано: «Метка следующей задачи считается по всем невыполненным задачам сделки… Если ближайшая задача вне охвата задач, всплывающее окно говорит «задача поза вашим охопленням» без темы». Бриф велит брать охват только из готового `tasks/scope.ts`.
- Без него: менеджер с охватом «свои» получил бы id чужой задачи и по нему — тему и время через окно.
- Требование: [Done when](../issues/07-next-task-label-and-column.md#done-when), пункт 4; [Права](../spec.md#права)
- Риски и пробелы test-ов: скрыты и дата, и тип — это строже, чем требует тикет («без taskId»). Записано как «решено без владельца — подтвердить». Мутант без `taskInScope` красный.

## 4. Сортировка: без задач — в конце при обоих направлениях

Code: `apps/api/src/deals/next-task.ts:84-93` · key lines: 85, 88, 90
```ts
export function nextTaskSortKey(direction: SortDirection): SortKey {
  const last = direction === 'asc' ? 'infinity' : '-infinity'
  const start = nextStart()
  return {
    order: sql`coalesce(${start}, cast(${last} as timestamp))`,
    // to_char пустого значения — null: замена строится отдельно, а не форматированием бесконечности.
    text: sql<string>`coalesce(to_char(${start}, 'YYYY-MM-DD"T"HH24:MI:SS.US'), ${last})`,
    cast: 'timestamp',
  }
}
```
- Что делает: ключ сортировки — начало ближайшей задачи. Пустое значение (задач нет, сделка не открыта) заменено бесконечностью в сторону конца выбранного направления. Курсор несёт то же значение текстом или `infinity`/`-infinity`. Для этого в `apps/api/src/filters/page.ts` появился тип курсора `timestamp`.
- Почему здесь: тикет требует «сделки без задач — в конце при обоих направлениях; курсор — по выражению с заменой пустого значения». Комментарий у `SORTABLE_COLUMNS` требует однозначного курсора: пара «значение, id» с пустым значением была бы неоднозначной.
- Без него: при `nulls first/last` курсор `(значение, id) > (…)` терял бы или повторял сделки без задач на границе страниц.
- Требование: [Done when](../issues/07-next-task-label-and-column.md#done-when), пункт 2
- Риски и пробелы test-ов: курсор раскрывает начало ближайшей задачи и у сделки с `hidden: true`. Оркестратор принял это на раннем обзоре: начало — свойство сделки, порядок строк его и так раскрывает. Мутант «одна бесконечность на оба направления» красный.

## 5. Фильтр «Наступна задача» — то же выражение, что у метки

Code: `apps/api/src/filters/compile.ts:140-146` · key lines: 142
```ts
  }
  const { cast } = field
  const column = 'computed' in field ? field.computed(viewer) : field.column
  const user = 'user' in field && field.user === true
  const me = (value: unknown) => (user && value === 'me' ? meOf(viewer.actorId) : value)
  const value = me(condition.value)
  const list = Array.isArray(condition.value) ? condition.value.map(me) : []
```
- Что делает: у поля фильтра может быть вычисляемое выражение. Поле `nextTask` (тип enum, значения `NEXT_TASK_STATES` из `packages/shared/src/filters/index.ts`) сравнивается с `nextTaskStateSql(now)`: у не открытой сделки значение — null. Операторы и параметры — общие с остальными полями, охват сделок добавляет `dealsWhere`.
- Почему здесь: тикет называет компилятор фильтров `apps/api/src/filters/compile.ts`. Почему поле — вычисляемое выражение, а не столбец: метка не хранится («Вычисляется при чтении, не хранится», спецификация).
- Без него: фильтр «прострочено» пришлось бы делать отдельным параметром запроса мимо сохранённых фильтров, массовых действий и выгрузки.
- Требование: [Done when](../issues/07-next-task-label-and-column.md#done-when), пункт 3
- Риски и пробелы test-ов: фильтр в массовой операции вычисляется на момент запуска операции (часы процесса). Мутант «без условия «сделка открыта»» красный.

## 6. Метка на экране: цвет, окно, сброс кэша

Code: `apps/web/src/components/next-task/next-task-badge.tsx:205-224` · key lines: 213, 214, 218
```tsx
      <p className="next-task-dialog__subject">{task.data.subject}</p>
      <p className="next-task-dialog__when">
        {day}, {time ?? t('nextTask.allDay')}
      </p>
      <Checkbox
        label={t('nextTask.done')}
        checked={task.data.doneAt !== null}
        disabled={complete.isPending || task.data.doneAt !== null}
        onChange={() =>
          complete.mutate(
            { taskId, result: null },
            {
              onSuccess: async () => {
                await invalidateDealLabels(queryClient, projectId)
                onDone()
              },
            },
          )
        }
      />
```
- Что делает: окно метки показывает тему и время ближайшей задачи. «Виконано» идёт через `useCompleteTask` (тикет 05), после него сбрасывается кэш канбана и списка сделок: метка перечитывается. «+ Заплануй задачу» открывает `TaskDialog` со сделкой, после сохранения — тот же сброс. Задача вне охвата показывает «задача поза вашим охопленням» без темы. Цвет кнопки метки: `data-tone` warn / muted / ok / danger.
- Почему здесь: тикет называет `apps/web/src/components/next-task/next-task-badge.tsx`. Бриф велит отмечать «виконано» только через `useCompleteTask`, а его файлы не править. Поэтому сброс кэша сделок сделан здесь, а не в хуке.
- Без него: после «Виконано» метка оставалась бы красной до перезагрузки страницы.
- Требование: [Done when](../issues/07-next-task-label-and-column.md#done-when), пункт 6; [Что сделать](../issues/07-next-task-label-and-column.md#что-сделать), пункты 4 и 5
- Риски и пробелы test-ов: задача, закрытая в другом месте (карточка сделки), не сбрасывает кэш канбана: хук `useCompleteTask` этого не делает (долг в «Результат»). Цвета проверены атрибутом `data-tone`, а не снимком экрана.

## 7. Что сознательно не меняли

- `apps/web/src/locales/{uk,ru}/lists.json` не входит в список файлов тикета. Подписи колонки, поля и значений фильтра берутся из `deals.json`: `ListColumnDef.label`, проп `fieldLabels` у `FilterEditor` и `ListView`, `nextTaskFilter` в `apps/web/src/routes/deals/list/filter-options.ts`.
- Выгрузка CSV (`apps/api/src/export/**`) вне списка файлов: колонка `nextTask` выгружается пустой, с заголовком-ключом (долг в «Результат»).

## 8. Как проверено

- `pnpm vitest run apps/api/src/deals/next-task.test.ts` — exit 0 (9 тестов: состояния, канбан, полночь по Киеву, сортировка и курсор, фильтр с охватом, скрытие вне охвата).
- `pnpm vitest run apps/web/src/components/next-task apps/web/src/routes/deals` — exit 0.
- `pnpm verify` — exit 0 (137 файлов, 1789 тестов); `gate fast` — exit 0, `[gate] green`.
- Мутанты (пять в API, один на экране) — все красные, список в «Результат» тикета.

## Проверить себя

1. На сегодня у сделки есть задача на день и задача на 09:30, сейчас 12:00 по Киеву. Какая метка и почему?
   - Ответ: «просрочена»: задача на день стоит в конце дня, ближайшей оказывается 09:30, а она уже прошла.
   - Строки: `apps/api/src/deals/next-task.ts:36`, `apps/api/src/deals/next-task.ts:55`
2. Почему у сделки без задач в курсоре `-infinity` при сортировке по убыванию, а не `infinity`?
   - Ответ: замена пустого значения выбирает бесконечность в сторону конца текущего направления; при убывании конец — минус бесконечность, иначе сделки без задач встали бы первыми.
   - Строки: `apps/api/src/deals/next-task.ts:85`, `apps/api/src/deals/next-task.ts:88`
3. Менеджер с охватом задач «свои» смотрит свою сделку, ближайшая задача которой — коллеги. Что он получит и откуда возьмётся состояние?
   - Ответ: `{ state, hidden: true }` без id, даты и типа; состояние считается по всем задачам сделки в том же запросе, охват влияет только на подробности.
   - Строки: `apps/api/src/deals/next-task.ts:130`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: выгрузка CSV (apps/api/src/export/deals.ts:57, export/csv.ts:66) отдаёт колонку nextTask пустой с заголовком-ключом; useCompleteTask (task-form/use-complete-task.ts:30) не сбрасывает кэш сделок — задача, закрытая не из метки, обновит метку только при следующем запросе; курсор сортировки nextTask несёт начало скрытой задачи — решено без владельца, подтвердить; переход на летнее время не тестировался
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 119744

Code: `apps/api/src/export/deals.ts:57-57` · key lines: 57

```ts
): CsvValue {
```
