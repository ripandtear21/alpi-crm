# Code story — crm-tasks 16: Задача без даты

Kind: pr · Epic: crm-tasks · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

Дата у задачи была обязательна. Задачам Pipedrive без даты загрузка ставила день создания, и они попадали в просроченные, хотя срока у них не было. Теперь задача может жить без даты: она стоит в конце списка, не бывает просроченной, а сделка с такой задачей не выглядит сделкой без задач.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать)

## 2. База: обе даты или ни одной

Code: `packages/db/migrations/0072_task_without_date.ts:79-90` · key lines: 84, 85, 89
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table task
      alter column start_date drop not null,
      alter column end_date drop not null,
      add constraint task_dates_together check ((start_date is null) = (end_date is null)),
      add constraint task_time_needs_date check (
        start_date is not null or (start_time is null and end_time is null)
      )
  `.execute(db)
  await replaceWithoutTasks(db, WITHOUT_TASKS_BEFORE, WITHOUT_TASKS)
}
```
- Что делает: снимает `not null` с обеих дат и добавляет две проверки: даты пустые только вместе, время без даты невозможно. Последняя строка меняет условие стартового фильтра «Усі відкриті без задач» (шаг 6).
- Почему здесь: правило в тикете задано для базы, пункт 1; применённые миграции менять нельзя, поэтому миграция новая, номер 0072 выдан тикету.
- Без него: код в обход API, например загрузка, мог бы записать задачу с началом без конца, и условия периода считали бы её по-разному.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 1; [Done when](../issues/16-task-without-date.md#done-when), пункт 4
- Риски и пробелы test-ов: мутанты «без проверки двух дат», «без проверки времени» и «откат не отказывает» красные (`packages/db/src/task-without-date.test.ts`). Время миграции на настоящем объёме не измерено.

## 3. API: что значит пустая дата в запросе

Code: `apps/api/src/tasks/tasks.ts:127-137` · key lines: 129, 130, 131, 133
```ts
function periodOf(input: TaskInput, before: TaskRow | undefined): Result<Period> {
  const start = input.startDate === undefined ? (before?.start_date ?? null) : input.startDate
  if (start === null) {
    if (input.endDate) return invalid('startDate')
    if (input.startTime) return invalid('startTime')
    if (input.endTime) return invalid('endTime')
    return ok({ start_date: null, start_time: null, end_date: null, end_time: null })
  }
  // Начало проверяется до сдвига конца: сдвиг на несуществующий день посчитать нельзя.
  if (start !== before?.start_date && !isCalendarDay(start)) return invalid('startDate')
  if (input.endDate === null) return invalid('endDate')
```
- Что делает: берёт дату из запроса, а если её там нет — из задачи. Даты нет — присланные конец или время дают отказ с именем поля, иначе снимаются все четыре поля сразу.
- Почему здесь: тикет называет файл в «Where in code»; здесь же стояла прежняя проверка периода.
- Без него: `startDate: null` у задачи со временем дошёл бы до проверки базы и вернул ошибку сервера вместо снятой даты.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 2; [Done when](../issues/16-task-without-date.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «время без даты не отказ» красный. Старое время, которое лежит в задаче и не прислано в запросе, снимается молча: так просит тикет.

## 4. Список: начало задачи без даты — бесконечность

Code: `apps/api/src/tasks/list.ts:132-137` · key lines: 133, 135, 136
```ts
const START_KEY: SortKey = {
  order: sql`coalesce(${START}, timestamp 'infinity')`,
  // to_char пустого значения — null: бесконечность подставляется отдельно, без форматирования.
  text: sql<string>`coalesce(to_char(${START}, 'YYYY-MM-DD"T"HH24:MI:SS.US'), 'infinity')`,
  cast: 'timestamp',
}
```
- Что делает: порядок и курсор получают одно и то же значение: у задачи без даты это `infinity`. Следующая страница — строки строго после пары «начало, id», поэтому граница между датами и пустыми проходит как любая другая.
- Почему здесь: тикет называет файл в «Where in code»; общий код страниц `filters/page.ts` не изменён.
- Без него: пустое начало в курсоре не сравнивается ни с чем: страница после границы была бы пустой, и задачи без даты потерялись бы.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 4; [Done when](../issues/16-task-without-date.md#done-when), пункт 2
- Риски и пробелы test-ов: тест листает 120 задач, 50 из них без даты, по 7, 35, 70 и 71: граница внутри страницы и ровно на стыке. Мутант с обычной датой вместо `infinity` в курсоре красный. Курсор, выданный до обновления, получит 400 один раз.

## 5. Просроченность: ответ «нет», а не «неизвестно»

Code: `apps/api/src/tasks/list.ts:153-157` · key lines: 154
```ts
const overdueAt = (now: RawBuilder<unknown>) => sql<boolean>`(task.done_at is null
    and task.end_date is not null and case
      when coalesce(task.end_time, task.start_time) is null then task.end_date < (${now})::date
      else task.end_date + coalesce(task.end_time, task.start_time) < ${now}
    end)`
```
- Что делает: у задачи без даты условие даёт `false`. Без явной проверки сравнение с пустой датой дало бы `null`.
- Почему здесь: тикет называет файл в «Where in code»; условие одно на отбор `overdue` и на признак в строке списка.
- Без него: список `overdue=false` строится через `not`, а `not null` — тоже `null`: задача без даты пропала бы из «не просроченных».
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 3; [Done when](../issues/16-task-without-date.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант без этой проверки красный.

## 6. Следующая задача: новое состояние

Code: `apps/api/src/deals/next-task.ts:76-84` · key lines: 79, 81, 82
```ts
export function nextTaskStateSql(now: Date, timezone: string): RawBuilder<NextTaskState | null> {
  // Один подзапрос на сделку: агрегат без группировки всегда даёт строку (min — null, если задач с
  // датой нет, count — 0, если нет никаких), и начало ближайшей задачи вычисляется один раз.
  const dated = stateByStart(sql.ref('x.start'), localNow(now, sql`cast(${timezone} as text)`))
  return sql<NextTaskState | null>`(case when deal.status = 'open' then
    (select case when x.tasks = 0 then ${state('none')} else ${dated} end
      from (select min(${TASK_START}) as start, count(*) as tasks
        from task t where ${OPEN_TASK_OF_DEAL}) x) end)`
}
```
- Что делает: строит состояние сделки для фильтра. `count(*)` отвечает, есть ли открытые задачи вообще, `min` — когда начинается ближайшая с датой. Задач нет — `none`; остальное решает `stateByStart`: задачи есть, а начала нет — `undated`.
- Почему здесь: тикет называет файл в «Where in code»; `stateByStart` общая у фильтра и у метки в ответе API, поэтому они не расходятся. Пояс проекта — параметром: чтение проекта на каждую сделку замедляло фильтр на 43–60 % (220 тысяч сделок).
- Без него: пустое начало по-прежнему значило бы «задач нет», и менеджер видел бы предупреждение на сделке, где дело есть.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 6; [Done when](../issues/16-task-without-date.md#done-when), пункт 3
- Риски и пробелы test-ов: мутант без ветки `undated` красный (`apps/api/src/deals/next-task.test.ts`). Фильтр человека «дата следующей задачи пуста» теперь находит и сделки с задачей без даты: такие фильтры не переписываются.

## 7. Стартовый фильтр: только нетронутые строки

Code: `packages/db/migrations/0072_task_without_date.ts:73-76` · key lines: 74, 75
```ts
    update saved_filter set filter = cast(${JSON.stringify(after)} as jsonb)
    where builtin_key = 'open_without_tasks' and source_pipedrive_id is null
      and filter = cast(${JSON.stringify(before)} as jsonb)
  `.execute(db)
```
- Что делает: заменяет условие «дата следующей задачи пуста» на «задач нет» там, где оно осталось таким, каким его создала CRM. Фильтр, перенесённый из Pipedrive, не меняется: повторный перенос вернул бы прежнее условие.
- Почему здесь: сохранённые фильтры должны работать как раньше (тикет, пункт 5), а смысл прежнего условия изменился вместе с пустыми датами.
- Без него: фильтр «Усі відкриті без задач» показывал бы сделки, у которых задача есть.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 5
- Риски и пробелы test-ов: мутанты без сравнения с прежним условием и без проверки переноса красные.

## 8. Форма: дату убирают и возвращают

Code: `apps/web/src/components/task-form/task-form.tsx:351-361` · key lines: 358
```tsx
          <Checkbox
            className="task-form__undated"
            label={t('form.undated')}
            checked={undated}
            onChange={(event) =>
              setStart(
                'startDate',
                event.target.checked ? '' : wholeStart.current.startDate || todayIso(),
              )
            }
          />
```
- Что делает: отметка «Без дати» очищает дату начала; снятая — возвращает последнюю полную дату, а если её не было — сегодняшнюю. Время и конец всё это время лежат в черновике, но не видны и не отправляются.
- Почему здесь: тикет называет файл в «Where in code»; отдельный пункт формы понятнее, чем стирание даты в поле браузера, — решение исполнителя.
- Без него: случайно убранная дата стирала бы и время: его пришлось бы вспоминать.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункты 8 и 10
- Риски и пробелы test-ов: возврат работает до сохранения. После него отмены нет: у задач в CRM её нет вообще, прежние значения остаются в журнале изменений.

## 9. Календарь: день, на который бросили

Code: `apps/web/src/components/task-calendar/task-move.ts:77-80` · key lines: 78, 79
```ts
export function taskMove(task: DayColumnTask, target: TaskDropTarget): TaskChange {
  const from = task.startDate ?? target.date
  const to = task.endDate ?? from
  const span = Math.max(daysBetween(from, to), 0)
```
- Что делает: задача без даты считается задачей на тот день, куда её бросили. Дальше работает прежний расчёт: на часе она получает 30 минут, в строке «без часу» и в месяце — только день.
- Почему здесь: тикет называет файл в «Where in code»; перенос из списка «Без дати» идёт тем же путём, что перенос по сетке.
- Без него: сдвиг считался бы от пустой даты и дал бы несуществующий день.
- Требование: [Что сделать](../issues/16-task-without-date.md#что-сделать), пункт 8
- Риски и пробелы test-ов: настоящее перетаскивание мышью проверено на стенде, в наборе тестов — расчёт и события перетаскивания.

## 10. Что сознательно не меняли

- Загрузка Pipedrive ставит день создания до crm-pipedrive-sync/35.
- Нового индекса нет: `task_owner_start_idx` по-прежнему отбирает свои задачи, порядок он не давал и раньше.
- Отмены правок задач не появилось: в CRM её нет ни для одного поля задачи.
- Требование: [Что не менять](../issues/16-task-without-date.md#что-не-менять)

## 11. Как проверено

- `pnpm vitest run apps/api/src/tasks/without-date.test.ts --maxWorkers 1 --testTimeout 60000` — exit 0: создание, снятие, отказы, страницы, просроченность, напоминание.
- `pnpm vitest run packages/db/src/task-without-date.test.ts --maxWorkers 1 --testTimeout 60000` — exit 0: миграция вперёд и назад, отказ отката.
- Замер на 600 тысячах задач (`apps/api/src/tasks/list-volume.test.ts`) — exit 0, числа в «Результате» тикета.
- Замер фильтра «немає задач» на 220 тысячах сделок (`apps/api/src/deals/next-task-volume.test.ts`) — exit 0.
- `gate fast` — exit 0. Одиннадцать мутантов — красные.
- Снимки 1440 и 390 px, обе темы: `.scratch/crm-tasks/evidence/16-*.png`. Полный набор и e2e проверяет CI.

## Проверить себя

1. Страница списка кончилась последней задачей с датой. Почему следующая начнётся с задач без даты и ни одну не пропустит?
   - Ответ: их начало в порядке и в курсоре — бесконечность, она больше любой даты. Условие «строго после пары начало и id» находит их так же, как любую следующую строку.
   - Строки: `apps/api/src/tasks/list.ts:132-137`
2. Что сломалось бы, если бы просроченность у задачи без даты была `null`, а не `false`?
   - Ответ: она пропала бы из отбора `overdue=false`: отрицание `null` — снова `null`, а такие строки условие не пропускает.
   - Строки: `apps/api/src/tasks/list.ts:153-157`
3. Человек изменил условия стартового фильтра «Усі відкриті без задач». Что с ним сделает миграция?
   - Ответ: ничего. Она меняет строку, только если условия совпадают с теми, что создала CRM, и фильтр не перенесён из Pipedrive.
   - Строки: `packages/db/migrations/0072_task_without_date.ts:73-76`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> PR #472, проверена голова bf92ca22. Задача может быть без даты: не просрочена, без напоминания, в списке — в конце, у сделки видно отдельное состояние. Полная проверка ветки: четыре агента, находок high и med нет. Мелкие исправлены: перенесённые из Pipedrive фильтры миграция не меняет, фильтр «немає задач» не медленнее прежнего (было 683 против 478 мс, стало наравне), часовой пояс в фильтре закрыт тестом. Слияние с #471 проверено отдельно.
>
> Act on: none
> CI: прогон 51477440749 на bf92ca22 — зелёный.
>
> Could not verify: время миграции и блокировки таблицы задач на настоящем объёме
> Consider: none
> Noted: курсор списка задач, выданный до обновления, один раз получит 400
> Dismissed: отмена правок даты (пункт 10 тикета) — отмены правок у задач в CRM нет
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 1347661
