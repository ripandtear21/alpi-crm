# Code story — crm-tasks 12: Тестовые задачи в pnpm seed

Kind: pr · Epic: crm-tasks · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

`pnpm seed` создавал проекты, людей, сделки, приём и историю, но ни одной задачи, а проекты seed (служебная `createProject` из `@alpi/db`) не получали даже стартовых типов задач. Владельцу и автотесту приёмки (тикет 13) не на чем проверить метку «следующая задача», экран «Задачі», календарь и напоминание. Кроме того, `--reset` унёс бы каскадом ручную задачу, поставленную на сделку seed: удаление сделки удаляет её задачи.
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), [Приёмка владельцем](../spec.md#приёмка-владельцем)

## 2. Метку сделки задаёт первая задача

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
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), пункт 1; [Done when](../issues/12-seed-tasks.md#done-when), пункт 1
- Риски и пробелы test-ов: тест плана считает метку по определению спецификации (ближайшая по началу невыполненная задача) и правилу просрочки из `list.ts`; самой метки в API ещё нет (тикет 07), её расчёт тест не проверяет.

## 3. Какие сделки получают задачи и выполненные с результатом

Code: `apps/api/src/seed/tasks-plan.ts:204-225` · key lines: 206, 208, 212, 217, 222
```ts
  for (const deal of plan.deals) {
    const about = nameOf(contacts.get(deal.contactKey)) ?? deal.title
    if (deal.status === 'open' && !deal.archived && random.chance(WITH_TASKS)) {
      const ownerKey = ownerOf(deal)
      const state = random.weighted(STATE_WEIGHTS)
      const n = random.int(1, 3)
      for (let i = 0; i < n; i++) {
        // Первая задаёт метку, остальные — будущие и позже неё.
        const slot =
          i === 0 ? labelSlot(state) : workSlot(random, addDays(today, random.int(15, 30) + i))
        task(`task-${deal.key}-${i + 1}`, slot, dealLinks(deal, ownerKey), about, false)
      }
    }
    // Выполненные — для истории: у части открытых сделок и у закрытых.
    if (random.chance(deal.status === 'open' ? 0.3 : 0.5)) {
      const ownerKey = ownerOf(deal)
      const n = random.int(1, 2)
      for (let i = 0; i < n; i++) {
        const slot = workSlot(random, addDays(today, -random.int(1, 90)))
        task(`task-${deal.key}-done-${i + 1}`, slot, dealLinks(deal, ownerKey), about, true)
      }
    }
```
- Что делает: у открытой неархивной сделки с вероятностью 0,7 — 1–3 невыполненные задачи; первая задаёт метку, остальные — на 15–30+ дней вперёд и метку не меняют. У части открытых (0,3) и закрытых (0,5) сделок — 1–2 выполненные задачи в прошлом; время выполнения (не позже «сейчас») и результат по значку типа задаёт `task()` — `apps/api/src/seed/tasks-plan.ts:163-174`.
- Почему здесь: доли 70 % и 30 % («жёлтый ⚠») и выполненные «для истории» — из тикета. Свой генератор со сдвигом зерна 14 (`plan.ts`) — по образцу истории: люди, сделки, приём и история при том же зерне не меняются.
- Без него: не было бы сделок без задач рядом со сделками с задачами и выполненных задач для истории.
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), пункты 1 и 2
- Риски и пробелы test-ов: ответственный задачи — ответственный сделки по плану; если массовая операция истории передала сделку другому, ответственный задачи остаётся прежним.

## 4. Задача через 20 минут у seed.manager02

Code: `apps/api/src/seed/tasks-plan.ts:290-306` · key lines: 291, 292, 293
```ts
    // Через 20 минут, на полчаса: напоминание за 15 минут приходит вскоре после seed.
    const soon = new Date(now.getTime() + FOCUS_SOON_MINUTES * 60_000)
    const start = localParts(SEED_TIMEZONE, soon)
    const end = localParts(SEED_TIMEZONE, new Date(soon.getTime() + 30 * 60_000))
    task(
      'task-focus-soon',
      {
        startDate: start.date,
        startTime: hhmm(start.minutes),
        endDate: end.date,
        endTime: hhmm(end.minutes),
      },
      links(0),
      about(0),
      false,
      call,
    )
```
- Что делает: задача «Звонок 📞» на полчаса, через 20 минут после «сейчас»; дата и время начала и конца считаются отдельно в поясе проекта, поэтому около полуночи задача уходит на следующий день целиком.
- Почему здесь: задача «сегодня через 20 минут после запуска seed» и неделя календаря у `seed.manager02@example.com` — из тикета; длительность полчаса — не записано.
- Без него: напоминание колокольчика (за 15 минут) нечем проверить руками сразу после seed.
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), пункт 1
- Риски и пробелы test-ов: ключ задачи постоянный — повторный запуск в другой день её не сдвигает; для свежего времени нужен `--reset` и запуск заново (записано в «Результат»).

## 5. Запись: стартовые типы проекта seed

Code: `apps/api/src/seed/tasks-store.ts:39-53` · key lines: 44, 53
```ts
    const hasTypes = await db
      .selectFrom('task_type')
      .select('id')
      .where('project_id', '=', pid)
      .executeTakeFirst()
    if (!hasTypes) await insertStarterTaskTypes(db, pid)
    const types = await db
      .selectFrom('task_type')
      .select(['id', 'name'])
      .where('project_id', '=', pid)
      .where('archived_at', 'is', null)
      .orderBy('sort')
      .orderBy('created_at')
      .execute()
    const typeByName = new Map(types.map((t) => [t.name, t.id]))
```
- Что делает: проекту seed без единого типа вставляет стартовый набор `insertStarterTaskTypes`; тип плана ищет по названию среди неархивных.
- Почему здесь: в истории тикета 02 записано, что проект из `createProject` (`@alpi/db`) набора не получает — «для тикета 12». Условие «ни одного типа» — то же, что в миграции `0037_task_type_starter`.
- Без него: вставка задачи нарушила бы внешний ключ `task_type_fkey`.
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), пункт 1 («стартовых типов»)
- Риски и пробелы test-ов: тест проверяет, что у обоих проектов ровно 22 типа в порядке `STARTER_TASK_TYPES`; ветка «тип переименовали — берётся первый неархивный» тестом не покрыта.

## 6. --reset: сначала задачи seed, затем сделки без ручных задач

Code: `apps/api/src/seed/store.ts:656-676` · key lines: 659, 660, 676
```ts
      // Задачи seed (тикет crm-tasks/12) — до сделок, контактов и организаций: оставшиеся после
      // этого задачи созданы руками и держат свои сделки, контакты и организации. Люди задачи
      // уходят каскадом, история задачи — триггером task_history_purge (0036_tasks).
      const tasks = await sql<{ id: string }>`
        delete from task t where t.project_id = ${pid} and ${marked('task', 't.id')}
        returning t.id
      `.execute(db)

      // Операции seed (тикет crm-history/08) — до сделок: заметки тестового ключа держали бы
      // сделки seed, строки истории и операции — ключ.
      const keys = await deleteSeedHistory(db, pid)

      // Сделка seed остаётся, если к ней руками добавили заметку, файл, строку товара или
      // участника: иначе они ушли бы каскадом вместе со сделкой. Сделка, в которую слита другая
      // (тикет crm-intake/02), тоже остаётся: скрытая ссылается на неё без каскада
      // (deal_merged_into_fkey), удаление сорвало бы сброс проекта.
      const deleteDeals = () =>
        sql<{ id: string }>`
        delete from deal d
        where d.project_id = ${pid} and ${marked('deal', 'd.id')} and ${notes('deal_id', 'd')}
          and not exists (select 1 from task t where t.deal_id = d.id)
```
- Что делает: удаляет только задачи, помеченные ссылкой `external_link` вида `task`; после этого любая оставшаяся задача — ручная, и сделка seed с ней не удаляется. Так же остаются контакт (`task_contact`) и организация (`task.organization_id`) с ручной задачей, проект с ручной задачей или своим типом задачи (`hasHandMadeData`) и тестовый ключ API, которым создана или удалена задача (`deleteSeedApiKeys`).
- Почему здесь: тикет — «`--reset` удаляет только созданное этой командой»; правило «запись seed, на которую ссылается ручная, остаётся» уже записано в комментарии `resetProjects` для заметок и файлов.
- Без него: каскад `task_deal_fkey … on delete cascade` (миграция 0036) унёс бы ручную задачу вместе со сделкой seed.
- Требование: [Что сделать](../issues/12-seed-tasks.md#что-сделать), пункт 2; [Done when](../issues/12-seed-tasks.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: семь мутантов — без условия пометки, без защиты сделки, контакта, организации, без «есть задача» и «свой тип задачи» в `hasHandMadeData`, без защиты тестового ключа API в `deleteSeedApiKeys` — каждый красит `tasks-store.test.ts`. Защита ключа проверена по `api_key_id`; ветка `deleted_by_api_key_id` того же условия отдельным тестом не проверена.

## 7. Что сознательно не меняли

- Новой колонки «задача seed» и миграции нет: пометка — `external_link`, как у всех записей seed.
- `apps/api/src/tasks/**` не тронут: задачи пишутся прямой вставкой без событий и строк истории, как требует тикет.
- Тесты — в `apps/api/src/seed/` (рядом с кодом, как называет тикет), а не в `apps/api/src/cli/seed.test.ts`: тот файл не в списке тикета.

## 8. Как проверено

`pnpm vitest run apps/api/src/seed/tasks-plan.test.ts` — exit 0, 6 тестов. `pnpm vitest run apps/api/src/seed/tasks-store.test.ts` — exit 0, 5 тестов (запись и повторный запуск, четыре сценария `--reset`: ручные задачи сделки, контакта и организации; задача без привязок; свой тип задачи; задача тестового ключа API). `pnpm vitest run apps/api/src/cli/seed.test.ts apps/api/src/cli/seed-nightly.test.ts apps/api/src/seed/` — exit 0, 36 тестов. Настоящий `pnpm seed` на чистой базе embedded-postgres, полный объём: код 0 (задач 7639 в ALPI и 537 во «Франч»), повторный — код 0, создано 0, `--reset` — код 0, «Удалено: задач 8176». `gate fast` (lint и typecheck) — exit 0. `pnpm verify` (раунд 1, до новых тестов) — exit 0, 132 файла и 1742 теста.

## Проверить себя

1. Почему у сегодняшней задачи со временем начало — не раньше чем через полчаса после «сейчас», а не любое время дня?
   - Ответ: задача со временем просрочена, как только прошёл её конец; утренняя задача в день, когда seed запущен вечером, дала бы красную метку вместо зелёной.
   - Строки: `apps/api/src/seed/tasks-plan.ts:185-190`
2. Почему задачи seed удаляются явно до сделок, а не уходят каскадом вместе с ними?
   - Ответ: после удаления помеченных задач каждая оставшаяся — ручная, и условие `not exists (select 1 from task …)` оставляет её сделку; каскад удалил бы и ручную задачу.
   - Строки: `apps/api/src/seed/store.ts:659-661`
3. Откуда в проекте seed берутся 22 типа задач, если проект создаёт не API?
   - Ответ: `writeTasks` вставляет стартовый набор сам, когда в проекте нет ни одного типа, — то же условие, что у миграции 0037.
   - Строки: `apps/api/src/seed/tasks-store.ts:39-44`

## 9. Что нашёл review и что осталось

> VERIFIED; debt: [low] apps/api/src/seed/store.ts:899 — ветка t.deleted_by_api_key_id = k.id не охранена тестом (мутант без неё зелёный); сбой без неё громкий — --reset падает на task_deleted_by_api_key_fkey, данные не теряются. Оба пункта первого раунда исправлены: тесты tasks-store.test.ts:260-283 и :285-338 краснеют на мутантах своих правил.
> Noted: [low] tasks-plan.ts:168 — время выполнения из киевских даты и времени разбирается как UTC, вреда нет (из раунда 1).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 40433
>
> could not verify: pnpm verify целиком после новых тестов локально не запускался (CI ci-ok на aeea68e зелёный); настоящий pnpm seed на чистой базе проверяющий не запускал

Code: `apps/api/src/seed/store.ts:899-899` · key lines: 899

```ts
        select 1 from task t where t.api_key_id = k.id or t.deleted_by_api_key_id = k.id
```
