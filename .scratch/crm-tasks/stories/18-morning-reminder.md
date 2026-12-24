# Code story — crm-tasks 18: Утреннее напоминание о задаче без времени

Kind: pr · Epic: crm-tasks · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

Напоминание приходило только о задаче, у которой есть время. О задаче «на сегодня» без времени CRM молчала, и человек узнавал о ней, только открыв список.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)

## 2. Кому пора и отметка дня

Code: `apps/api/src/notifications/reminders.ts:120-144` · key lines: 132, 134, 137, 142, 143
```ts
      with due as (
        select m.user_id, l.at::date as day
        from project p
        cross join lateral (
          select ${now.toISOString()}::timestamptz at time zone p.timezone as at
        ) l
        join project_member m on m.project_id = p.id and m.disabled_at is null
          and m.role_id = any(${reading.map((role) => role.id)}::uuid[])
        join "user" u on u.id = m.user_id and not u.banned
        left join notification_setting ns on ns.project_id = p.id and ns.user_id = m.user_id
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
```
- Что делает: берёт участников, чей час по поясу проекта наступил, и отмечает у них сегодняшний день в `morning_sent_on`. Дальше идут только те, у кого отметка поставлена этим запросом.
- Почему здесь: пункт 5 тикета — одно напоминание в день при перезапуске, двух серверах и смене часа. Файл назван в тикете. Запускает его та же фоновая задача раз в минуту.
- Без него: два сервера в одну минуту записали бы по уведомлению каждый, а смена часа с 9 на 11 дала бы второе.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)
- Риски и пробелы test-ов: test держит строку настройки занятой, пока оба запуска не встанут в очередь. Порядок блокировок участников (строка 137) отдельным test-ом не закреплён.

## 3. Какие задачи и сколько уведомлений

Code: `apps/api/src/notifications/reminders.ts:145-157` · key lines: 148, 149, 153, 156, 157
```ts
      ), today as (
        select t.id, t.owner_id, c.day, count(*) over (partition by t.owner_id)::integer as total
        from claimed c
        join task t on t.project_id = ${id} and t.owner_id = c.user_id and t.start_date = c.day
          and t.start_time is null and t.done_at is null and t.deleted_at is null
      )
      insert into notification (project_id, user_id, kind, task_id, count, task_day)
      select ${id}::uuid, owner_id, ${kind}::text, id, 1, day
      from today where total <= ${MORNING_SEPARATE_MAX}
      union all
      select distinct ${id}::uuid, owner_id, ${kind}::text, null::uuid, total, day
      from today where total > ${MORNING_SEPARATE_MAX}
      order by id
```
- Что делает: у отмеченных людей считает невыполненные задачи, которые начинаются сегодня и не имеют времени. До пяти — по уведомлению на задачу, больше — одно с числом. Вставляет по порядку id задачи: передача сделки блокирует задачи в том же порядке.
- Почему здесь: пункты 2–4 тикета. Отметка дня и уведомления — один запрос: сбой отменяет и то и другое, и через минуту попытка повторится.
- Без него: после загрузки из Pipedrive пришли бы уведомления о всех старых задачах. Без порядка вставки запуск и передача сделки могли бы ждать друг друга, и передача упала бы.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)
- Риски и пробелы test-ов: задача, которая появилась после часа человека, сегодня не напоминает. Это решение исполнителя, на него есть test.

## 4. Форма в базе

Code: `packages/db/migrations/0085_morning_reminder.ts:32-57` · key lines: 36, 37, 49, 50
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await setKinds(db, [...KINDS, MORNING])
  await sql`
    alter table notification
      add column task_day date,
      add constraint notification_morning_shape check (
        case when kind = ${sql.lit(MORNING)}
          then task_day is not null
            and num_nonnulls(task_start_at, actor_user_id, actor_api_key_id) = 0
          else task_day is null
        end
      )
  `.execute(db)
  await sql`grant insert (task_day) on notification to alpi_app`.execute(db)

  await sql`
    alter table notification_setting
      add column morning_hour integer default 9,
      add column morning_sent_on date,
      add constraint notification_setting_morning_hour_range check (morning_hour between 0 and 23)
  `.execute(db)
  await sql`
    grant insert (morning_hour, morning_sent_on), update (morning_hour, morning_sent_on)
      on notification_setting to alpi_app
  `.execute(db)
}
```
- Что делает: добавляет вид `task_morning`, день напоминания, час и отметку дня. У вида обязателен день и нет автора.
- Почему здесь: номер 0085 дан в поручении, начальное состояние — после 0084. Таблицы прежние, их row-level security не меняется.
- Без него: час и отметку негде хранить, а роль приложения не смогла бы их записать.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)
- Риски и пробелы test-ов: откат стирает утренние уведомления и выбранный час. Test сверяет столбцы, права и проверки обеих таблиц до и после отката.

## 5. Час в настройке

Code: `apps/api/src/notifications/routes.ts:312-329` · key lines: 312, 315, 322, 324
```ts
  if (minutes === undefined ? hour === undefined : !REMINDER_MINUTES.includes(minutes as never)) {
    return invalid('reminderMinutes')
  }
  const change = {
    ...(minutes === undefined ? {} : { reminder_minutes: minutes as ReminderMinutes }),
    ...(hour === undefined ? {} : { morning_hour: hour }),
  }
  const row = await c
    .get('db')
    .insertInto('notification_setting')
    .values({ project_id: c.get('projectId'), user_id: recipientOf(c), ...change })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet({ ...change, updated_at: sql`now()` }),
    )
    .returning(['reminder_minutes', 'morning_hour'])
    .executeTakeFirstOrThrow()
  return ok(settingsView(row))
}
```
- Что делает: сохраняет только присланное поле — минуты или час. `null` в часе значит «выключено».
- Почему здесь: пункт 1 тикета: час в личной настройке рядом с «Нагадувати за». Файл назван в тикете.
- Без него: вкладка, открытая до обновления, шлёт одни минуты и сбросила бы час.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)
- Риски и пробелы test-ов: час — любой от 0 до 23. Включили после своего часа — напоминание придёт сразу, если сегодня его не было.

## 6. Ссылка открывает тот же день

Code: `apps/web/src/routes/tasks/tasks-page.tsx:326-346` · key lines: 329, 331, 337, 346
```tsx
    const linkDay = tasksSearchDay(search)
    if (linkDay !== null) {
      refilter(() => {
        chooseTypes([])
        setQuick('period')
        setRange({ from: linkDay, to: linkDay })
      })
    }
    if (written.current === null) {
      written.current = searchKey
      // Выбор из памяти браузера — в адрес, чтобы «назад» и закладка вернули его же.
      if (!hasTasksSearch(search) || linkDay !== null) writeSearch(menu)
      return
    }
    if (!hasTasksSearch(search)) {
      writeSearch(menu)
      return
    }
    written.current = searchKey
    const next = tasksMenuFromSearch(search)
    if (linkDay !== null) writeSearch(next)
```
- Что делает: ссылка общей строки несёт день. Экран ставит «Період» на этот день, выбирает «Я», снимает запомненные чипы типов и убирает день из адреса.
- Почему здесь: пункт 2 тикета: ссылка на список за сегодня. Файл в тикете не назван: без него экран не умел открыться на одном дне.
- Без него: ссылка открыла бы список с последним выбором из памяти браузера, и задач в нём было бы меньше, чем в строке.
- Требование: [Что сделать](../issues/18-morning-reminder.md#что-сделать)
- Риски и пробелы test-ов: в списке есть и задачи со временем, поэтому их бывает больше, чем в строке. Чипы сбрасываются и для календаря: выбор у них общий.

## 7. Что сознательно не меняли

- Напоминание за N минут: условия прежние; вынесен общий обход проектов, вставка идёт по порядку id задачи.
- Прежние виды уведомлений, изоляцию проектов, применённые миграции.
- Личный часовой пояс — отдельный тикет (пункт 30 решения владельца).

## 8. Как проверено

- `pnpm vitest run apps/api/src/notifications/morning-reminders.test.ts` — exit 0, 14 test-ов: час, выключено, пять и шесть задач, перенос, смена ответственного, одновременный запуск, порядок блокировки задач, летнее время, пояс проекта.
- `pnpm vitest run packages/db/src/morning-reminder.test.ts` и `project-isolation.test.ts` — exit 0: форма, изоляция, откат.
- `pnpm vitest run apps/web/src/layout/notifications-bell.test.tsx` и `apps/web/src/routes/tasks/tasks-route.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Двенадцать намеренных поломок правил, каждую ловит test.
- Замер на 600 тысячах задач — в «Результате» тикета.
- 12 снимков с локального стенда, 390 и 1440 px, обе темы: `.scratch/crm-tasks/evidence/18-*`.
- Не проверено локально: полный набор test-ов и e2e.

## Проверить себя

1. Человеку напомнили в 9:00, потом он сменил час на 11. Почему второго напоминания нет?
   - Ответ: в 9:00 в его настройке отмечен сегодняшний день. Смена часа отметку не трогает, и до завтра он в выборку не попадает.
   - Строки: `apps/api/src/notifications/reminders.ts:132-134`
2. Два сервера одновременно увидели, что день ещё не отмечен. Почему уведомление одно?
   - Ответ: второй ждёт строку настройки, а после первого проверяет условие заново. День уже отмечен, строка не возвращается, и задач для неё не ищут.
   - Строки: `apps/api/src/notifications/reminders.ts:140-144`
3. Уведомление «На сьогодні 7 задач» открыли на следующий день. Какой список покажет ссылка?
   - Ответ: за день напоминания: он записан в уведомлении и передан в ссылке. Кнопка «Сьогодні» показала бы уже другой день.
   - Строки: `apps/web/src/layout/notifications-bell.tsx:419-425`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка db58d5e0: все находки первой проверки исправлены, тесты ловят поломку.
>
> Act on: none
> CI: прогон 51599487580 на db58d5e0 — зелёный.
>
> Could not verify: замер на 600 тыс. задач после сортировки вставки не повторялся
> Consider: none
> Noted: ссылка из напоминания сбрасывает чипы типа задачи и в календаре — они общие
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 194546
