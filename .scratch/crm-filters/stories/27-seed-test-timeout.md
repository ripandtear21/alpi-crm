# Code story — crm-filters 27: Причина зависания `seed.test.ts` на 360 с

Kind: pr · Epic: crm-filters · Ticket: 27 · PR: - · Language: ru

## 1. Что было не так

`seed.test.ts` в CI время от времени шёл 360 с вместо 6–10 и падал по таймауту — с 2026-12-03 в первой попытке девяти запусков. Тикет crm-filters/26 причину не нашёл. Висел не замок и не цикл `drain.ts`, а один запрос: полный пересчёт пар дублей проекта в `writeIntake` сразу после записи проекта. Когда статистика планировщика говорит «таблица пуста» у уже заполненных `contact` и `contact_phone`, PostgreSQL выбирает четыре вложенных цикла (около 426⁴ строк) и считает минуты вместо 0,1 с.
- Требование: [Что сделать](../issues/27-seed-test-timeout.md#что-сделать)

## 2. seed обновляет статистику после записи проекта

Code: `apps/api/src/seed/store.ts:520-550` · key lines: 521, 547
```ts
  })
  await analyzeWritten(serviceDb)
  return counts
}

/** Таблицы, которые writeProject заполняет пачкой (их читает и пересчёт пар дублей). */
const ANALYZED_TABLES = [
  'team',
  'project_member',
  'product',
  'organization',
  'contact',
  'contact_phone',
  'contact_email',
  'deal',
  'deal_participant',
  'deal_product',
  'external_link',
] as const

/**
 * Статистика планировщика по строкам, которые seed только что записал (тикет crm-filters/27).
 * Снятая раньше статистика может говорить «таблица пуста» (reltuples = 0 при ненулевом
 * relpages): тогда полный пересчёт пар дублей в writeIntake идёт вложенными циклами минуты
 * вместо долей секунды (в CI — таймаут 360 с). ANALYZE после массовой загрузки советует PostgreSQL.
 */
async function analyzeWritten(serviceDb: Db): Promise<void> {
  await sql`analyze ${sql.join(ANALYZED_TABLES.map((table) => sql.table(table)))}`.execute(
    serviceDb,
  )
}
```
- Что делает: после транзакции `writeProject` выполняет `ANALYZE` таблиц, которые она заполняет пачкой. Пересчёт пар дублей в `writeIntake` и поиск записей seed видят статистику по только что записанным строкам, какой бы она ни была до того.
- Почему здесь: тикет называет `store.ts`; `writeProject` — место массовой записи, сразу за ней `seed.ts` вызывает `writeIntake` с пересчётом пар. `ANALYZE` после массовой загрузки советует документация PostgreSQL («Populating a Database»). Таблицы — те, что `writeProject` вставляет, и `external_link` с пометками seed.
- Без него: в запуске, где автоочистка успела снять статистику «таблица пуста» (`reltuples = 0` при ненулевом `relpages`), пересчёт пар идёт минуты; тест seed падает по таймауту, `pnpm seed` на машине разработчика так же «висит».
- Требование: [Что сделать](../issues/27-seed-test-timeout.md#что-сделать), пункт 2; [Done when](../issues/27-seed-test-timeout.md#done-when), пункт 2
- Риски и пробелы test-ов: `ANALYZE` идёт ролью владельца таблиц (`MIGRATION_DATABASE_URL`) — на своих таблицах ей хватает прав; добавляет seed десятки миллисекунд на проект. Строки, которые `writeIntake` дописывает после `ANALYZE` (регистрации, слияния), в статистику не попадают — это доли от уже записанного, плана не меняют. Откуда «пустая» статистика бралась в конкретных запусках CI, снимком не поймано.

## 3. Тест: статистика «таблица пуста» задана прямо

Code: `apps/api/src/cli/seed.test.ts:850-892` · key lines: 872, 875, 878, 881, 882
```ts
  it(
    'статистика планировщика «таблицы пусты» у заполненных таблиц — seed её обновляет, пересчёт пар дублей не зависает',
    async () => {
      // Зависание на 360 с в CI (запуск 47107948521 и другие, тикет crm-filters/27): полный
      // пересчёт пар дублей в writeIntake соединяет contact и contact_phone четырежды. Если
      // статистика таблиц снята, когда строк seed в них ещё не было видно (reltuples = 0 при
      // ненулевом relpages), планировщик ждёт по одной строке и выбирает вложенные циклы — около
      // 400⁴ строк, минуты вместо 0,1 с. Здесь это состояние задано прямо; автоочистка таблиц на
      // время теста выключена, чтобы не поправила статистику сама, а statement_timeout роли
      // приложения превращает зависание в быстрый отказ.
      const tables = ['contact', 'contact_phone', 'contact_email', 'deal']
      const stats = async () =>
        (
          await sql<{ relname: string; reltuples: number }>`
            select relname, reltuples from pg_class
            where relnamespace = 'public'::regnamespace and relname in (${sql.join(tables)})
            order by relname
          `.execute(h.owner)
        ).rows
      const appRole = sql.id(new URL(h.appUrl).username)
      try {
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} set (autovacuum_enabled = off)`.execute(h.owner)
        }
        await sql`
          update pg_class set reltuples = 0
          where relnamespace = 'public'::regnamespace and relname in (${sql.join(tables)})
        `.execute(h.owner)
        await sql`alter role ${appRole} set statement_timeout = '20s'`.execute(h.owner)
        expect((await stats()).map((r) => r.reltuples)).toEqual([0, 0, 0, 0])

        expect(await runSeed(deps, SCALE)).toBe(0)
        for (const row of await stats()) expect(row.reltuples, row.relname).toBeGreaterThan(0)
      } finally {
        await sql`alter role ${appRole} reset statement_timeout`.execute(h.owner)
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} reset (autovacuum_enabled)`.execute(h.owner)
          await sql`analyze ${sql.table(table)}`.execute(h.owner)
        }
      }
    },
    SLOW,
  )
```
- Что делает: на данных первого seed задаёт `reltuples = 0` четырём таблицам, которые читает пересчёт пар, выключает их автоочистку, чтобы она не поправила статистику сама, и ограничивает запросы роли приложения 20 с. Повторный seed должен закончиться с кодом 0 и оставить `reltuples > 0`. В `finally` всё возвращается и таблицы анализируются.
- Почему здесь: тикет требует теста, красного на коде до исправления. Случайный момент автоочистки в тесте не повторить, поэтому состояние статистики задано прямо; `statement_timeout` превращает минуты зависания в отказ за 20 с.
- Без него: зависание ловилось только случайно в CI, раз в несколько запусков.
- Требование: [Done when](../issues/27-seed-test-timeout.md#done-when), пункт 2
- Риски и пробелы test-ов: на коде до исправления тест красный — «canceling statement due to statement timeout» в пересчёте пар. Тест меняет `pg_class` и настройки роли и таблиц на общей базе файла; если `finally` не дойдёт до конца (обрыв базы), следующие тесты файла получат выключенную автоочистку. `UPDATE pg_class` требует суперпользователя — в тестовой базе он есть.

## 4. Что сознательно не меняли

- Сам запрос пересчёта пар (`apps/api/src/duplicates/finder.ts`) не тронут: файла нет в списке тикета. При той же статистике он так же медленен в ночном проходе API — вынесено в отчёт.
- `lock_timeout` и `statement_timeout` для соединений seed не заданы: тикет просит их только если причина не найдена, а зависание — не ожидание замка.
- `drain.ts` не менялся: снимки зависания показывают пересчёт в `writeIntake`, до прохода по задачам.

## 5. Как проверено

- Локально `pnpm vitest run apps/api/src/cli/seed.test.ts` на коде до исправления: новый тест красный (statement timeout); с исправлением — 22 теста, exit 0.
- Опыт на данных seed: пересчёт пар после `ANALYZE` — 120 мс; при `reltuples = 0` — не закончился за 90 с, план — четыре вложенных цикла.
- `pnpm lint`, `pnpm typecheck` — в `gate fast`, exit 0.
- Повторы отдельными процессами в CI: до исправления временный PR #151 (11 копий, зависаний не было — оно случайное); с исправлением — временный PR #153, запуск 47204303215: задания `vitest` зелёные.

## Проверить себя

1. Почему исправление — `ANALYZE` после записи, а не `lock_timeout` для seed?
   - Ответ: зависший запрос ничего не ждал: в `pg_stat_activity` он активен без `wait_event`, блокирующих сессий нет. Он считал по плану из вложенных циклов, который планировщик выбрал по статистике «таблица пуста»; свежая статистика возвращает план на хеш-соединениях.
   - Строки: `apps/api/src/seed/store.ts:521`
2. Зачем тест выключает автоочистку четырёх таблиц?
   - Ответ: иначе автоочистка могла бы сама снять статистику между заданием `reltuples = 0` и пересчётом пар, и тест на коде без исправления случайно проходил бы.
   - Строки: `apps/api/src/cli/seed.test.ts:871-873`
