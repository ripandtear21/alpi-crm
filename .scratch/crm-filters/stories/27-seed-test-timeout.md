# Code story — crm-filters 27: Причина зависания `seed.test.ts` на 360 с

Kind: pr · Epic: crm-filters · Ticket: 27 · PR: - · Language: ru

## 1. Что было не так

`seed.test.ts` в CI время от времени шёл 360 с вместо 6–10 и падал по таймауту — с 2026-12-03 в первой попытке девяти запусков. Тикет crm-filters/26 причину не нашёл. Висел не замок и не цикл `drain.ts`, а один запрос: полный пересчёт пар дублей проекта в `writeIntake` сразу после записи проекта. Снимок `pg_stat_activity` во время зависания: этот запрос активен минуты, ничего не ждёт. Вероятная причина — статистика планировщика «таблица пуста» у уже заполненных `contact` и `contact_phone`: план на вложенных циклах вместо хеш-соединений. Какая именно статистика даёт минуты, точно не установлено (тикет, «Результат», п. 1).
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
- Без него: в запуске, где автоочистка успела снять статистику «таблица пуста» (`reltuples = 0` при ненулевом `relpages`), пересчёт пар идёт по плану из вложенных циклов. Минуты — в CI и в проверке верификатора первого раунда (тест «--reset … seed создаёт всё заново» на коде без `ANALYZE` упал по таймауту 180 с); в опытах второго раунда — 0,7–0,8 с.
- Требование: [Что сделать](../issues/27-seed-test-timeout.md#что-сделать), пункт 2; [Done when](../issues/27-seed-test-timeout.md#done-when), пункт 2
- Риски и пробелы test-ов: `ANALYZE` идёт ролью владельца таблиц (`MIGRATION_DATABASE_URL`) — на своих таблицах ей хватает прав; добавляет seed десятки миллисекунд на проект. Строки, которые `writeIntake` дописывает после `ANALYZE` (регистрации, слияния), в статистику не попадают — это доли от уже записанного, плана не меняют. Откуда «пустая» статистика бралась в конкретных запусках CI, снимком не поймано.

## 3. Тест: статистика свежая после записи проекта

Code: `apps/api/src/cli/seed.test.ts:850-895` · key lines: 875, 877, 878, 880, 881, 884, 886
```ts
  it(
    'после удаления проектов статистика «таблицы пусты» — seed обновляет её после записи проекта',
    async () => {
      // Зависание на 360 с в CI (запуск 47107948521 и другие, тикет crm-filters/27): полный
      // пересчёт пар дублей в writeIntake при статистике планировщика «таблица пуста»
      // (reltuples = 0 при ненулевом relpages) у заполненных contact и contact_phone может идти
      // вложенными циклами минуты. Такую статистику снимает автоочистка после удаления проектов
      // или во время незафиксированной вставки seed — когда придётся. Поэтому seed после записи
      // проекта сам делает ANALYZE, и тест проверяет именно это: из статистики «пусто» (проекты
      // удалены, ANALYZE пустых таблиц, автоочистка выключена, чтобы не поправила её сама) seed
      // выходит со статистикой по записанным строкам. Само зависание тест не воспроизводит: в
      // этом состоянии пересчёт на коде без ANALYZE идёт около 0,8 с (тикет, «Результат»).
      const tables = ['contact', 'contact_phone', 'contact_email', 'deal']
      const stats = async () =>
        (
          await sql<{ relname: string; reltuples: number; relpages: number }>`
            select relname, reltuples, relpages from pg_class
            where relnamespace = 'public'::regnamespace and relname in (${sql.join(tables)})
            order by relname
          `.execute(h.owner)
        ).rows
      // Данные seed есть (и при запуске одного этого теста): после их удаления у таблиц страницы.
      expect(await runSeed(deps, SCALE)).toBe(0)
      try {
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} set (autovacuum_enabled = off)`.execute(h.owner)
        }
        await h.owner.deleteFrom('project').execute()
        for (const table of tables) await sql`analyze ${sql.table(table)}`.execute(h.owner)
        for (const row of await stats()) {
          expect(row.reltuples, row.relname).toBe(0)
          expect(row.relpages, row.relname).toBeGreaterThan(0)
        }

        expect(await runSeed(deps, SCALE)).toBe(0)
        // Без ANALYZE в writeProject здесь у каждой таблицы осталось бы 0.
        for (const row of await stats()) expect(row.reltuples, row.relname).toBeGreaterThan(0)
      } finally {
        for (const table of tables) {
          await sql`alter table ${sql.table(table)} reset (autovacuum_enabled)`.execute(h.owner)
          await sql`analyze ${sql.table(table)}`.execute(h.owner)
        }
      }
    },
    SLOW,
  )
```
- Что делает: из состояния, какое оставляет автоочистка после удаления проектов (`reltuples = 0` при `relpages > 0`; автоочистка четырёх таблиц выключена, чтобы не поправила статистику сама), запускает seed с нуля и проверяет, что у `contact`, `contact_phone`, `contact_email`, `deal` статистика по записанным строкам (`reltuples > 0`). В `finally` автоочистка возвращается и таблицы анализируются.
- Почему здесь: тикет требует теста, красного на коде до исправления. Случайный момент автоочистки в тесте не повторить, поэтому статистика «пусто» снята руками (`ANALYZE` после удаления проектов).
- Без него: ничто не проверяло бы, что seed обновляет статистику; удаление `analyzeWritten` прошло бы незамеченным, пока зависание снова не поймается в CI.
- Требование: [Done when](../issues/27-seed-test-timeout.md#done-when), пункт 2
- Риски и пробелы test-ов: тест проверяет свежесть статистики, а не отсутствие зависания. На коде без `analyzeWritten` он красный на своей проверке — «contact: expected 0 to be greater than 0»; seed при этом проходит, пересчёт пар — 0,7–0,8 с. Сделать тест красным на таймауте пересчёта не удалось (ни `ANALYZE` после удаления, ни `VACUUM` с `relpages = 1`), см. тикет, «Результат», п. 1 и 3. Тест меняет настройки таблиц на общей базе файла; если `finally` не дойдёт до конца (обрыв базы), следующие тесты файла получат выключенную автоочистку.

## 4. Что сознательно не меняли

- Сам запрос пересчёта пар (`apps/api/src/duplicates/finder.ts`) не тронут: файла нет в списке тикета. При той же статистике он может быть так же медленен в ночном проходе API — вынесено в отчёт.
- `lock_timeout` и `statement_timeout` для соединений seed не заданы: тикет просит их только если причина не найдена, а зависание — не ожидание замка.
- `drain.ts` не менялся: снимки зависания показывают пересчёт в `writeIntake`, до прохода по задачам.

## 5. Как проверено

- Локально `pnpm vitest run apps/api/src/cli/seed.test.ts -t 'после удаления проектов статистика'` на коде без вызова `analyzeWritten`: новый тест красный — «contact: expected 0 to be greater than 0», не таймаут. С исправлением `pnpm vitest run apps/api/src/cli/seed.test.ts apps/api/src/seed/drain.test.ts` — 24 теста, exit 0.
- Опыты на данных seed: пересчёт пар после `ANALYZE` — 120 мс. При `reltuples = 0` в первом раунде запрос не закончился за 90 с; во втором раунде (`ANALYZE` после удаления проектов, или `VACUUM` и `relpages = 1`) — 0,7–0,8 с, никогда не анализированные таблицы — 3,3 с. Полный прогон `seed.test.ts` на коде без `ANALYZE` во втором раунде — 22 теста зелёные, зависания не было.
- `pnpm lint`, `pnpm typecheck` — в `gate fast`, exit 0.
- Повторы отдельными процессами в CI: до исправления временный PR #151 (11 копий, зависаний не было — оно случайное); с исправлением — временный PR #153, запуск 47204303215: задания `vitest` зелёные.

## Проверить себя

1. Почему исправление — `ANALYZE` после записи, а не `lock_timeout` для seed?
   - Ответ: зависший запрос ничего не ждал: в `pg_stat_activity` он активен без `wait_event`, блокирующих сессий нет. Он считал по плану из вложенных циклов, который планировщик выбрал по статистике «таблица пуста»; свежая статистика возвращает план на хеш-соединениях.
   - Строки: `apps/api/src/seed/store.ts:521`
2. Зачем тест выключает автоочистку четырёх таблиц?
   - Ответ: иначе автоочистка могла бы сама обновить статистику после записи seed, и тест на коде без `ANALYZE` случайно проходил бы.
   - Строки: `apps/api/src/cli/seed.test.ts:874-876`, `:886`

## 6. Что нашёл review и что осталось

> VERIFIED
> Consider: [med→Consider, agreed by the verifier] .scratch/crm-filters/issues/27-seed-test-timeout.md:35, :51 — после rebase доказательство пункта 1 ссылалось на 807eeec, которого нет в ветке; исправлено оркестратором документной правкой на 4f710be (→ ec460b5 и ea78040), код не менялся.
> Noted: [low] debt: :39 — ci-check пункта 3 ссылается на 62dcc1c временного PR #153 (запуск 47204303215 шёл на нём, в ветку коммит не входит); оставлено как есть — это и есть проверенный коммит запуска.
> Находка первого раунда исправлена: тест seed.test.ts:850-894 честно проверяет свежую статистику после записи проекта, statement_timeout и UPDATE pg_class убраны; тикет и история кода больше не утверждают красный на таймауте; на мутанте без analyzeWritten тест красный («contact: expected 0 to be greater than 0»).
> Не проверено: что зависание в CI вызывает именно план из вложенных циклов — тест этого не воспроизводит, тикет пишет «подтверждено не полностью».
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 45385 + 46033 = 91418
