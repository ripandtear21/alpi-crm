# Code story — crm-pipedrive-sync 40: Ночная сверка с Pipedrive не держит все списки в памяти

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 40 · PR: - · Language: ru

## 1. Что было не так

Ночная сверка сравнивает все записи Pipedrive с CRM и работает внутри процесса `api`. Списки сделок, контактов, задач и заметок она держала в памяти целиком: на 220 тыс. сделок процесс занимал около 4 ГБ. Не хватило бы памяти — ночью упал бы весь сервер.
- Требование: [Что сделать](../issues/40-reconcile-memory.md#что-сделать)

## 2. Папка временных файлов живёт одну сверку

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:126-143` · key lines: 127, 130, 137, 143
```ts
  const prefix = await filesPrefix(opts.db, opts.databaseUrl)
  await removeLeftovers(opts)
  try {
    const root = await mkdtemp(join(tmpdir(), prefix))
    const forget = removeOnSignal(root)
    try {
      const result = await fn(await openFiles(opts, root))
      await resolveIssue(opts.db, issue)
      return result
    } finally {
      // Итог сверки или её ошибку уборка не подменяет.
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
        .catch(() => opts.log(notRemoved(basename(root))))
        .finally(forget)
    }
  } catch (error) {
    if (!diskFull(error)) throw error
    await raiseIssue(opts.db, { ...issue, blocking: false })
```

- Что делает: убирает остатки прошлой сверки, заводит свою папку, отдаёт её сверке и удаляет, чем бы сверка ни кончилась. Не удалилась — запись в журнале, итог сверки прежний. Нехватка места становится проблемой в состоянии синхронизации.
- Почему здесь: сверка вызывает это под своей блокировкой, поэтому другой живой сверки этой базы нет и её папку удалить нельзя. В имени папки — номер базы и хеш адреса сервера, папки других баз остаются. Те же остатки `api` убирает и при запуске: сверки может больше не быть.
- Без него: в файлах данные клиентов, и после обрыва они остались бы на диске.
- Требование: [Что сделать, п. 3](../issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: настоящий полный диск не проверялся, отказ в тесте подставлен.

## 3. Два файла на список: целиком и без пользовательских полей

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:212-227` · key lines: 214, 225
```ts
  const checkDisk = async () => {
    const free = Math.floor((await freeBytes(root)) / MB)
    if (free < min) throw new NoDiskSpace(`свободно ${free} МБ, нужно оставить ${min} МБ`)
  }
  await checkDisk()
  const folder = async (onPage: ArchiveOptions['onPage']) => {
    const run = await createRun(root, opts.now())
    return { run, archive: loadArchive(root, run, '', { append: extendList, onPage }) }
  }
  const short = await folder(undefined)
  const briefs = checkedLists(short.archive, root, short.run)
  const full = await folder(async (list, items) => {
    await checkDisk()
    if (WITH_CUSTOM.has(list)) await briefs.archive.extend(list, items.map(withoutCustom))
  })
  const lists = checkedLists(full.archive, root, full.run)
```

- Что делает: перед каждой страницей проверяет свободное место. Сделки, контакты и организации пишет дважды, второй раз без `custom_fields`.
- Почему здесь: сверка проходит сделки больше десяти раз, а почти всё время чтения уходит на разбор JSON. Полям нужен полный файл, остальным проходам хватает короткого.
- Без него: первая версия с одним файлом была в 1,47 раза дольше прежней сверки, с двумя — в 1,18.
- Требование: [Предел](../issues/40-reconcile-memory.md#предел)
- Риски и пробелы test-ов: проход, который возьмёт короткий файл, а поля ему нужны, увидит их пустыми. Прежние тесты сверки проверяют поля, замер на 10 % сравнил их целиком.

## 4. Неполному файлу сверка не верит

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:271-287` · key lines: 274, 275
```ts
  const check = async (list: ArchiveList) => {
    // Файла ещё не было: первая дозапись его создаст.
    if (!written.has(list) && !(await hasList(root, run, list))) return
    if (written.get(list) === (await stamp(list))) return
    throw new ArchiveError(
      `Временный файл списка ${list} пропал или изменился: сверка остановлена, по нему ничего не удаляется`,
    )
  }
  const checked: ReconcileLists = {
    ...archive,
    async *items(list, skip, only) {
      if (written.get(list) === null) return
      await check(list)
      yield* archive.items(list, skip, only)
      await check(list)
    },
    count: async (list) => (written.get(list) === null ? 0 : archive.count(list)),
```

- Что делает: запоминает размер и время файла после своей записи и сверяет их до и после каждого чтения. Не сошлось — ошибка.
- Почему здесь: чего нет в списке Pipedrive, то сверка проверяет по номеру и убирает в корзину. Файл мог пропасть или обрезаться между чтениями.
- Без него: по короткому списку живые записи выглядели бы удалёнными.
- Требование: [Что сделать, п. 2](../issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: файл, который подменили с тем же размером и временем, проверка не заметит.

## 5. Сравнение порциями

Code: `apps/api/src/pipedrive-sync/reconcile.ts:667-691` · key lines: 671, 676, 679
```ts
  /** id всего списка. */
  const listed = new Set<number>()
  const toWrite = new Set<number>()
  for await (const part of inParts(ctx.brief(list), COPIES_STEP)) {
    const copies = await crmCopies(opts.db, entity, part)
    const returned = await returnedContact(ctx, entity, part, copies)
    for (const raw of part) {
      const id = recordId(raw)
      if (id === null) continue
      listed.add(id)
      const found = copies.get(id) ?? []
      // Запись пришла в списке дважды (открытые и архив сделок) — решает последняя.
      toWrite.delete(id)
      if (
        found.some(understood) ||
        participating(id, found) ||
        partly(found) ||
        returned(raw, found) ||
        needsWrite(entity, raw, found, issues.has(id), dealProjects, owners(id, found))
      ) {
        toWrite.add(id)
      }
    }
  }
  const records = await ctx.count(list)
```

- Что делает: берёт по 1000 записей Pipedrive, читает копии только этих записей и решает, что писать заново. На весь проход остаются id.
- Почему здесь: файл назван в тикете. Раньше здесь лежали весь список и все копии сразу.
- Без него: файлы не помогли бы, копии из CRM заняли бы ту же память.
- Требование: [Что сделать, п. 1](../issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: сделка может прийти дважды, из открытых и из архива. Решает последняя запись, как и раньше; теперь это делает `toWrite.delete`. Если архив у Pipedrive отстал, новая версия ждёт опроса — ограничение записано в «Результате» тикета.

## 6. Остановка сервера

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:191-205` · key lines: 197
```ts
export function removeOnSignal(dir: string): () => void {
  const remove = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  const handlers = SIGNALS.map((signal) => {
    const handler = () => {
      remove()
      // Других обработчиков нет (команда reconcile) — сигнал останавливает процесс, как без нашего.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    }
    process.once(signal, handler)
    return [signal, handler] as const
  })
  process.once('exit', remove)
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler)
    process.off('exit', remove)
```

- Что делает: по сигналу остановки сразу удаляет папку. Если другого обработчика сигнала нет, завершает процесс, как было бы без нашего.
- Почему здесь: сверка идёт минуты, ждать её конца при остановке нельзя.
- Без него: данные клиентов лежали бы на диске до следующей ночи.
- Требование: [Что сделать, п. 3](../issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: на Windows этот тест пропускается. Процесс, убитый сразу, папку оставит — её уберёт следующий запуск `api` или следующая сверка.

## 7. Тест: файл пропал или обрезан

Code: `apps/api/src/pipedrive-sync/reconcile-files.test.ts:165-184` · key lines: 178, 181, 183
```ts
    ['целиком пропал', 'files_lost', 1, (file: string) => rmSync(file)],
    ['целиком обрезан', 'files_cut', 1, (file: string) => truncateSync(file, 2000)],
    ['без полей пропал', 'files_lost_short', 0, (file: string) => rmSync(file)],
    ['без полей обрезан', 'files_cut_short', 0, (file: string) => truncateSync(file, 2000)],
  ])('файл сделок %s — сверка остановлена до корзины', async (_, name, which, spoil) => {
    const base = await changedBase(name)
    const before = await deals(base)
    const client = beforeNotes(base, async () => {
      const [dir = ''] = await folders(base)
      // Короткий файл меньше полного.
      const files = filesOf(dir).filter((path) => path.endsWith('deals.jsonl'))
      files.sort((a, b) => statSync(a).size - statSync(b).size)
      expect(files).toHaveLength(2)
      spoil(files[which] ?? '')
    })
    await expect(reconcile(base, { client })).rejects.toThrow(
      'Временный файл списка deals пропал или изменился',
    )
    expect(await deals(base)).toEqual(before)
    expect(await folders(base)).toEqual([])
```

- Что делает: портит полный или короткий файл сделок посреди выгрузки и требует, чтобы сверка остановилась, а сделки в CRM остались прежними.
- Почему здесь: потеря записей — самый дорогой исход этой правки.
- Без него: ошибка в проверке файла была бы видна только по пропавшим сделкам.
- Требование: [Done when, п. 3](../issues/40-reconcile-memory.md#done-when)
- Риски и пробелы test-ов: файл портится один раз, перед чтением заметок.

## 8. Тест: одну сделку перечитали, остальные сверены полностью

Code: `apps/api/src/pipedrive-sync/reconcile-lists.test.ts:77-99` · key lines: 91, 96, 97, 99
```ts
    const record = { ...deals.get(1005), id: pd }
    if (deals.has(pd)) base.fake.remove('deals', pd)
    else {
      const projectId = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
      const issue = { entity: 'deal', pipedriveId: pd, projectId, code: PENDING_LINK }
      await raiseIssue(base.app, { ...issue, blocking: true })
    }
    byId.set(`deals/${pd}`, {
      ...record,
      is_deleted: true,
      status: 'deleted',
      update_time: LATER,
    })
    // Версии этих сделок прежние.
    dealProducts.delete(7001)
    participants.set(PD, [903, 901, 904, 905])

    const night = await reconcile(base)
    expect(await copies(base, pd)).toMatchObject(pd === 1005 ? [{ trashed: true }] : [])
    expect(await copies(base, 1001)).toMatchObject([{ trashed: false, lines: 0 }])
    expect(await copies(base, 1002)).toMatchObject([{ trashed: false, lines: 1 }])
    expect(await copies(base, PD)).toMatchObject([{ trashed: false, lines: 1, people: 3 }])
    expect(night.pipelines).toEqual((await reconcile(base)).pipelines)
```

- Что делает: одну сделку Pipedrive отдаёт только по id, с пометкой «удалена». Той же ночью у другой убрали строку товара, у третьей добавили участника. Тест сверяет, что в базе всё это есть, а чужие строки целы. Второй случай — перечитанной сделки в CRM не было, по ней висела проблема.
- Почему здесь: перечитанная сделка на время подменяет собой список сделок, товаров и участников. После неё сверка снова читает полные файлы.
- Без него: забытое возвращение списка не заметил бы ни один прежний тест.
- Требование: [Что сделать, п. 2](../issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет сделки; у остальных записей список после перечитывания следующим шагам не нужен.

## 9. Что сознательно не меняли

- Правила корзины, возврата и проекта записи, расход лимита Pipedrive, миграции.
- Из двух записей одной сделки по-прежнему решает последняя, а не более новая: тикет требует прежнего итога.
- Опрос по-прежнему держит свои списки в памяти: в них только записи, изменённые с прошлого раза.
- Запись товаров проходит все сделки, как раньше: это 68 с из 226.

## 10. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. Полный объём измерен до и после на одной машине: 3 988 → 498 МБ, 185 → 219 с, база после сверки та же. На намеренно испорченной базе прежний и новый код дали одинаковый итог две ночи подряд. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Почему сверка останавливается, если временный файл стал короче, а не работает с тем, что осталось?
   - Ответ: записи, которых нет в списке, она считает кандидатами на удаление. По обрезанному файлу такими стали бы живые.
   - Строки: `apps/api/src/pipedrive-sync/reconcile-files.ts:271-287`
2. Почему удалить остатки прошлой сверки безопасно, хотя рядом может работать другой сервер?
   - Ответ: удаляются только папки этой базы, номер базы и хеш адреса сервера стоят в имени. А живой сверки этой базы нет: код работает под её блокировкой.
   - Строки: `apps/api/src/pipedrive-sync/reconcile-files.ts:126-143`
3. Зачем писать сделки в два файла, если памяти хватило бы и одного?
   - Ответ: ради времени. Проходов по сделкам больше десяти, и разбирать каждый раз пользовательские поля дорого.
   - Строки: `apps/api/src/pipedrive-sync/reconcile-files.ts:212-227`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Итог ночной сверки прежний: отпечатки базы на полном объёме совпали до и после, пик памяти 498–509 МБ вместо 3988. Четыре проверяющих и узкая перепроверка мелких правок на a9303016 — VERIFIED.
> Act on: none
> CI: прогон 51709041297 на a9303016 — зелёный.
>
> Could not verify: настоящий полный диск и `reconcile --confirm-deletions` на полном объёме не запускались; размер временных файлов на настоящих данных неизвестен (на выдуманных 2,8 ГБ)
> Consider: `apps/api/src/pipedrive-sync/reconcile-files.ts:105` — у сервера и ручной команды должен совпадать `DATABASE_URL`, иначе остаток прерванной сверки не найдётся; `reconcile-files.ts:163` — уборка при запуске ровно в час сверки может занять блокировку, и сверка пропустит ночь
> Noted: замер после последних правок шёл на более медленной машине (322,6 с); отношение 1,48 совпадает с прежней разницей этих машин
> Dismissed: none
> Review depth: max — четыре проверяющих и узкая перепроверка исправлений, scale 2026-12
> Review tokens: not measured

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:105-105` · key lines: 105

```ts
  const server = databaseUrl ? parse(databaseUrl) : null
```
