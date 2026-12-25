# Code story — crm-build 34: Свой часовой пояс у сотрудника: сервер

Kind: pr · Epic: crm-build · Ticket: 34 · PR: - · Language: ru

## 1. Что было не так

Пояс был один на проект, киевский. Человек в Мадриде или Нью-Йорке видел чужое «сегодня» и «просрочено» и получал утренний список не в свой час.
- Требование: [Что сделать](../issues/34-personal-time-zone.md#что-сделать)

## 2. Часы пояса → момент

Code: `packages/shared/src/time-zone/index.ts:135-142` · key lines: 138, 140
```ts
export function instantOf(wall: WallClock, zone: string): Date {
  const time = wall.time.length === 5 ? `${wall.time}:00` : wall.time
  const local = Date.parse(`${wall.date}T${time}Z`)
  const after = local - offsetAt(zone, local + DAY)
  return new Date(
    after + offsetAt(zone, after) === local ? after : local - offsetAt(zone, local - DAY),
  )
}
```

- Что делает: переводит время на часах пояса в момент. Сдвиг пробуется после перевода часов, потом до него: повторный час осенью — второй, пропавший весной — по часам до перевода.
- Почему здесь: по тикету перевод времени и «сегодня» — один модуль, общий для сервера и экрана. Правило двух особых часов взято у PostgreSQL.
- Без него: в ночь перевода часов экран и база показали бы разное время одной задачи.
- Требование: [Что сделать, п. 8](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: сверка с PostgreSQL — `postgres.test.ts`. Первый из двух повторных часов записать нельзя: он читается как второй. Записано ограничением в «Результате».

## 3. Откуда берётся личный пояс

Code: `apps/api/src/middleware/project-context.ts:83-97` · key lines: 86, 88, 92
```ts
        const row = await trx
          .selectFrom('project_member as m')
          // Личный пояс — тем же запросом: лишнего нет ни у кого (тикет crm-build/34).
          .leftJoin('user_preference as p', 'p.user_id', 'm.user_id')
          // Пояс проекта нужен для сравнения только тому, у кого есть личный.
          .leftJoin('project as z', (join) =>
            join.onRef('z.id', '=', 'm.project_id').on('p.time_zone', 'is not', null),
          )
          .select(['m.id', 'z.timezone as project_time_zone'])
          .select(storedZoneSql(sql.ref('p.time_zone')).as('time_zone'))
          .where('m.project_id', '=', projectId)
          .where('m.user_id', '=', session.user.id)
          // Отключённое участие (тикет crm-foundation/06) — как его отсутствие.
          .where('m.disabled_at', 'is', null)
          .executeTakeFirst()
```

- Что делает: тем же запросом, который проверяет участие, читает личный пояс и, если он выбран, пояс проекта.
- Почему здесь: файл назван в тикете. Условие тикета — число запросов у человека без настройки прежнее, поэтому пояс не читается отдельно.
- Без него: каждый запрос к API получил бы лишнее обращение к базе.
- Требование: [Что сделать, п. 1 и 6](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: пояс, которого база не знает, читается как null (следующий раздел о нём). Текст запроса участия изменился у всех, число команд — нет; это держит тест. У ключа API пояс всегда null: тест сверяет его ответы с ответами человека без настройки, пока у создавшего ключ — Нью-Йорк.

## 4. Когда действует прежний SQL

Code: `apps/api/src/time-zone/zones.ts:35-38` · key lines: 36
```ts
export function zonesOf(project: string, personal: string | null | undefined): TimeZones {
  const own = isTimeZone(personal) && !sameTimeZone(personal, project)
  return { project, viewer: own ? personal : project }
}
```

- Что делает: складывает пояс проекта и пояс смотрящего. Личного нет, он тот же или Node его не знает — оба поля равны, и каждое место берёт прежнюю ветку SQL.
- Почему здесь: оба поля обязательны в типе: по тикету место без явного пояса не собирается.
- Без него: старое имя `Europe/Kiev` считалось бы другим поясом, чем `Europe/Kyiv`.
- Требование: [Что сделать, п. 4 и 6](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: Бухарест — те же часы, другое имя — в тесте даёт те же строки и числа, что без настройки: новая ветка сверена со старой.

## 5. Пояс, которого база не знает

Code: `apps/api/src/time-zone/zones.ts:117-119` · key lines: 118, 119
```ts
export const storedZoneSql = (name: RawBuilder<unknown>) =>
  sql<string | null>`(case when ${name} ~ '^(UTC|[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)+)$'
    and pg_input_is_valid('2000-01-01 00:00 ' || ${name}, 'timestamptz') then ${name} end)`
```

- Что делает: отдаёт сохранённое имя, если PostgreSQL его понимает, иначе null — действует пояс проекта.
- Почему здесь: напоминания пишутся одной командой на весь проект, и `at time zone` с незнакомым именем роняет её целиком. Этим выражением имя читают все четыре места: напоминания, запрос человека, личные настройки, операция.
- Без него: сменили образ базы — и один человек со старым именем лишил бы утренних напоминаний весь проект.
- Требование: [Что сделать, п. 1 и 5](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: вид имени проверяется отдельно, потому что разбор даты прощает лишние знаки, а `at time zone` — нет. Имя разбирается само, без чтения списка поясов; `postgres.test.ts` сверяет выражение со всеми именами базы.

## 6. Дни смотрящего в списке задач

Code: `apps/api/src/tasks/list.ts:247-265` · key lines: 250, 251, 258
```ts
function ownDays({ from, to }: { from?: string; to?: string }, zones: TimeZones) {
  const conditions: RawBuilder<boolean>[] = []
  if (from !== undefined) {
    const at = viewerDayStart(from, zones)
    const day = at < from ? at.slice(0, 10) : from
    conditions.push(sql<boolean>`(task.end_date >= ${dateSql(day)} and case
      when task.start_time is null then task.end_date >= ${dateSql(from)}
      else task.end_date + coalesce(task.end_time, task.start_time) >= ${timestampSql(at)} end)`)
  }
  if (to !== undefined) {
    // День после последнего, который знает база, не записать: край — он сам.
    const at = viewerDayStart(to < '9999-12-31' ? addDays(to, 1) : to, zones)
    const day = at.slice(0, 10) > to ? at.slice(0, 10) : to
    conditions.push(sql<boolean>`(task.start_date <= ${dateSql(day)} and case
      when task.start_time is null then task.start_date <= ${dateSql(to)}
      else task.start_date + task.start_time < ${timestampSql(at)} end)`)
  }
  return conditions
}
```

- Что делает: отбирает задачи, чей срок пересекает дни смотрящего. Задача на день — по дате, задача со временем — по границе его дня в часах проекта.
- Почему здесь: файл назван в тикете. Первое условие — по столбцу даты без функций и с запасом: по нему работает индекс.
- Без него: человек в Нью-Йорке видел бы в «сегодня» задачи, которые у него завтра, и терял бы вечерние.
- Требование: [Что сделать, п. 2–4](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: города — Киев, Мадрид, Нью-Йорк и Токио в `personal.test.ts`; полный объём — только в замере, в CI его нет.

## 7. Метка следующей задачи

Code: `apps/api/src/deals/next-task.ts:85-99` · key lines: 91, 93, 96
```ts
function ownDayState(
  timed: RawBuilder<unknown>,
  day: RawBuilder<unknown>,
  now: Date,
  zones: TimeZones,
) {
  const today = viewerToday(zones, now)
  const time = localNow(now, zoneSql(zones.project))
  const tomorrow = timestampSql(viewerDayStart(addDays(today, 1), zones))
  return sql<NextTaskState>`(case
    when ${timed} is null and ${day} is null then ${state('undated')}
    when ${timed} < ${time} or ${day} < ${dateSql(today)} then ${state('overdue')}
    when ${timed} < ${tomorrow} or ${day} = ${dateSql(today)} then ${state('today')}
    else ${state('future')} end)`
}
```

- Что делает: решает, просрочена ли ближайшая задача сделки, сегодня она или позже, — по дню смотрящего.
- Почему здесь: файл назван в тикете. Ближайшая задача со временем и ближайшая на день сравниваются отдельно: момент у первой один для всех, день у второй — свой.
- Без него: метка в списке расходилась бы с отбором и счётчиком у человека в другом поясе.
- Требование: [Что сделать, п. 4](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: список, канбан, отбор и счётчик сверены между собой одним тестом для каждого пояса.

## 8. Точная дата и относительная

Code: `apps/api/src/filters/compile.ts:1103-1105` · key lines: 1104
```ts
  const dayIn: DayIn =
    isRelativeDate(condition.value) && condition.value.relative !== 'rotting' ? 'viewer' : 'project'
  const column = 'computed' in field ? field.computed(viewer, dayIn) : field.column
```

- Что делает: «сегодня» и «эта неделя» считаются по дню смотрящего; точная дата и «час неактивности» — по дню проекта.
- Почему здесь: по тикету точная дата в отборе — день проекта для всех, а «час неактивности» остаётся у проекта.
- Без него: один и тот же отбор «4 декабря» давал бы двум людям разные сделки.
- Требование: [Что сделать, п. 4 и 6](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: у дня продажи, проигрыша и добавления товара «сегодня» — число смотрящего, а сутки — проекта: умолчание управляющей сессии, владелец его не подтверждал.

## 9. Пояс первой страницы

Code: `apps/api/src/time-zone/zones.ts:75-85` · key lines: 82, 84
```ts
export async function pageZones(
  db: Kysely<Database>,
  zones: TimeZones,
  raw: string | undefined,
): Promise<TimeZones | null> {
  if (raw === undefined) return zones
  const zone = zoneInCursor(raw)
  if (zone === undefined) return zonesOf(zones.project, null)
  if (zone === zones.viewer) return zones
  return isTimeZone(zone) && (await knownToDatabase(db, zone)) ? zonesOf(zones.project, zone) : null
}
```

- Что делает: следующая страница читается в поясе, записанном в курсоре. Курсор без пояса — в поясе проекта.
- Почему здесь: по тикету постраничное чтение идёт в поясе первой страницы. Курсор присылает клиент, поэтому незнакомый пояс сверяется с Node и с базой.
- Без него: сменили настройку между страницами — «сегодня» сдвинулось, строки потерялись или повторились. Выдуманный пояс дал бы 500 вместо 400.
- Требование: [Что сделать, п. 7](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: смена пояса проекта между страницами тестом не покрыта: это поведение прежнее.

## 10. Утреннее напоминание один раз

Code: `apps/api/src/notifications/reminders.ts:127-154` · key lines: 137, 143, 152
```ts
      with due as (
        select m.user_id, l.at::date as day
        from project p
        join project_member m on m.project_id = p.id and m.disabled_at is null
          and m.role_id = any(${reading.map((role) => role.id)}::uuid[])
        join "user" u on u.id = m.user_id and not u.banned
        left join notification_setting ns on ns.project_id = p.id and ns.user_id = m.user_id
        left join user_preference up on up.user_id = m.user_id
        cross join lateral (
          select ${now.toISOString()}::timestamptz
            at time zone coalesce(${storedZoneSql(sql.ref('up.time_zone'))}, p.timezone) as at
        ) l
        where p.id = ${id}
          -- Выключено (null) — сравнение не истинно.
          and extract(hour from l.at) >= case when ns.user_id is null
            then ${DEFAULT_MORNING_HOUR}::integer else ns.morning_hour end
          and (ns.morning_sent_on is null or ns.morning_sent_on < l.at::date)
        -- Участников уведомления блокируют ссылкой; порядок — как у lockTarget (members/service.ts),
        -- иначе запуск и правка двух участников ждали бы друг друга.
        order by m.user_id collate "C"
        for key share of m
      ), claimed as (
        insert into notification_setting as s (project_id, user_id, morning_sent_on)
        select ${id}::uuid, user_id, day from due
        on conflict (project_id, user_id) do update set morning_sent_on = excluded.morning_sent_on
          where s.morning_sent_on is null or s.morning_sent_on < excluded.morning_sent_on
        returning s.user_id, s.morning_sent_on as day
      ), today as (
```

- Что делает: день и час — в поясе получателя. Отмеченный день назад не идёт.
- Почему здесь: файл назван в тикете: смена пояса не даёт второго напоминания и не теряет его. Правило стоит дважды: при выборе людей и при отметке, которую может делать второй сервер.
- Без него: человек перелетел из Токио в Нью-Йорк, где ещё вчера, и получил бы утренний список второй раз.
- Требование: [Что сделать, п. 5](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: уехал туда, где день уже закончился, до своих девяти утра — список за этот день не приходит, как и при простое сервера.

## 11. Массовый перенос

Code: `apps/api/src/tasks/bulk.ts:147-161` · key lines: 152, 154, 155
```ts
function ownMove(
  { start_date, start_time, end_date, end_time }: TaskRow,
  zones: TimeZones | null,
  dayOf: (day: string) => string,
) {
  if (zones === null || start_date === null || start_time === null) return undefined
  const start = viewerClock({ date: start_date, time: start_time }, zones)
  const day = dayOf(start.date)
  const moved = projectClock({ ...start, date: day }, zones)
  const input = { startDate: moved.date, startTime: moved.time }
  if (end_date === null || end_time === null) return input
  const end = viewerClock({ date: end_date, time: end_time }, zones)
  const movedEnd = projectClock({ ...end, date: shiftDate(end.date, start.date, day) }, zones)
  return { ...input, endDate: movedEnd.date, endTime: movedEnd.time }
}
```

- Что делает: переносит задачу со временем на день запустившего так, чтобы на его часах время осталось прежним.
- Почему здесь: по тикету массовая операция идёт в поясе запустившего, и он записан в операции (`bulk_job.time_zone`): настройка при выполнении не читается. Оба пояса прочитаны один раз на порцию.
- Без него: настройку сменили, пока операция идёт, — часть задач встала бы на другой день.
- Требование: [Что сделать, п. 6](../issues/34-personal-time-zone.md#что-сделать)
- Риски и пробелы test-ов: что «поставить дату» и «сдвинуть» идут по часам запустившего — решение исполнителя, управляющая сессия его приняла. В ночь осеннего перевода часов задача может получить отказ «конец раньше начала»: записано в «Результате».

## 12. Что сознательно не меняли

- Хранение времени: задача записана часами проекта, как раньше; ответы API — тоже. Своими часами её покажет экран (crm-build/35).
- Ответы людям без настройки и ключам API.
- Запрос «все за неделю» без настройки: с личным поясом он быстрее, но ускорять прежний путь в этом тикете не просили.

## 13. Как проверено

Локально тесты не запускались: по условию поручения они идут на GitHub, на ветке bench. Там же — намеренные поломки правил и замер на 600 тыс. задач. Номера запусков, таблица скорости и то, что не проверено, — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Человек без настройки и человек, который сам выбрал пояс проекта. Чем отличаются их запросы списка задач?
   - Ответ: ничем. `zonesOf` даёт обоим одинаковые поля, и работает прежняя ветка SQL; лишнего чтения нет ни у кого.
   - Строки: `apps/api/src/time-zone/zones.ts:35-38`
2. Человек перелетел из Токио в Нью-Йорк сразу после утреннего списка. Почему второй не придёт и придёт ли завтрашний?
   - Ответ: отмеченный день идёт только вперёд. В Нью-Йорке ещё вчера, потом тот же день — оба не позже отмеченного. Следующий день позже, и список придёт.
   - Строки: `apps/api/src/notifications/reminders.ts:127-154`
3. Настройку сменили между первой и второй страницей. В каком поясе вторая и что будет, если пояс в курсоре выдуман?
   - Ответ: в поясе первой страницы, он записан в курсоре. Выдуманный пояс не знают Node или база — ответ 400.
   - Строки: `apps/api/src/time-zone/zones.ts:75-85`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Личный пояс действует на «сегодня», просрочку, неделю, следующую задачу и утренние напоминания; без настройки и у ключей API ответы прежние. Незнакомое базе имя пояса везде заменяется поясом проекта и не мешает другим людям. Узкая перепроверка на a93c8b4d — VERIFIED.
> Act on: none
> CI: прогон 51696770394 на a93c8b4d — зелёный.
>
> Could not verify: команды SQL проверяющий сам не запускал, вывод по коду и тестам CI
> Consider: `apps/api/src/time-zone/personal.test.ts:715` — сравнение «не больше» может пропустить одну лишнюю команду у человека с личным поясом
> Noted: `apps/api/src/time-zone/zones.ts:118` — имя, начинающееся с цифры или знака, возможно, пройдёт проверку вида; через API такое не сохранить
> Dismissed: none
> Review depth: max — четыре проверяющих и узкая перепроверка исправлений, scale 2026-12
> Review tokens: 737205

Code: `apps/api/src/time-zone/personal.test.ts:715-715` · key lines: 715

```ts
        expect(own.length, path).toBeLessThanOrEqual(none.length)
```

Code: `apps/api/src/time-zone/zones.ts:118-118` · key lines: 118

```ts
  sql<string | null>`(case when ${name} ~ '^(UTC|[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)+)$'
```
