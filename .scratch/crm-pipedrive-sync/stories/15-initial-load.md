# Code story — crm-pipedrive-sync 15: Первичная загрузка: архив, запись по порядку зависимостей, продолжение после обрыва

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Модули сущностей (пользователи, справочники, поля, организации, контакты, сделки, товары сделок, задачи, заметки — тикеты 06–14) умели писать одну запись Pipedrive, но не было команды, которая переносит весь Pipedrive в пустые проекты CRM: выгрузить списки, записать их в порядке зависимостей, досвязать ссылки на записи, пришедшие позже, и продолжить после обрыва. Срок владельца — к 18 декабря 2026 первичная загрузка на настоящих данных показывает почти копию Pipedrive. Прошлые тикеты оставили этому шесть долгов (товары сделок, типы задач, копии вне проектов загрузки, круг по курсору, задачи очереди до зеркала, объединения).
- Требование: [Что сделать](../issues/15-initial-load.md#что-сделать), [Результат](../issues/15-initial-load.md#результат)

## 2. Зеркало включается до первой записи, задачи очереди проектов — отказ

Code: `apps/api/src/pipedrive-sync/load.ts:650-658` · key lines: 651, 653, 654, 655
```ts
  if (!options.dryRun) {
    for (const id of ids) await setPipedriveMirror(options.serviceDb, id, true)
  }
  const pendingJobs = await countPendingJobs(options.serviceDb, ids)
  if (pendingJobs > 0 && !options.dryRun) {
    throw new LoadError(
      `В очереди ${pendingJobs} фоновых задач проектов, которые меняют данные (массовые операции, удаление или смена типа поля, повтор входящих). Зеркало уже включено, новых таких задач не будет: дождитесь их конца и запустите load снова`,
    )
  }
```

- Что делает: служебной ролью (`MIGRATION_DATABASE_URL`) ставит `pipedrive_mirror = true` каждому проекту `--project`, затем считает в `pgboss.job` незаконченные задачи очередей `bulk-job`, `field-purge`, `field-retype`, `inbound-replay` с `projectId` этих проектов. Есть такие — загрузка отказывается; зеркало остаётся включённым, поэтому новых задач не будет, и повторный запуск пройдёт.
- Почему здесь: тикет, п. 4 — зеркало до первой записи функцией `setPipedriveMirror` служебной ролью. Проверка очереди — долг тикета 04 («задачи очереди после включения зеркала — долг тикета 15»): задача, поставленная до зеркала, писала бы в проект параллельно загрузке. До этого `checkProjects` уже отказал, если маршрут воронки или проект по умолчанию `alpi` не среди `--project`.
- Без него: пользователи меняли бы данные проекта во время загрузки, а массовая операция из очереди перезаписала бы перенесённое.
- Требование: [Что сделать, п. 4](../issues/15-initial-load.md#что-сделать), [Done when, п. 1](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: гонка «запрос прошёл проверку зеркала до его включения, а задачу поставил после подсчёта» не закрыта — оставлена тикету 16. `--dry-run` зеркало не включает и очередь только считает.

## 3. Архив — файл 0600 появляется только целым, токена в нём нет

Code: `apps/api/src/pipedrive-sync/archive.ts:118-147` · key lines: 128, 135, 136, 145, 146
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
  const out = createWriteStream(tmp, { flags: 'w', mode: ARCHIVE_FILE_MODE })
  const finished = new Promise<void>((resolve, reject) => {
    out.on('finish', resolve)
    out.on('error', reject)
  })
  for (const item of items) {
    let line = JSON.stringify(item ?? null)
    if (secret && line.includes(secret)) line = line.replaceAll(secret, '***')
    if (!out.write(`${line}\n`)) {
      await new Promise<void>((resolve, reject) => {
        out.once('drain', resolve)
        out.once('error', reject)
      })
    }
  }
  out.end()
  await finished
  // mode у createWriteStream действует только при создании и урезается umask.
  await chmod(tmp, ARCHIVE_FILE_MODE)
  await rename(tmp, file)
}
```

- Что делает: пишет список Pipedrive строками JSON во временный `.<список>.jsonl.tmp` с правами 0600, заменяет токен API на `***`, затем переименовывает в `<список>.jsonl`. Папка запуска — `<PIPEDRIVE_SYNC_ARCHIVE_DIR>/<дата>[-N]` с правами 0700; имя папки проверяет `runDir` по виду даты, так что `--from-archive ../x` из каталога архива не выходит.
- Почему здесь: тикет, п. 2 — выгрузка в `PIPEDRIVE_SYNC_ARCHIVE_DIR/<дата>/<сущность>.jsonl`, права 0600, токена нет. Временный файл и переименование — чтобы оборванная выгрузка не считалась готовым списком: `hasList` видит только `<список>.jsonl`, и следующий запуск выгружает список заново.
- Без него: архив с личными данными клиентов был бы читаем другим пользователям машины, а заметка с токеном внутри унесла бы токен в файл.
- Требование: [Что сделать, п. 2](../issues/15-initial-load.md#что-сделать), [Done when, п. 6](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: токен ищется как точная строка; закодированный иначе (URL-кодирование, base64) не заменится. Итог `load-<папка>.md` пишется с флагом `wx` и тоже 0600 — повтор не перезаписывает прежний.

## 4. Запись по реестру; записанное в прошлом запуске не повторяется

Code: `apps/api/src/pipedrive-sync/load.ts:705-722` · key lines: 707, 711, 716, 717, 718, 719, 720
```ts
  // Шаг 2 — запись по порядку зависимостей; записанное в прошлом запуске не повторяется.
  const entities: LoadResult['entities'] = []
  for (const def of ENTITIES) {
    if (!requested.has(def.name)) continue
    let records = 0
    for (const l of def.lists) records += (await ctx.list(l)).length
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
  }
```

- Что делает: идёт по реестру `ENTITIES` (entities.ts) в порядке user → dictionary → field → organization → contact → deal → deal_product → task → note, пишет сущность из архива и после неё сохраняет: курсор `pipedrive_cursor` сущности (`last_update_time` — наибольший `update_time` архива, `last_full_at` — начало запуска) и состояние загрузки (строка `entity='load'`: папка архива и записанные сущности). Оборванный запуск продолжает ту же папку архива и пропускает записанные сущности; в конце состояние обнуляется.
- Почему здесь: тикет, п. 3 — курсор по сущности, оборванная загрузка продолжается с места, в конце `last_update_time` каждой сущности для опроса (тикет 16). Решение «сначала весь архив, потом запись» (один снимок Pipedrive на запуск) записано в «Результате» как решённое без владельца.
- Без него: обрыв на задачах заставил бы перечитать из Pipedrive все сделки, а опрос тикета 16 не знал бы, с какого времени спрашивать изменения.
- Требование: [Что сделать, п. 3](../issues/15-initial-load.md#что-сделать), [Done when, пп. 2, 4](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: списки архива держатся в памяти целиком (`shortcut:` в `createLoadContext`); на настоящих объёмах память не проверена. Ошибка одной записи (SQLSTATE классов 22, 23, запись не той формы) не останавливает загрузку, а идёт в «Ошибки записи» итога с кодом выхода 1.

## 5. --dry-run — одна транзакция с откатом всегда

Code: `apps/api/src/pipedrive-sync/load.ts:218-237` · key lines: 222, 223, 225, 230, 232, 234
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

- Что делает: берёт одно соединение роли приложения, открывает транзакцию и даёт загрузке свой `Kysely`, чей драйвер всегда возвращает это соединение. Транзакции модулей сущностей (`db.transaction()`) становятся точками сохранения внутри внешней транзакции. В конце — `rollback` и после успеха, и после ошибки.
- Почему здесь: тикет, п. 4 — `--dry-run` пишет в транзакции с откатом. Модули сущностей сами открывают транзакции на каждую запись, поэтому одной внешней транзакции снаружи мало: нужен драйвер, который превращает их во вложенные. Свой драйвер, а не `pg.Pool`, — потому что в `apps/api` нет типов `pg` (диф: импорт `pg` давал TS7016).
- Без него: пробный прогон оставил бы в базе всё, что записал.
- Требование: [Что сделать, п. 4](../issues/15-initial-load.md#что-сделать), [Done when, п. 5](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: потоковые запросы (`stream()`) в этом режиме отказывают; модули сущностей их не используют, тест это и проверяет прогоном всех сущностей.

## 6. --dry-run — настройки сессии сбрасываются после каждой записи

Code: `apps/api/src/pipedrive-sync/load.ts:196-205` · key lines: 197, 198, 201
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
- Почему здесь: модули ставят эти настройки через `set_config(..., true)` — до конца транзакции. В обычной загрузке транзакция модуля кончается, и настройки уходят с ней; в `--dry-run` внешняя транзакция одна на весь прогон, и без сброса настройки проекта прошлой записи жили бы при следующей.
- Без него: запись следующего проекта шла бы с `app.project_id` предыдущего, и пробный прогон расходился бы с настоящей загрузкой (политики строк, журнал изменений).
- Требование: [Done when, п. 5](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: тест проверяет сброс прямым вызовом; расхождение с настоящей загрузкой на настоящих данных не сверялось.

## 7. Досвязывание — дочитать недостающую запись по id; 404 и 410 — «нет»

Code: `apps/api/src/pipedrive-sync/load.ts:496-510` · key lines: 499, 503, 504, 507, 508
```ts
      for (const id of ids) {
        let raw: unknown
        try {
          raw = await def.fetchOne(options.client, id)
        } catch (error) {
          // Нет в Pipedrive (404, 410 — удалена): проблема останется в итоге. Остальное (сбой,
          // лимит, блокировка) — остановка: следующий запуск повторит досвязывание.
          if (!(error instanceof PipedriveError) || !NOT_FOUND.test(error.message)) throw error
          out.notFound += 1
          continue
        }
        if (recordId(raw) !== id) {
          out.notFound += 1
          continue
        }
```

- Что делает: в каждом из трёх проходов досвязывания собирает id организаций, персон и сделок, на которые ссылаются записи с открытой проблемой `PENDING_LINK` и которых нет в архиве; дочитывает их по одному через `/api/v2/...`, дописывает в архив и затем переписывает ссылающиеся записи. Ответ 404 или 410, либо ответ с чужим id, — запись считается ненайденной, и проблема остаётся в итоге; любая другая ошибка останавливает загрузку.
- Почему здесь: тикет, п. 3 — проход досвязывания до трёх раз. Запись, созданная в Pipedrive во время выгрузки, может попасть в список сделок, но не в уже выгруженный список персон; дочитывание по id записано в «Результате» как решённое без владельца.
- Без него: сделка, чей контакт появился в Pipedrive во время выгрузки, осталась бы без контакта с `PENDING_LINK`.
- Требование: [Что сделать, п. 3](../issues/15-initial-load.md#что-сделать), [Done when, п. 3](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: дочитывание идёт по одному запросу на запись; на настоящих данных число таких записей не измерено.

## 8. Список по курсору не идёт по кругу

Code: `apps/api/src/pipedrive-sync/entities.ts:287-310` · key lines: 293, 300, 301, 305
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

- Что делает: оборачивает обход списка по курсору (`/api/v2/...`) и останавливает его ошибкой, если страница целиком состоит из записей, уже пришедших в этом же списке.
- Почему здесь: долг прошлых тикетов, п. 4 «Результата»: клиент ловил только тот же курсор подряд, а курсоры, идущие по кругу через несколько страниц, — нет. CLI оборачивает клиент этой функцией перед загрузкой.
- Без него: ошибка курсора в Pipedrive вела бы бесконечную выгрузку, пока не кончатся бюджет запросов или память.
- Требование: [Результат, долги прошлых тикетов](../issues/15-initial-load.md#результат)
- Риски и пробелы test-ов: множество `seen` держит все id списка в памяти — столько же, сколько сам список, который и так держится целиком.

## 9. Копии организаций и контактов — только в проекты загрузки

Code: `apps/api/src/pipedrive-sync/entities.ts:346-350` · key lines: 348, 349
```ts
/** Цели копии организации или контакта — только проекты загрузки (долг тикета 15). */
async function partyTargets(ctx: LoadContext, entity: 'organization' | 'contact', id: number) {
  const targets = await projectTargets(ctx.db, entity, id, await ctx.index())
  return targets.filter((t) => ctx.projects.has(t.projectId))
}
```

- Что делает: из проектов, куда `projectTargets` (тикет 09) кладёт копию организации или контакта (проекты их сделок, прежние копии, иначе ALPI), оставляет только проекты `--project`. Так же сделка воронки, чей маршрут ведёт не в проект загрузки, не пишется (`outside` в `entities.ts` у сделки).
- Почему здесь: долг прошлых тикетов, п. 3 «Результата»: прежняя копия в проекте вне загрузки получила бы запись мимо зеркала. `checkProjects` к тому же не начинает загрузку, если маршрут ведёт не в проект загрузки, — фильтр остаётся второй защитой для прежних копий.
- Без него: загрузка писала бы в проект, где зеркало не включено и пользователи работают с данными.
- Требование: [Результат, долги прошлых тикетов](../issues/15-initial-load.md#результат)
- Риски и пробелы test-ов: `projectTargets` читает маршруты и ссылки на каждую запись (`shortcut` тикета 09) — на настоящих объёмах время не измерено.

## 10. Товары сделок и типы задач — из того же архива

Code: `apps/api/src/pipedrive-sync/entities.ts:528-539` · key lines: 528, 530, 534, 539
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

- Что делает: все три способа прочитать сделку (полный список, изменённые для опроса тикета 16, одна по id для досвязывания) просят `products_count`; товары сделок затем спрашиваются только у сделок с товарами. Задачи (`entities.ts:664`) получают типы через `taskTypeIds` из того же списка `/v1/activityTypes` архива, что записал справочник.
- Почему здесь: долги прошлых тикетов, пп. 1–2 «Результата»: тикет 12 оставил `include_fields` загрузке, тикет 13 — сопоставление ключа типа задачи с id справочника.
- Без него: за товарами спрашивались бы все 50 тестовых (и все настоящие) сделки, а задачи остались бы без типа.
- Требование: [Результат, долги прошлых тикетов](../issues/15-initial-load.md#результат), [Done when, п. 1](../issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: что настоящий Pipedrive отдаёт `products_count` с этим параметром, проверено только поддельным; без поля товары спрашиваются у сделки на всякий случай.

## 11. Что сознательно не меняли

- Модули сущностей тикетов 06–14 не правились: загрузка зовёт их функции записи как есть.
- `mergeLinkedCopies` (объединения) первичная загрузка не вызывает: объединения приходят событиями опроса (тикет 16).
- Лиды (тикет 17), файлы (20), история сделок (19) — вне тикета.
- Предел клиента `MAX_PAGES` 1000 × 500 для списков v1 (заметки) в `pipedrive-filters/client.ts` не менялся: это 500 000 заметок при оценке исследования 0,1–0,5 млн.

## 12. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/load.test.ts apps/api/src/pipedrive-sync/archive.test.ts apps/api/src/pipedrive-sync/entities.test.ts apps/api/src/cli/pipedrive-sync.test.ts` — exit 0, 4 файла, 41 тест (настоящий PostgreSQL, запись ролью приложения, поддельный Pipedrive: 2 воронки, 50 сделок, 30 контактов, 20 задач, 15 заметок, товары).
- 20 мутантов (зеркало, блокировка, проверка маршрутов, откат и сброс `--dry-run`, продолжение, досвязывание, 404 против 500, права и токен архива, курсор, перезапись итога, `include_fields`, типы задач, круг по курсору, очередь pg-boss, фильтр копий, сделка `outside`) — каждый роняет тесты.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Загрузка оборвалась на задачах. Что сделает следующий запуск без аргументов и почему не перечитает сделки?
   - Ответ: возьмёт папку архива из состояния `entity='load'`, списки сделок там уже лежат целыми (`hasList`), а сделка — в `written`, поэтому её запись пропускается; выгрузит недостающий список задач и продолжит запись с задач.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:705-722`
2. Почему в `--dry-run` нужен свой драйвер, а не просто внешняя транзакция вокруг загрузки?
   - Ответ: модули сущностей сами открывают транзакции на соединениях пула; драйвер отдаёт им одно соединение внешней транзакции и превращает их транзакции в точки сохранения, а в конце всё откатывается.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:218-237`
3. При досвязывании Pipedrive ответил 500 на запрос персоны. Что будет с загрузкой?
   - Ответ: она остановится с ошибкой; ненайденной считаются только 404 и 410, а следующий запуск повторит досвязывание.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:496-510`
