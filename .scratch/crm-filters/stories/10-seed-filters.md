# Code story — crm-filters 10: Правдоподобные фильтры, «Обране», закреплённые и застоявшиеся сделки в pnpm seed

Kind: pr · Epic: crm-filters · Ticket: 10 · PR: - · Language: ru

## 1. Что было не так

`pnpm seed` создавал людей, сделки, приём, историю и задачи, но ни одного сохранённого фильтра. В проектах seed были только четыре стартовых фильтра, которые создаёт сам проект. «Обране», закреплённых фильтров и сроков неактивности этапов не было. Поэтому меню «Фільтр», строка закреплённых, вкладка «Застояні» и отметка на канбане на локальной базе были пустыми, и проверить их руками было не на чем.
- Требование: [Что сделать](../issues/10-seed-filters.md#что-сделать), [Seed](../spec.md#seed-тикет-10)

## 2. Условия плана проверяет parseFilter, а не seed

Code: `apps/api/src/seed/filters-store.ts:72-87` · key lines: 75, 80, 81, 86
```ts
    for (const filter of plan.filters.filters) {
      const owner = 'userKey' in filter.owner ? memberId(filter.owner.userKey) : apiKeyId
      const teamId = filter.teamKey === null ? null : (teams.get(filter.teamKey) ?? null)
      const resolved = resolveRefs(filter.conditions, refs, teams)
      if (owner === null || (filter.teamKey !== null && teamId === null) || resolved === null) {
        counts.skipped++
        continue
      }
      const parsed = parseFilter(filter.entity, resolved, refs.catalog[filter.entity])
      if (!parsed.ok) {
        throw new Error(
          `условия фильтра seed ${filter.key} не прошли parseFilter: ${parsed.error.path} — ${parsed.error.message}`,
        )
      }
      writable.push({ ...filter, conditions: parsed.filter })
    }
```
- Что делает: план (`filters-plan.ts`) пишет условия ссылками — этап по воронке и названию, причина проигрыша, команда, тип задачи, вариант поля SQL. Здесь ссылки становятся id проекта. Затем условия проходят `parseFilter` из `@alpi/shared` по каталогу пользовательских полей проекта. В базу идёт то, что вернул `parseFilter`: код поля `custom.sql` уже заменён на id. Фильтр, чьей ссылки в проекте нет (этап переименовали руками) или чей автор больше не участник, пропускается. Условие, которое `parseFilter` не принял, — ошибка seed.
- Почему здесь: тикет требует писать своим кодом seed, не правя `apps/api/src/saved-filters/**`, и проверять условия `parseFilter` (пункт 2). Бриф добавляет: проверять именно `parseFilter` из `@alpi/shared`.
- Без него: фильтр с опечаткой в поле или с кодом вместо id лёг бы в базу, а API отказался бы его применять.
- Требование: [Что сделать, пункт 2](../issues/10-seed-filters.md#что-сделать)
- Риски и пробелы test-ов: тест повторно прогоняет `parseFilter` по каждому сохранённому фильтру и сравнивает результат с хранимым — мутант «хранить без `parseFilter`» красный. Каталог полей seed собирает сам, без прав роли: поле скрытой группы seed считает видимым.

## 3. Сроки неактивности — только там, где есть застоявшиеся сделки

Code: `apps/api/src/seed/filters-plan.ts:479-503` · key lines: 486, 492, 494
```ts
function rottingOf(plan: ProjectPlan, now: Date): PlannedRotting[] {
  const pipelines = PROJECT_PRESETS[plan.preset].pipelines
  const result: PlannedRotting[] = []
  for (const [pipelineCode, stageName, days] of ROTTING_CANDIDATES[plan.code] ?? []) {
    if (result.length >= ROTTING_STAGES) break
    const stageIndex = pipelines.find((p) => p.code === pipelineCode)?.stages.indexOf(stageName)
    if (stageIndex === undefined || stageIndex < 0) continue
    const stale = plan.deals.some(
      (d) =>
        d.pipelineCode === pipelineCode &&
        d.stageIndex === stageIndex &&
        d.status === 'open' &&
        !d.archived &&
        d.stageChangedAt.getTime() < now.getTime() - days * DAY,
    )
    if (stale) {
      result.push({
        key: `rotting:${days}:${pipelineCode}:${stageName}`,
        pipelineCode,
        stageName,
        days,
      })
    }
  }
  return result
```
- Что делает: из списка этапов-кандидатов берёт до трёх, на которых по плану есть открытая неархивная сделка без движения дольше срока. Время последнего движения сделки плана — `stageChangedAt`, его же seed пишет в `updated_at`. Ключ пометки хранит срок: по нему `--reset` узнаёт, менял ли срок человек.
- Почему здесь: тикет требует срок у двух-трёх этапов и сделки на них, не обновлявшиеся дольше срока, чтобы «Застояні» были видны (пункт 1). Почему этапы выбираются по данным плана, а не жёстко — не записано; так «Застояні» не пусты при любом масштабе `--scale`.
- Без него: срок мог бы попасть на этап, где все сделки свежие, и «Застояні» остались бы пустыми.
- Требование: [Что сделать, пункт 1](../issues/10-seed-filters.md#что-сделать)
- Риски и пробелы test-ов: план видит только сделки плана. Если история seed сдвинет `updated_at` у всех сделок этапа, этап останется со сроком без застоявшихся сделок. Тест проверяет, что «Застояні» не пусты через API в обоих проектах.

## 4. Две свежие сделки «сегодня» — не в основной воронке ALPI

Code: `apps/api/src/seed/filters-plan.ts:517-527` · key lines: 518, 522, 524, 527
```ts
function freshLeads(plan: ProjectPlan, pipelineCode: string, title: string, now: Date): void {
  const busy = new Set(
    plan.deals.filter((d) => d.pipelineCode === pipelineCode).map((d) => d.contactKey),
  )
  const people = plan.contacts
    .filter((c) => c.key.startsWith('contact-') && !busy.has(c.key))
    .slice(0, FRESH_LEADS)
  people.forEach((contact, i) => {
    const at = new Date(now.getTime() - (i + 1) * 10_000)
    plan.deals.push({
      key: `fresh-deal-${i + 1}`,
```
- Что делает: добавляет две открытые сделки первого этапа, созданные за секунды до «сейчас», у людей без сделки в этой воронке. В ALPI — воронка «Автовебінари», во «Франче» — «Франч». Ключ `fresh-deal-N`, а не `deal-…`: объёмы сделок плана в тестах seed не меняются.
- Почему здесь: сделки плана созданы не позже вчерашнего дня, а время приёма заявок seed сдвигает в прошлое. Без свежих сделок фильтр «Новий лід сьогодні» был бы пуст, а тикет требует, чтобы каждый фильтр проекта находил записи seed. Основная воронка ALPI не годится: шаг 7 приёмки `e2e/acceptance.spec.ts` архивирует все её «Новий лід», созданные до сегодня, и ждёт пустую колонку.
- Без него: тест «каждый фильтр проекта отдаёт хотя бы одну сделку» падал на «Новий лід сьогодні».
- Требование: [Done when, пункт 1](../issues/10-seed-filters.md#done-when)
- Риски и пробелы test-ов: повторный запуск seed на другой день свежих сделок не обновляет — «сьогодні» снова пуст до `--reset`. Приёмку e2e локально не запускали (правило проекта), её проверит CI.

## 5. --reset: только помеченное seed, срок — если его не меняли

Code: `apps/api/src/seed/filters-store.ts:203-224` · key lines: 205, 210, 218
```ts
  `.execute(db)
  await sql`
    delete from filter_favorite f
    where f.project_id = ${pid} and ${marked('filter_favorite', 'f.id')}
  `.execute(db)
  const filters = await sql<{ id: string }>`
    delete from saved_filter f
    where f.project_id = ${pid} and f.builtin_key is null and ${marked('saved_filter', 'f.id')}
    returning f.id
  `.execute(db)
  await sql`
    update stage s set rotting_days = null
    from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = 'stage'
      and l.entity_id = s.id::text and s.project_id = ${pid}
      and s.rotting_days = split_part(l.external_id, ':', 2)::int
  `.execute(db)
  await sql`
    delete from external_link
    where project_id = ${pid} and source = ${SEED_SOURCE} and entity_type = 'stage'
  `.execute(db)
  return filters.rows.length
```
- Что делает: удаляет закреплённые, «Обране» и фильтры, помеченные ссылкой seed. Стартовые фильтры отличаются по `builtin_key` в базе и не трогаются. Срок этапа снимается, только если он равен сроку из ключа пометки. Пометки этапов удаляются все.
- Почему здесь: тикет — «`--reset` удаляет только созданное seed» (пункт 3). Бриф: стартовые отличать по `builtin_key` в базе, а не по полю ответа API (сосед, тикет 29, убирает поле `builtin`).
- Без него: `--reset` унёс бы фильтры людей или снял бы срок, который человек поставил после seed.
- Требование: [Что сделать, пункт 3](../issues/10-seed-filters.md#что-сделать), [Done when, пункт 2](../issues/10-seed-filters.md#done-when)
- Риски и пробелы test-ов: «Обране» и закреплённые, которые человек отметил на фильтре seed, уходят каскадом вместе с фильтром. Тест держит этот случай: звёздочка администратора на фильтре seed после `--reset` исчезла.

## 6. Проект остаётся, если в нём есть фильтры людей

Code: `apps/api/src/seed/store.ts:998-1000` · key lines: 998, 999, 1000
```ts
      or exists (select 1 from saved_filter where project_id = ${pid} and builtin_key is null)
      or exists (select 1 from filter_favorite where project_id = ${pid})
      or exists (select 1 from filter_pin where project_id = ${pid})
```
- Что делает: после удаления помеченного seed всё оставшееся — фильтры кроме стартовых, «Обране» и закреплённые — считается созданным людьми и держит проект seed.
- Почему здесь: тикет называет `apps/api/src/seed/**`; правило «проект seed удаляется целиком, только если в нём не осталось ничего созданного не командой» записано в `store.ts` до этого тикета.
- Без него: `--reset` удалил бы проект вместе с фильтрами людей каскадом.
- Требование: [Done when, пункт 2](../issues/10-seed-filters.md#done-when)
- Риски и пробелы test-ов: тест кладёт руками все три вида записей сразу. Убрать одну из трёх строк он не заметит: проект удержат две другие. Мутант, убирающий все три, красный.

## 7. Что сознательно не меняли

- `apps/api/src/saved-filters/**` и стартовые фильтры проекта — их создаёт и меняет проект (тикеты 06, 29).
- Миграций нет: пометки — строки `external_link` с видами `saved_filter`, `filter_favorite`, `filter_pin` и `stage`.

## 8. Как проверено

- `pnpm vitest run apps/api/src/seed/filters-store.test.ts apps/api/src/cli/seed.test.ts apps/api/src/seed/tasks-store.test.ts` — exit 0, 29 passed.
- `pnpm vitest run` по остальным тестам seed (`tasks-plan`, `drain`, `rates`, `seed-nightly`) — exit 0.
- gate fast — exit 0, `[gate] green (fast)`.

## Проверить себя

1. Человек поменял срок неактивности этапа, который поставил seed, с 14 на 15 дней. Что сделает `--reset` с этим сроком и почему?
   - Ответ: оставит 15. Срок снимается, только если он равен числу из ключа пометки `rotting:14:…`.
   - Строки: `apps/api/src/seed/filters-store.ts:214-218`
2. Почему свежие сделки «сегодня» лежат в воронке «Автовебінари», а не в основной воронке ALPI?
   - Ответ: приёмка e2e архивирует все «Новий лід» основной воронки, созданные до сегодня, и ждёт пустую колонку; свежая сделка в ней сломала бы этот шаг.
   - Строки: `apps/api/src/seed/filters-plan.ts:517-527`
3. Почему в базу пишется `parsed.filter`, а не условия плана с подставленными id?
   - Ответ: `parseFilter` приводит условия к виду, который ждёт API: код поля `custom.sql` — к id, id — к нижнему регистру.
   - Строки: `apps/api/src/seed/filters-store.ts:80-86`
