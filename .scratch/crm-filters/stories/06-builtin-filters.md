# Code story — crm-filters 06: Встроенные фильтры: «Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців»

Kind: pr · Epic: crm-filters · Ticket: 06 · PR: - · Language: ru

## 1. Что было не так

Тикет 01 подготовил модель: у `saved_filter` есть `builtin_key` и ограничения встроенного фильтра. Самих встроенных фильтров не было ни в одном проекте. По spec.md их четыре, и каждый проект получает их сам при создании, каким бы путём проект ни создавался. Путей два: маршрут `POST /projects` через `public.create_project` и `createProject` из `pnpm seed`, который вставляет строку в `project` напрямую. Существующие проекты получают те же четыре фильтра.
- Требование: [Что сделать](../issues/06-builtin-filters.md#что-сделать)

## 2. Условия — константы в packages/shared

Code: `packages/shared/src/saved-filters/builtin.ts:52-76` · key lines: 60, 72
```ts
  {
    key: 'stale',
    type: 'deals',
    name: { uk: 'Застояні', ru: 'Застоявшиеся' },
    // «Час оновлення раніше за час неактивності»: у сделки этапа без срока условие ложно.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } },
      ],
    },
  },
  {
    key: 'older_than_3_months',
    type: 'deals',
    name: { uk: 'Старші трьох місяців', ru: 'Старше трёх месяцев' },
    // Создана раньше дня «3 місяці тому» в поясе проекта.
    conditions: {
      and: [
        { field: 'status', op: 'eq', value: 'open' },
        { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } },
      ],
    },
  },
]
```
- Что делает: `BUILTIN_FILTERS` хранит четыре фильтра: ключ, названия uk/ru и дерево условий языка фильтров. Условия по датам заданы относительными значениями (`rotting`, `months_ago`), а не датой создания фильтра. `builtinFilterName(key, language)` даёт название на языке интерфейса.
- Почему здесь: файл назван в тикете; условия взяты из таблицы spec.md «Встроенные фильтры». Статус задан явно во всех четырёх: условие на `status` снимает умолчание списков «только открытые».
- Без него: клиенту негде взять русское название встроенного фильтра, а тесту — эталон, с которым сверяется снимок в миграции.
- Требование: [Что сделать](../issues/06-builtin-filters.md#что-сделать), пункты 1 и 4; [Встроенные фильтры](../spec.md#встроенные-фильтры-тикет-06)
- Риски и пробелы test-ов: API отдаёт хранимое украинское `name` и ключ `builtin`. Выбор русского названия на клиенте этот PR не делает: решено без владельца, это записано в «Результат» тикета.

## 3. Триггер на project и разовая вставка — одна функция вставки

Code: `packages/db/migrations/0042_builtin_filters.ts:57-89` · key lines: 63, 64, 77, 84, 88
```ts
function insertBuiltins(projects: string): string {
  const json = JSON.stringify(BUILTIN_FILTERS).replaceAll("'", "''")
  return `
    insert into public.saved_filter (project_id, entity, name, visibility, builtin_key, filter)
    select p.id, 'deals', f.name, 'project', f.key, f.filter
    from ${projects} p
    cross join jsonb_to_recordset('${json}'::jsonb) as f(key text, name text, filter jsonb)
    on conflict (project_id, entity, builtin_key) where builtin_key is not null do nothing
  `
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(`
      create function public.project_builtin_filters()
        returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        ${insertBuiltins('(select new.id) ')};
        return null;
      end
      $$
    `)
    .execute(db)
  await sql`
    create trigger project_builtin_filters after insert on project
      for each row execute function public.project_builtin_filters()
  `.execute(db)

  await sql.raw(insertBuiltins('public.project')).execute(db)
}
```
- Что делает: один и тот же `insert … select` из снимка JSON работает в двух местах. В триггере `after insert on project` он берёт только новый проект, в разовой вставке — все проекты. `on conflict … do nothing` по уникальному индексу `saved_filter_builtin_once` (тикет 01) пропускает ключи, которые у проекта уже есть. Поэтому повторное применение добавляет только недостающие и не падает.
- Почему здесь: тикет требует триггер по образцу `project_role_templates` (`0004_roles.ts`) и снимок в самой миграции, без импорта `packages/shared`. Функция обычная, не `security definer`: проекты вставляет только владелец таблиц (служебная роль или `create_project` с его правами), а на владельца RLS не действует. Так же сделано в 0004.
- Без него: проект из `pnpm seed` остался бы без встроенных фильтров, если бы их создавал только маршрут. Без `on conflict` повторное применение после отката падало бы на уникальном индексе.
- Требование: [Что сделать](../issues/06-builtin-filters.md#что-сделать), пункты 2 и 3; [Done when](../issues/06-builtin-filters.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: откат убирает только триггер и функцию, строки фильтров остаются: схема 0039 их вмещает, а откат 0039 удаляет встроенные сам. Изменить условия позже можно только новой миграцией, которая обновит и строки, и функцию.

## 4. Повторное применение: только недостающие, те же строки

Code: `packages/db/src/builtin-filters.test.ts:128-154` · key lines: 136, 145, 146, 150, 153
```ts
  it('повторное применение не дублирует и добавляет только недостающие', async () => {
    const before = await ids(existingId)
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction])).toEqual([[MIGRATION, 'Down']])

    // Без триггера новый проект встроенных не получает; у существующего пропал один встроенный.
    const between = await newProject()
    expect(await builtins(between.id)).toEqual([])
    await db
      .deleteFrom('saved_filter')
      .where('project_id', '=', existingId)
      .where('builtin_key', '=', 'lost')
      .execute()

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual([[MIGRATION, 'Success']])
    expect(await builtins(between.id)).toEqual(shaped)
    expect(await builtins(existingId)).toEqual(shaped)
    // Три уцелевших — те же строки, добавлен только недостающий.
    const after = await ids(existingId)
    const kept = before.filter((row) => row.builtin_key !== 'lost')
    expect(after.filter((row) => row.builtin_key !== 'lost')).toEqual(kept)

    // Триггер снова на месте.
    expect(await builtins((await newProject()).id)).toEqual(shaped)
  })
```
- Что делает: откатывает 0042 и применяет её снова. Проверяет, что проект без фильтров получает все четыре, а у проекта с тремя из четырёх добавляется только недостающий: id уцелевших строк не меняются. После этого новый проект снова получает фильтры через триггер.
- Почему здесь: тикет называет «тесты рядом»; в этом же файле — проекты из `createProject` и из `public.create_project`.
- Без него: дубль или падение при повторном применении нашлось бы только на рабочей базе.
- Требование: [Done when](../issues/06-builtin-filters.md#done-when), пункт 2
- Риски и пробелы test-ов: мутанты «нет триггера», «нет разовой вставки» и «нет `on conflict`» дают exit 1 на этом файле.

## 5. Условия на PostgreSQL: граница «3 місяці тому» по поясу проекта

Code: `apps/api/src/filters/builtin.test.ts:339-356` · key lines: 341, 342, 351, 353
```ts
    it('«Старші трьох місяців» — создана раньше дня «3 місяці тому» в поясе проекта', async () => {
      const pipeline = await createPipeline()
      // В момент NOW по Киеву 4 декабря: «3 місяці тому» — 4 сентября, его полночь по Киеву
      // (UTC+3) — 3 сентября 21:00 UTC. По UTC «сегодня» было бы 3 декабря, граница — 3 сентября.
      const ids = await seed(pipeline, [
        { createdAt: '2026-09-03T20:59:00Z' }, // 0: 3 вер. 23:59 по Киеву — да
        { createdAt: '2026-09-03T21:00:00Z' }, // 1: 4 вер. 00:00 по Киеву — нет
        { createdAt: '2026-11-01T10:00:00Z' }, // 2: месяц назад — нет
        { createdAt: '2026-01-15T10:00:00Z' }, // 3: давно — да
        { createdAt: '2026-01-15T10:00:00Z', status: 'lost' }, // 4: давно, но проиграна — нет
        { createdAt: '2026-01-15T10:00:00Z', status: 'won' }, // 5: давно, но выиграна — нет
      ])
      expect(await matching(pipeline, 'older_than_3_months')).toEqual(pick(ids, 0, 3))
      // Сутками позже граница сдвигается на 5 сентября: сделка 1 тоже старше трёх месяцев.
      expect(await matching(pipeline, 'older_than_3_months', '2026-12-04T22:30:00.000Z')).toEqual(
        pick(ids, 0, 1, 3),
      )
    })
```
- Что делает: `matching` читает условия фильтра из базы — ту строку, что записал триггер, — пропускает их через `parseFilter` и построитель `compileFilter` в заданный момент в поясе Киева. Момент NOW выбран так, что по Киеву уже 4 декабря, а по UTC ещё 3-е: граница по UTC дала бы другой ответ для сделки 0.
- Почему здесь: тикет называет `apps/api/src/filters` местом тестов, а построитель живёт в `apps/api`. В том же файле проверено, что снимок миграции совпадает с `BUILTIN_FILTERS`: `@alpi/db` от `@alpi/shared` не зависит, поэтому сверка возможна только здесь.
- Без него: ошибка в снимке миграции (другой статус, `n`, оператор) не была бы видна: тест констант в shared её не видит.
- Требование: [Done when](../issues/06-builtin-filters.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: мутанты снимка миграции (статус `won` у «Застояні», `n: 2`, `not_empty` у «без задач») дают exit 1 на этом файле.

## 6. Что сознательно не меняли

- `apps/api/src/saved-filters/service.ts`: API не переводит название. Языка интерфейса пользователя у API нет, поэтому клиент выбирает название через `builtinFilterName`. Решено без владельца, это записано в «Результат» тикета.
- `apps/api/src/filters/lists.test.ts` и `custom-fields.test.ts` — файлы соседнего тикета 16. В `lists.test.ts` с разрешения оркестратора (раунд 1, красный CI) изменён только тест «сохранённые фильтры: менеджеру для проекта — 403…». Он ждал ровно один фильтр, а у проекта теперь ещё четыре встроенных. Теперь тест проверяет, что встроенные видит каждый участник, и сравнивает остальные фильтры без них. `custom-fields.test.ts` не трогали: сохранённые фильтры он не перечисляет.
- Тесты, которые сами вставляли встроенный `lost` (`apps/api/src/saved-filters/filters.test.ts`, `legacy.test.ts`, `packages/db/src/saved-filters.test.ts`), теперь берут фильтр, созданный триггером. Ключи встроенных в тесте модели проверяются на сущности `contacts`. В списки миграций семи тестов добавлена строка `0042_builtin_filters`.

## 7. Как проверено

- `pnpm vitest run packages/db/src/builtin-filters.test.ts apps/api/src/filters/builtin.test.ts packages/shared/src/saved-filters` — exit 0, 18 тестов.
- `pnpm vitest run packages/db/src/saved-filters.test.ts` и `packages/db/src/project-isolation.test.ts` по отдельности — exit 0 (вместе с двумя другими файлами под нагрузкой машины тесты отката упирались в таймаут 30 с).
- `pnpm vitest run apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/legacy.test.ts` — exit 0; миграционные тесты notes, trash, history/undo с `--no-file-parallelism` — exit 0; `updated-at-touch`, `task-types`, `projects`, `contacts/filter-id`, `deals/filter-id`, `pipedrive-filters` — exit 0.
- `pnpm vitest run apps/api/src/cli/seed.test.ts` — exit 0, 22 теста за 158 с.
- `pnpm vitest run apps/api/src/filters/lists.test.ts` — exit 0. Мутант без исключения встроенных из сравнения даёт exit 1 с той же ошибкой, что CI: `expected [ …(5) ] to deeply equal [ Array(1) ]`.
- Семь мутантов (нет триггера; нет разовой вставки; нет `on conflict`; статус `won` у «Застояні» в снимке; `n: 2` в снимке и в константе; `not_empty` у «без задач») — каждый даёт exit 1.
- `gate fast` — exit 0 (lint, typecheck).

## Проверить себя

1. Почему повторное применение миграции не падает на уникальном индексе встроенных, хотя у существующих проектов фильтры уже есть?
   - Ответ: вставка идёт с `on conflict (project_id, entity, builtin_key) … do nothing`. Уже существующие ключи пропускаются, добавляются только недостающие.
   - Строки: `packages/db/migrations/0042_builtin_filters.ts:64`
2. Почему проект из `pnpm seed` получает встроенные фильтры, хотя seed не вызывает `create_project`?
   - Ответ: фильтры создаёт триггер `after insert on project`, а он срабатывает на любую вставку в `project`, в том числе прямую из `createProject`.
   - Строки: `packages/db/migrations/0042_builtin_filters.ts:83-86`
3. Почему совпадение снимка миграции с константами проверяется в `apps/api`, а не в `packages/db`?
   - Ответ: `@alpi/db` не зависит от `@alpi/shared`, а миграция не импортирует shared. Строки из базы и `BUILTIN_FILTERS` доступны вместе только в `apps/api`.
   - Строки: `apps/api/src/filters/builtin.test.ts:286-297`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] .scratch/crm-filters/issues/06-builtin-filters.md:42 — название встроенного фильтра на языке интерфейса выбирает клиент через builtinFilterName (packages/shared/src/saved-filters/builtin.ts:79), но в apps/web его никто не вызывает: меню списка сделок (apps/web/src/routes/deals/list/list-view.tsx:279) показывает item.name, и пользователи с русским интерфейсом увидят украинские названия; решение «decided without the owner» — подтвердить у владельца и добавить пункт в тикет 08 (меню фильтров).
> Noted: [low] .scratch/crm-filters/issues/06-builtin-filters.md:22-30 — Evidence пунктов 1–5 на 7496d2f (до rebase), результаты на ee0facd те же; новые строки добавляются при закрытии. [low] .scratch/crm-filters/issues/06-builtin-filters.md:32 — пункт 6 без ci-check; добавляется ссылкой на запуск 47313194886 (success на ee0facd).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 68994
> Could not verify: self_check исполнителя (сделаны свои мутанты); скриншоты не нужны — дифф не меняет веб-интерфейс.

Code: `.scratch/crm-filters/issues/06-builtin-filters.md:42-42` · key lines: 42

```md
## Результат
```

Code: `packages/shared/src/saved-filters/builtin.ts:79-79` · key lines: 79

```ts
export function builtinFilterName(key: BuiltinFilterKey, language: BuiltinFilterLanguage): string {
```

Code: `apps/web/src/routes/deals/list/list-view.tsx:279-279` · key lines: 279

```tsx
          : item.name,
```

Code: `.scratch/crm-filters/issues/06-builtin-filters.md:22-30` · key lines: 22

```md

- `packages/shared/src/saved-filters/builtin.ts` — новое
- `packages/shared/src/index.ts` — экспорт, если `saved-filters/index.ts` его не отдаёт
- `packages/db/migrations/**` — новая миграция: функция, триггер на `project`, вставка в существующие проекты
- тесты рядом

## Done when

- [ ] Тест: проект, созданный через `createProject` (`packages/db/src/project.ts:13`, путь `pnpm seed`), получает ровно четыре встроенных фильтра сделок с видимостью «проект»; проект, созданный маршрутом (`public.create_project`), — тоже.
```

Code: `.scratch/crm-filters/issues/06-builtin-filters.md:32-32` · key lines: 32

```md
- [ ] Тест: миграция добавляет их в существующий проект и при повторном применении не дублирует.
```
