# Code story — crm-pipedrive-sync 15: Первичная загрузка: архив, запись по порядку зависимостей, продолжение после обрыва

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Модули сущностей (пользователи, справочники, поля, организации, контакты, сделки, товары сделок, задачи, заметки — тикеты 06–14) умели писать одну запись Pipedrive, но не было команды, которая переносит весь Pipedrive в пустые проекты CRM: выгрузить списки, записать их в порядке зависимостей, досвязать ссылки на записи, пришедшие позже, и продолжить после обрыва. Срок владельца — к 18 декабря 2026 первичная загрузка на настоящих данных показывает почти копию Pipedrive. Прошлые тикеты оставили этому шесть долгов (товары сделок, типы задач, копии вне проектов загрузки, круг по курсору, задачи очереди до зеркала, объединения).
- Требование: [Что сделать](../issues/15-initial-load.md#что-сделать), [Результат](../issues/15-initial-load.md#результат)

## 2. Ссылка Pipedrive в проекте вне загрузки — отказ до первого запроса

Code: `apps/api/src/pipedrive-sync/load.ts:326-342` · key lines: 328, 333, 334, 337, 338
```ts
  // Задачи и заметки идут в проект живой копии своей сделки, контакта или организации, где бы
  // она ни была (tasks.ts, notes.ts): копия вне загрузки увела бы их мимо зеркала.
  const linked = await serviceDb
    .selectFrom('external_link')
    .innerJoin('project', 'project.id', 'external_link.project_id')
    .select('project.code')
    .distinct()
    .where('external_link.source', '=', 'pipedrive')
    .where('external_link.project_id', 'not in', [...ids])
    .orderBy('project.code')
    .execute()
  if (linked.length > 0) {
    throw new LoadError(
      `В проектах не из --project есть записи из Pipedrive (${linked.map((r) => `«${r.code}»`).join(', ')}): загрузка писала бы туда задачи и заметки мимо зеркала — добавьте эти проекты в --project`,
    )
  }
}
```

- Что делает: последняя проверка `checkProjects` служебной ролью (она видит все проекты) ищет ссылки Pipedrive (`external_link`) в проектах не из `--project`. Есть — загрузка не начинается, ни одного запроса к Pipedrive. До неё `checkProjects` уже отказал, если маршрут воронки или проект по умолчанию `alpi` не среди `--project`.
- Почему здесь: находка ревью круга 1 — задачи и заметки выбирают проект по живой копии своей сделки, контакта или организации среди всех проектов базы (`tasks.ts`, `notes.ts`): проба записала заметку персоны без сделки в третий проект, где зеркало выключено. Ревью предложило отказ здесь или правку выбора проекта в модулях; выбран отказ — модули тикетов 13–14 не правятся. Копии организаций и контактов вдобавок фильтрует `partyTargets` (`entities.ts:371-374`), сделку с маршрутом вне загрузки — `outside` у сделки.
- Без него: загрузка писала бы задачи и заметки в проект, где пользователи меняют данные.
- Требование: [Результат, долги прошлых тикетов, п. 3](../issues/15-initial-load.md#результат)
- Риски и пробелы test-ов: проверяется только `external_link`; другая привязка к Pipedrive в проекте вне загрузки (например, открытые проблемы `pipedrive_issue`) записи туда не уводит и не проверяется.

## 3. Зеркало — после выгрузки архива, перед первой записью

Code: `apps/api/src/pipedrive-sync/load.ts:730-739` · key lines: 731, 732, 734, 735
```ts
  // Зеркало — после выгрузки и до первой записи: ошибка выгрузки проекты не закрывает.
  if (!options.dryRun) {
    for (const id of ids) await setPipedriveMirror(options.serviceDb, id, true)
  }
  const pendingJobs = await countPendingJobs(options.serviceDb, ids)
  if (pendingJobs > 0 && !options.dryRun) {
    throw new LoadError(
      `В очереди ${pendingJobs} фоновых задач проектов, которые меняют данные (массовые операции, удаление или смена типа поля, повтор входящих). Зеркало уже включено, новых таких задач не будет: дождитесь их конца и запустите load снова — архив выгружен, повтор продолжит с записи`,
    )
  }
```

- Что делает: когда архив выгружен, служебной ролью (`MIGRATION_DATABASE_URL`) ставит `pipedrive_mirror = true` проектам загрузки, затем считает в `pgboss.job` незаконченные задачи очередей `bulk-job`, `field-purge`, `field-retype`, `inbound-replay` этих проектов. Есть — запись не начинается; зеркало остаётся включённым, новых задач не будет, а повтор продолжит ту же папку архива с записи.
- Почему здесь: тикет, п. 4 — зеркало до первой записи функцией `setPipedriveMirror`. Ревью круга 1: раньше зеркало включалось до проверки `--from-archive` и до первого запроса — опечатка, неверный токен или исчерпанный лимит оставляли проекты «только для чтения». Проверка очереди — долг тикета 04: задача, поставленная до зеркала, писала бы параллельно загрузке.
- Без него: пользователи меняли бы данные во время записи, а массовая операция из очереди перезаписала бы перенесённое.
- Требование: [Что сделать, п. 4](../issues/15-initial-load.md#что-сделать), [Done when, п. 1](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: гонка «запрос прошёл проверку зеркала до его включения, а задачу поставил после подсчёта» не закрыта — оставлена тикету 16. `--dry-run` зеркало не включает и очередь только считает.

## 4. Архив — файл 0600 появляется только целым, токена в нём нет

Code: `apps/api/src/pipedrive-sync/archive.ts:174-197` · key lines: 185, 189, 192, 195, 196
```ts
export async function writeList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown>,
  secret: string,
): Promise<void> {
  const file = listFile(root, run, list)
  const tmp = join(runDir(root, run), `.${list}.jsonl.tmp`)
  function* lines() {
    for (const item of items) {
      const line = JSON.stringify(item ?? null)
      yield `${secret && line.includes(secret) ? line.replaceAll(secret, '***') : line}\n`
    }
  }
  await rm(tmp, { force: true })
  await pipeline(
    Readable.from(lines()),
    createWriteStream(tmp, { flags: 'wx', mode: ARCHIVE_FILE_MODE }),
  )
  // mode у createWriteStream урезается umask.
  await chmod(tmp, ARCHIVE_FILE_MODE)
  await rename(tmp, file)
}
```

- Что делает: пишет список Pipedrive строками JSON во временный `.<список>.jsonl.tmp` с правами 0600, заменяет токен API на `***`, затем переименовывает в `<список>.jsonl`. Прежний временный файл удаляется, новый создаётся только новым (`wx`) — по символической ссылке запись не идёт; `pipeline` отдаёт ошибку диска как отказ промиса. Папка архива и папка запуска проверяются через `lstat`: каталог, владелец — текущий пользователь, без прав группы и остальных; имя папки — только вида даты (`runDir`).
- Почему здесь: тикет, п. 2 — выгрузка в `PIPEDRIVE_SYNC_ARCHIVE_DIR/<дата>/<сущность>.jsonl`, права 0600, токена нет. Временный файл и переименование — чтобы оборванная выгрузка не считалась готовым списком. Проверки папок и `wx` — находки безопасности ревью круга 1.
- Без него: архив с личными данными клиентов был бы читаем другим пользователям машины, а заметка с токеном внутри унесла бы токен в файл.
- Требование: [Что сделать, п. 2](../issues/15-initial-load.md#что-сделать), [Done when, п. 6](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: токен ищется как точная строка; закодированный иначе (URL-кодирование, base64) не заменится. Без `process.getuid` (Windows) владелец и права папок не проверяются.

## 5. Запись по реестру; записанное в прошлом запуске не читается и не пишется

Code: `apps/api/src/pipedrive-sync/load.ts:741-759` · key lines: 744, 746, 747, 752, 753, 754, 755, 756, 758
```ts
  // Шаг 2 — запись по порядку зависимостей; записанное в прошлом запуске не повторяется, его
  // списки не читаются.
  const entities: LoadResult['entities'] = []
  const order = ENTITIES.filter((def) => requested.has(def.name))
  for (const [i, def] of order.entries()) {
    const records = def.lists.reduce((sum, l) => sum + (counts.get(l) ?? 0), 0)
    if (written.has(def.name)) {
      entities.push({ name: def.name, records, skipped: true, result: emptyResult() })
      continue
    }
    options.log(`Запись: ${def.name}`)
    const result = await def.write(ctx)
    const last = def.cursorList ? maxUpdateTime(await ctx.list(def.cursorList)) : null
    await saveCursor(db, def.name, last, startedAt)
    written.add(def.name)
    await save()
    entities.push({ name: def.name, records, skipped: false, result })
    ctx.releaseExcept(new Set(order.slice(i + 1).flatMap((later) => later.needs)))
  }
```

- Что делает: идёт по реестру `ENTITIES` в порядке user → dictionary → field → organization → contact → deal → deal_product → task → note. После записи сущности сохраняет курсор `pipedrive_cursor` сущности (`last_update_time` — наибольший `update_time` архива, `last_full_at` — начало запуска) и состояние загрузки (строка `entity='load'`: папка архива и записанные сущности), затем отпускает списки, не нужные сущностям впереди. Числа «в архиве» берутся из шага выгрузки (`counts`: при выгрузке — длина ответа, иначе — подсчёт строк файла), поэтому записанные в прошлом запуске сущности не читаются вовсе.
- Почему здесь: тикет, п. 3 — курсор по сущности, оборванная загрузка продолжается с места, в конце `last_update_time` для опроса (тикет 16). Отпускание списков и подсчёт без чтения — находка ревью круга 1 о памяти: раньше все списки держались до конца запуска.
- Без него: обрыв на задачах заставил бы перечитать из Pipedrive все сделки, а на верхних объёмах исследования куча Node подходила к пределу.
- Требование: [Что сделать, п. 3](../issues/15-initial-load.md#что-сделать), [Done when, пп. 2, 4](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: списки, нужные текущей сущности, всё равно держатся целиком (`shortcut:` в `createLoadContext`); скрипт CLI поднимает кучу до 4 ГБ, на настоящих объёмах память не проверена. Отпускание списков видно только по числу чтений архива (тест `entities.test.ts`), не по памяти.

## 6. --dry-run — одна транзакция с откатом всегда

Code: `apps/api/src/pipedrive-sync/load.ts:224-243` · key lines: 228, 229, 231, 236, 238, 240
```ts
export async function withDryRun<T>(
  db: Kysely<Database>,
  fn: (dry: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return db.connection().execute(async (conn) => {
    await sql`begin`.execute(conn)
    try {
      const driver = new DryRunDriver(conn)
      const dialect: Dialect = {
        createAdapter: () => new PostgresAdapter(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (introspected) => new PostgresIntrospector(introspected),
        createDriver: () => driver,
      }
      return await fn(new Kysely<Database>({ dialect }))
    } finally {
      await sql`rollback`.execute(conn)
    }
  })
}
```

- Что делает: берёт одно соединение роли приложения, открывает транзакцию и даёт загрузке свой `Kysely`, чей драйвер всегда возвращает это соединение. Транзакции модулей сущностей (`db.transaction()`) становятся точками сохранения внутри внешней. В конце — `rollback` и после успеха, и после ошибки.
- Почему здесь: тикет, п. 4 — `--dry-run` пишет в транзакции с откатом. Модули сущностей сами открывают транзакции на каждую запись, поэтому одной внешней транзакции снаружи мало: нужен драйвер, который превращает их во вложенные. Свой драйвер, а не `pg.Pool`, — потому что в `apps/api` нет типов `pg` (диф: импорт `pg` давал TS7016).
- Без него: пробный прогон оставил бы в базе всё, что записал.
- Требование: [Что сделать, п. 4](../issues/15-initial-load.md#что-сделать), [Done when, п. 5](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: потоковые запросы (`stream()`) в этом режиме отказывают; модули сущностей их не используют, тест это проверяет прогоном всех сущностей.

## 7. --dry-run — настройки сессии сбрасываются после каждой записи

Code: `apps/api/src/pipedrive-sync/load.ts:202-211` · key lines: 203, 204, 207
```ts
  async #end(connection: DatabaseConnection): Promise<void> {
    this.#depth -= 1
    if (this.#depth === 0) {
      await connection.executeQuery(
        CompiledQuery.raw(
          "select set_config('app.project_id', '', true), set_config('app.sync_source', '', true)",
        ),
      )
    }
  }
```

- Что делает: когда закрывается точка сохранения верхнего уровня (бывшая транзакция модуля), сбрасывает `app.project_id` и `app.sync_source`.
- Почему здесь: модули ставят эти настройки через `set_config(..., true)` — до конца транзакции. В обычной загрузке транзакция модуля кончается, и настройки уходят с ней; в `--dry-run` внешняя транзакция одна на весь прогон, и без сброса настройки прошлой записи жили бы при следующей.
- Без него: запись следующего проекта шла бы с `app.project_id` предыдущего, и пробный прогон расходился бы с настоящей загрузкой.
- Требование: [Done when, п. 5](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: тест проверяет сброс прямым вызовом; расхождение с настоящей загрузкой на настоящих данных не сверялось.

## 8. Досвязывание — 404 запоминается на запуск, переписанное без новых дочитываний не пишется снова

Code: `apps/api/src/pipedrive-sync/load.ts:510-540` · key lines: 510, 511, 516, 533, 534, 537, 538
```ts
        const fetchable = needs.filter(([name, refId]) => !hasId(notFound, name, refId))
        if (hasId(tried, def.name, id) && fetchable.length === 0) continue
        for (const [name, refId] of fetchable) putId(missing, name, refId)
        putId(work, def.name, id)
      }
    }
    if (work.size === 0) break
    out.passes = pass
    options.log(`Досвязывание, проход ${pass}`)

    const fetchedIds: IdSets = new Map()
    for (const def of ENTITIES) {
      const ids = missing.get(def.name)
      const list = idList(def)
      if (!ids || !def.fetchOne || list === null) continue
      const added: unknown[] = []
      for (const id of ids) {
        let raw: unknown
        try {
          raw = await def.fetchOne(options.client, id)
        } catch (error) {
          // Нет в Pipedrive (404, 410 — удалена): проблема останется в итоге. Остальное (сбой,
          // лимит, блокировка) — остановка: следующий запуск повторит досвязывание.
          if (!(error instanceof PipedriveError) || !NOT_FOUND.test(error.message)) throw error
          putId(notFound, def.name, id)
          continue
        }
        if (recordId(raw) !== id) {
          putId(notFound, def.name, id)
          continue
        }
```

- Что делает: в каждом из трёх проходов для записей с открытой `PENDING_LINK` находит ссылки на организации, персоны и сделки, которых нет в архиве (карта id → запись строится раз на список за проход), и дочитывает их по одному через `/api/v2/...`. Ответ 404 или 410, либо ответ с чужим id, кладёт id в `notFound` на весь запуск: его больше не запрашивают, в итоге он считается один раз. Запись, уже переписанная в прошлом проходе, пишется снова, только если ей есть что дочитать; некого писать — проходы кончаются. Любая другая ошибка Pipedrive останавливает загрузку.
- Почему здесь: тикет, п. 3 — проход досвязывания до трёх раз. Ревью круга 1: раньше id с ответом 404 запрашивался на каждом проходе, запись переписывалась трижды, итог показывал «не найдено 3»; карта всего списка строилась на каждую ссылку.
- Без него: сделка, чей контакт появился в Pipedrive во время выгрузки, осталась бы без контакта с `PENDING_LINK`; удалённая в Pipedrive запись стоила бы трёх запросов и трёх перезаписей.
- Требование: [Что сделать, п. 3](../issues/15-initial-load.md#что-сделать), [Done when, п. 3](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: что настоящий Pipedrive отвечает на удалённую запись по id (404 или запись с `is_deleted`), без токена не проверено. Дочитывание — по одному запросу на запись.

## 9. Список по курсору не идёт по кругу

Code: `apps/api/src/pipedrive-sync/entities.ts:311-334` · key lines: 317, 324, 325, 329
```ts
export function guardRepeatedPages<C extends Pick<PipedriveSyncClient, 'getAllCursor'>>(
  client: C,
): C {
  return {
    ...client,
    async *getAllCursor(path: string, query?: Query) {
      const seen = new Set<string>()
      for await (const page of client.getAllCursor(path, query)) {
        const keys = page.map((raw) => {
          const item = raw as { id?: unknown; field_code?: unknown } | null
          const key = item?.id ?? item?.field_code
          return typeof key === 'number' || typeof key === 'string' ? String(key) : null
        })
        if (page.length > 0 && keys.every((key) => key !== null && seen.has(key))) {
          throw new PipedriveError(
            `Pipedrive вернул ту же страницу ещё раз: GET ${path} — обход остановлен, чтобы не идти по кругу`,
          )
        }
        for (const key of keys) if (key !== null) seen.add(key)
        yield page
      }
    },
  }
}
```

- Что делает: оборачивает обход списка по курсору (`/api/v2/...`) и останавливает его ошибкой, если страница целиком состоит из записей, уже пришедших в этом же списке. Списки v1 (`start`/`limit`) по кругу не идут — `start` растёт с каждой страницей, поэтому CLI снимает для загрузки предел клиента в 1000 страниц (`maxPages: Infinity`, новый параметр `pipedrive-filters/client.ts`): заметок до 0,5 млн.
- Почему здесь: долг прошлых тикетов, п. 4 «Результата»: клиент ловил только тот же курсор подряд. Предел v1 — находка ревью круга 1: на 500 тыс. заметок загрузка вставала бы, и каждое продолжение — там же.
- Без него: ошибка курсора в Pipedrive вела бы бесконечную выгрузку, а большой список заметок не выгружался бы никогда.
- Требование: [Результат, долги прошлых тикетов, п. 4](../issues/15-initial-load.md#результат)
- Риски и пробелы test-ов: множество `seen` держит все id списка в памяти — столько же, сколько сам список.

## 10. Товары сделок и типы задач — из того же архива

Code: `apps/api/src/pipedrive-sync/entities.ts:551-562` · key lines: 551, 553, 557, 562
```ts
    // include_fields=products_count: без него за товарами спрашиваются все сделки (тикет 12).
    fetchAll: async (client) => ({
      deals: await fetchDeals(client, { include_fields: DEAL_PRODUCTS_INCLUDE_FIELDS }),
    }),
    fetchChanged: async (client, since) => ({
      deals: await fetchDeals(client, {
        include_fields: DEAL_PRODUCTS_INCLUDE_FIELDS,
        ...v2Since(since),
      }),
    }),
    fetchOne: (client, id) =>
      client.get(`/api/v2/deals/${id}`, { include_fields: DEAL_PRODUCTS_INCLUDE_FIELDS }),
```

- Что делает: все три способа прочитать сделку (полный список, изменённые для опроса тикета 16, одна по id для досвязывания) просят `products_count`; товары сделок затем спрашиваются только у сделок с товарами. Задачи получают типы через `taskTypeIds` из того же списка `/v1/activityTypes` архива, что записал справочник.
- Почему здесь: долги прошлых тикетов, пп. 1–2 «Результата»: тикет 12 оставил `include_fields` загрузке, тикет 13 — сопоставление ключа типа задачи с id справочника.
- Без него: за товарами спрашивались бы все сделки, а задачи остались бы без типа.
- Требование: [Результат, долги прошлых тикетов](../issues/15-initial-load.md#результат), [Done when, п. 1](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: что настоящий Pipedrive отдаёт `products_count` с этим параметром, проверено только поддельным; без поля товары спрашиваются у сделки на всякий случай.

## 11. Блокировка загрузки — сбой её снятия не подменяет итог

Code: `apps/api/src/pipedrive-sync/load.ts:253-272` · key lines: 259, 263, 265, 267, 269
```ts
export async function withLoadLock<T>(
  serviceDb: Kysely<Database>,
  fn: () => Promise<T>,
): Promise<T> {
  return serviceDb.connection().execute(async (conn) => {
    const { rows } = await sql<{ locked: boolean }>`
      select pg_try_advisory_lock(hashtext('alpi.pipedrive-sync.load')) as locked
    `.execute(conn)
    if (rows[0]?.locked !== true) {
      throw new LoadError('Загрузка уже идёт в другом процессе: дождитесь её конца')
    }
    try {
      return await fn()
    } finally {
      await sql`select pg_advisory_unlock(hashtext('alpi.pipedrive-sync.load'))`
        .execute(conn)
        .catch(() => undefined)
    }
  })
}
```

- Что делает: держит advisory lock служебной роли на отдельном соединении всю загрузку; вторая загрузка сразу кончается с сообщением. Если снять блокировку не удалось, ошибка снятия проглатывается: результат загрузки или её исходная ошибка остаются как есть.
- Почему здесь: две загрузки сразу писали бы одно и то же (решение без владельца в «Результате»). Ревью круга 1: соединение, оборвавшееся за часы загрузки, роняло `pg_advisory_unlock` в `finally` — итог терялся, код выхода 1, а состояние уже было сброшено, и следующий запуск выгружал всё заново. Блокировка сессии снимается вместе с оборванной сессией, поэтому проглатывать ошибку безопасно.
- Без него: законченная загрузка выглядела бы оборванной и повторялась целиком.
- Требование: [Результат](../issues/15-initial-load.md#результат)
- Риски и пробелы test-ов: если соединение живо, а снятие не удалось по другой причине, блокировка держится до конца процесса CLI — он тут же и кончается.

## 12. Что сознательно не меняли

- Модули сущностей тикетов 06–14 не правились: загрузка зовёт их функции записи как есть; выбор проекта задач и заметок защищён отказом `checkProjects`, а не правкой `tasks.ts` и `notes.ts`.
- В общем клиенте `pipedrive-filters/client.ts` — только параметр `maxPages` (по умолчанию прежние 1000 страниц).
- Кэш `projectTargets` на загрузку не сделан: это правка `contacts.ts` вне тикета; цена — около пяти запросов к базе на организацию или контакт.
- `mergeLinkedCopies` (объединения) первичная загрузка не вызывает: объединения приходят событиями опроса (тикет 16).
- Лиды (тикет 17), файлы (20), история сделок (19) — вне тикета.

## 13. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/load.test.ts apps/api/src/pipedrive-sync/archive.test.ts apps/api/src/pipedrive-sync/entities.test.ts apps/api/src/cli/pipedrive-sync.test.ts apps/api/src/pipedrive-filters/client.test.ts` — exit 0 (настоящий PostgreSQL, запись ролью приложения, поддельный Pipedrive: 2 воронки, 50 сделок, 30 контактов, 20 задач, 15 заметок, товары; отдельно — 1001 страница заметок v1).
- Мутанты первого круга (20) и круга доработки 1 (15: отказ по ссылке вне загрузки, сбой снятия блокировки, память о 404, повтор переписанного, зеркало до выгрузки, числа при продолжении, предел страниц в CLI и в клиенте, повтор `--project`, ссылка и права папки архива, временный файл, коды триггеров, отпускание списков) — каждый роняет тесты.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Загрузка оборвалась на выгрузке задач, а в другой раз — на записи задач. Что сделает следующий запуск без аргументов в каждом случае?
   - Ответ: возьмёт папку архива из состояния `entity='load'`. Обрыв выгрузки: целые списки (сделки и прежние) лежат в архиве, `hasList` их не перевыгружает — выгрузка начнётся со списка задач, а запись — с первой сущности: до конца выгрузки ничего не записывается. Обрыв записи: архив полон, запросов к спискам нет, сущности из `written` пропускаются без чтения их списков — запись начнётся с задач.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:741-759`
2. Почему загрузка отказывает, если в проекте вне `--project` есть ссылка Pipedrive, хотя копии контактов и так фильтруются проектами загрузки?
   - Ответ: задачи и заметки выбирают проект по живой копии своей записи среди всех проектов, без фильтра; копия в проекте вне загрузки увела бы их туда мимо зеркала.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:326-342`
3. При досвязывании Pipedrive ответил 404 на персону, а в другой раз — 500. Что будет с загрузкой?
   - Ответ: 404 — персона запоминается как ненайденная, больше не запрашивается, проблема `PENDING_LINK` остаётся, загрузка идёт дальше. 500 — загрузка останавливается, следующий запуск повторит досвязывание.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:510-540`
