# Code story — crm-pipedrive-sync 39: Контакты и организации, живые в Pipedrive, возвращаются из корзины сами

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 39 · PR: - · Language: ru

## 1. Что было не так

Pipedrive один раз не отдал контакт — синхронизация клала его в корзину CRM и обратно не возвращала: через 30 дней живой клиент стёрся бы. Сделку возвращала только та же версия. Ещё две дыры выдавали участие в чужом проекте: опрос не знал о сделках, которых CRM не приняла, а повторная загрузка верила неполному списку.
- Требование: [Что сделать](../issues/39-returned-records.md#что-сделать)

## 2. Какая версия возвращает копию

Code: `apps/api/src/pipedrive-sync/trash-links.ts:138-147` · key lines: 144, 145, 146
```ts
export const comesBack = (
  { fresh, confirmed }: ReturnContext,
  row: { trashed_by_sync: boolean; updated_at: Date | string } | null,
  pipedriveId: number | null,
  version: Date,
): boolean =>
  fresh === true &&
  row?.trashed_by_sync === true &&
  (sameTime(version, row.updated_at) ||
    (pipedriveId !== null && confirmed?.has(pipedriveId) === true))
```

- Что делает: три условия сразу: записи прочитаны из Pipedrive сейчас, копию убрала синхронизация, а версия та же или запись подтверждена чтением по id.
- Почему здесь: в этом файле уже был признак «кто убрал» для сделок; тикет требует одной функции.
- Без него: у контакта, организации и сделки было бы три похожих правила; архив загрузки воскрешал бы удалённое.
- Требование: [Что сделать, п. 1–3](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `returned-parties.test.ts` и `trashed-return.test.ts`: человек, ключ API, слияние, старый архив, опоздавший список.

## 3. Более старая версия — после чтения по id

Code: `apps/api/src/pipedrive-sync/reconcile.ts:487-523` · key lines: 504, 507, 514
```ts
async function confirmReturned(
  opts: SyncOptions,
  ctx: LoadContext,
  def: EntityDef,
  entity: CopyEntity,
  copies: ReadonlyMap<number, Copy[]>,
  failed: RecordFailure[],
): Promise<void> {
  const list = def.cursorList as ArchiveList
  const records = await ctx.list(list)
  const routes = await ctx.routes()
  const waits = (raw: unknown, id: number) => {
    const time = updateTime(raw)
    const found = (copies.get(id) ?? []).filter((c) => ctx.projects.has(c.projectId))
    if (time === null) return false
    if (entity === 'deal') {
      const home = homeCopy(routes, raw, found)
      if (home === undefined || home?.trashedBySync === false) return false
      if (found.some((c) => c.live)) return false
    }
    return found.some((c) => c.trashedBySync && c.updatedAt !== null && isNewer(c.updatedAt, time))
  }
  const answers = new Map<number, unknown>()
  for (const raw of records) {
    const id = recordId(raw)
    if (id === null || ctx.confirmed[entity].has(id) || !waits(raw, id)) continue
    const answer = await oneRecord(failed, entity, id, () => fetchRecord(opts.client, entity, id))
    if (!alive(answer, id)) continue
    answers.set(id, answer)
    ctx.confirmed[entity].add(id)
  }
  if (answers.size === 0) return
  ctx.setList(
    list,
    records.map((raw) => answers.get(recordId(raw) ?? 0) ?? raw),
  )
}
```

- Что делает: ищет записи списка, чью копию синхронизация убрала с более новым временем, и читает каждую по id. Живая встаёт в список и помечается подтверждённой. Сделку, у чьей воронки нет маршрута, не спрашивает: её никуда не запишут.
- Почему здесь: тикет поручает это ночной сверке: только у неё есть полный список и все копии.
- Без него: запись, восстановленную в Pipedrive с прежним временем, приняли бы за опоздавшее чтение, и она осталась бы в корзине.
- Требование: [Что сделать, п. 2 и 5](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: запрос стоит только восстановленная запись и один раз, это проверено; 1 000 таких за ночь — оценка, а не замер.

## 4. Правка в CRM переживает корзину

Code: `apps/api/src/pipedrive-sync/trash-links.ts:154-170` · key lines: 162, 167
```ts
export async function restoreEdited(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  version: Date,
): Promise<boolean> {
  const { rows } = await sql<{ at: Date | null }>`
    select max(occurred_at) as at from change_log
    where entity_type = ${entity} and entity_id = ${id}::uuid and source is null
      and field <> 'deletedAt' and occurred_at > ${version}
  `.execute(trx)
  const at = rows[0]?.at
  if (!at) return false
  await trx.updateTable(entity).set(OUT_OF_TRASH).where('id', '=', id).execute()
  await applySourceTimes(trx, entity, id, { updated_at: at })
  return true
}
```

- Что делает: если до корзины копию правили в CRM позже версии Pipedrive, копия выходит из корзины как есть, со временем своей правки.
- Почему здесь: решение исполнителя, записано в «Результате»: у живой копии старая версия Pipedrive такую правку не затёрла бы.
- Без него: возвращённый контакт потерял бы то, что исправил менеджер.
- Требование: [Что сделать, п. 1](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: проверено на контакте для обоих путей в корзину; у организации и сделки код тот же, своего теста нет.

## 5. Не уверен — не переноси

Code: `apps/api/src/pipedrive-sync/contacts.ts:828-845` · key lines: 835, 840, 842, 844
```ts
export async function homeProject(
  db: Kysely<Database>,
  copies: readonly string[],
  homes: PartyHomes | undefined,
  [entity, pipedriveId]: readonly [PartyEntity, number],
  current: string | null,
): Promise<string | null> {
  if (copies.length <= 1 || !homes) return chooseProject(db, copies)
  const { projects, proven } = await homes.of(entity, pipedriveId)
  const own = copies.filter((projectId) => projects.has(projectId))
  const chosen = await chooseProject(db, own.length > 0 ? own : copies)
  if (proven === null || chosen === null) return chosen
  const unaccepted = await homes.unaccepted()
  if (current !== null && copies.includes(current)) {
    return unaccepted || !proven.has(chosen) ? current : chosen
  }
  return unaccepted ? null : chosen
}
```

- Что делает: выбирает проект задачи и заметки. CRM держит непринятые сделки или проект ими не подтверждён — записанная остаётся, где была. Новая при непринятых сделках ждёт ночной сверки. Копия клиента одна — запись идёт в её проект.
- Почему здесь: правило «дома» записи уже стояло здесь; им пользуются задачи, заметки и лиды.
- Без него: сделка «Франча» с неизвестной валютой опросу не видна: правленая задача ушла бы в ALPI, а её ответственный стал бы участником ALPI. И наоборот: не принята сделка ALPI — задача ушла бы во «Франч».
- Требование: [Что сделать, п. 8](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `record-home.test.ts`: правленое, новое и лид, в обе стороны. Чья непринятая сделка, проблема не помнит, поэтому ждут и чужие новые записи. Сделка, не записанная из-за ошибки одной записи, проблемы не оставляет и в счёт не идёт.

## 6. Список, которому можно верить

Code: `apps/api/src/pipedrive-sync/reconcile.ts:379-433` · key lines: 398, 406, 418, 424, 432
```ts
export async function unlistedRecords(
  opts: Pick<ReconcileOptions, 'db' | 'log' | 'confirmDeletions'>,
  entity: 'contact' | 'deal',
  { step = Number.POSITIVE_INFINITY, ...reads }: UnlistedReads,
): Promise<{ complete: boolean; unread: number[] }> {
  const def = entityDef(entity)
  const list = def.cursorList as ArchiveList
  const issue = { entity: LIST_ENTITY, pipedriveId: list, projectId: null, code: INCOMPLETE_LIST }
  const copies = await liveIds(opts.db, entity)
  const issues =
    entity === 'deal'
      ? await dealIssueIds(opts.db, await openIssueIds(opts.db, def))
      : new Set<number>()
  const listed = issues.size + copies.size > 0 ? await reads.listed() : new Set<number>()
  const { gone, suspicious, live } = await goneIds(
    opts.db,
    entity,
    copies,
    listed,
    opts.confirmDeletions,
  )
  const unread: RecordFailure[] = []
  const check = async () => {
    let found: unknown[] = []
    for (const id of new Set([...gone, ...issues])) {
      if (listed.has(id)) continue
      const raw = await oneRecord(unread, entity, id, () => reads.read(id))
      if (alive(raw, id)) found.push(raw)
      if (found.length < step) continue
      await reads.keep(found)
      found = []
    }
    if (found.length > 0) await reads.keep(found)
  }
  let complete = !suspicious
  if (!suspicious) {
    try {
      await check()
    } catch (error) {
      if (!reads.survives?.(error)) throw error
      opts.log(`Чтение по id прервано: ${(error as Error).message}`)
      complete = false
    }
  }
  logUnwritten(opts.log, `Список ${list} Pipedrive`, [], unread, '; копии остаются на местах')
  if (complete) await resolveIssue(opts.db, issue)
  else {
    opts.log(
      `Список ${list} Pipedrive неполный: живых копий без записи в нём — ${gone.length} из ${live}. Ничего не удаляется, новые записи без видимых сделок ждут. Удалили в Pipedrive — подтвердите: ${CONFIRM_DELETIONS}`,
    )
    await mergeState(opts.db, LIST_ENTITY, { [list]: gone.length })
    await raiseIssue(opts.db, { ...issue, blocking: false })
  }
  return { complete, unread: unread.map((failure) => failure.id) }
}
```

- Что делает: живые копии, которых в списке нет, читает по id. Пропало слишком много — не читает ничего и открывает `INCOMPLETE_LIST`, пока человек не подтвердит удаление (`confirmDeletions`). Запись, по которой Pipedrive отказал, возвращает отдельно: список из-за неё неполным не становится. Проверять в CRM нечего — список не читает.
- Почему здесь: код сверки из тикета 37, теперь его зовёт и загрузка: тикет требует того же правила.
- Без него: повторная загрузка с пустым списком сделок убрала бы воронки в архив и увела бы задачи «Франча» в ALPI.
- Требование: [Что сделать, п. 9](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `record-home.test.ts`: пропали сделки одного проекта, запись не прочиталась две ночи подряд, список пуст, список полон — для сверки и для загрузки; массовое удаление с подтверждением и без.

## 7. Загрузка проверяет списки сама

Code: `apps/api/src/pipedrive-sync/load.ts:1205-1238` · key lines: 1226, 1230, 1234, 1235
```ts
async function completeArchive(
  options: LoadOptions,
  ctx: LoadContext,
  archive: LoadArchive,
  progress: LoadState,
  save: () => Promise<void>,
  entity: 'contact' | 'deal',
  sameAccount: () => Promise<void>,
): Promise<boolean> {
  const list = idList(entityDef(entity)) as ArchiveList
  let online = true
  const { complete, unread } = await unlistedRecords(options, entity, {
    async listed() {
      const ids = new Set<number>()
      for await (const raw of ctx.items(list)) ids.add(recordId(raw) ?? 0)
      return ids
    },
    async read(id) {
      await sameAccount()
      return fetchRecord(options.client, entity, id)
    },
    keep: (found) => appendFetched(options, ctx, archive, progress, save, entity, found),
    step: options.placeStep ?? PLACE_STEP,
    survives(error) {
      if (options.fromArchive === undefined || !(error instanceof PipedriveError)) return false
      online = false
      return true
    },
  })
  ctx.complete &&= complete
  for (const id of unread) ctx.unread[entity].add(id)
  if (!complete || unread.length > 0) ctx.changed(list)
  return online
}
```

- Что делает: после выгрузки сделок и персон дописывает в архив найденные записи, частями. Готовый архив (`--from-archive`) пишется и без ответа Pipedrive: список тогда неполный. Неполный список помечает контекст: по нему ничего не переносится и не архивируется. Непрочитанные записи — тоже в контексте: их место берётся из CRM.
- Почему здесь: место — сразу после выгрузки списка, до первой записи.
- Без него: архив считался бы полным всегда.
- Требование: [Что сделать, п. 9](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `unlisted-records.test.ts`: Pipedrive замолчал посреди чтения, архив без сети. У первой загрузки живых копий нет: ни запросов, ни новых точек обрыва.

## 8. Новый клиент ждёт полного списка

Code: `apps/api/src/pipedrive-sync/contacts.ts:925-978` · key lines: 948, 958
```ts
export async function projectTargets(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<ProjectTarget[]> {
  // shortcut: проекты, маршруты и ссылки читаются на каждую запись (по транзакции на проект),
  // when первичная загрузка (тикет 15) упрётся во время — читать их один раз на проход.
  const targets = new Map<string, boolean>()
  const put = (projectId: string, addOwnerMember: boolean) =>
    targets.set(projectId, (targets.get(projectId) ?? false) || addOwnerMember)
  for (const projectId of await projectsWithLink(db, entity, pipedriveId)) {
    put(projectId, false)
  }
  let fallback: string | undefined
  const defaultProject = async () => {
    fallback ??= await defaultProjectId(db)
    return fallback
  }
  const own = index
    ? await dealProjects(db, entity, pipedriveId, index)
    : new Map<string, boolean>()
  for (const target of own) put(...target)
  if (targets.size === 0 && index?.short === true) return []
  // Проект по умолчанию даёт право на участие, только когда запись больше никуда не попала: если
  // он уже в списке через персону или старую копию, участие там не заводится.
  if (targets.size === 0) put(await defaultProject(), true)
  // Контакт без сделок (по полному указателю — загрузка, ночная сверка), чья единственная копия —
  // в проекте по умолчанию: он туда и попал бы, будь копии нет, поэтому право на участие там же
  // (тикет 16, долг тикета 09). По неполному указателю опроса — нет: сделки контакта могли не
  // попасть в выборку изменённых.
  if (
    entity === 'contact' &&
    index?.complete === true &&
    (index.persons.get(pipedriveId)?.size ?? 0) === 0 &&
    targets.size === 1 &&
    targets.has(await defaultProject())
  ) {
    put(await defaultProject(), true)
  }
  if (index) {
    const routes = await routesOf(db)
    const needed = neededProjects(entity, pipedriveId, index, routes, await defaultProject())
    for (const projectId of needed) put(projectId, false)
  }
  const main = targets.size > 1 ? await defaultProject() : null
  const rank = (projectId: string) => {
    if (own.size > 0 && !own.has(projectId)) return 2
    return projectId === main ? 0 : 1
  }
  return [...targets]
    .map(([projectId, addOwnerMember]) => ({ projectId, addOwnerMember }))
    .sort((a, b) => rank(a.projectId) - rank(b.projectId) || (a.projectId < b.projectId ? -1 : 1))
}
```

- Что делает: называет проекты копий контакта и организации. Копий нет, сделок не видно, а список неполный — проектов ноль: запись откладывается с проблемой `PENDING_LINK` (`entities.ts`).
- Почему здесь: проект по умолчанию вместе с правом на участие назначался здесь же.
- Без него: клиент «Франча», чья сделка не пришла, встал бы в ALPI, а его ответственный получил бы участие, которое полная ночь не снимает.
- Требование: [Что сделать, п. 9](../issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `record-home.test.ts`: новые контакт, организация, лид, задача и заметка ждут, записи прежних клиентов пишутся — сверка, загрузка и опрос после них, потом полный список.

## 9. Что сознательно не меняли

- Лид с более старым временем не возвращается: клиент Pipedrive не читает лид по id.
- Задача и заметка, которых убрала синхронизация, той же версией не возвращаются: тикет о них не говорит.
- Уход в корзину, очистка через 30 дней, защита строк и миграции прежние.

## 10. Как проверено

Команды и коды выхода — в «Подтверждениях» тикета и в описании PR. Полный набор тестов и перебор обрывов идут в CI.

## Проверить себя

1. Почему сверка не возвращает более старую версию сразу, раз запись снова есть в списке?
   - Ответ: список мог опоздать и показать запись, которую уже удалили; решает ответ по id.
   - Строки: `apps/api/src/pipedrive-sync/reconcile.ts:487-523`
2. Что будет с новой задачей из опроса, если её проект не подтверждён, а в CRM есть непринятая сделка?
   - Ответ: она не пишется и ждёт ночной сверки: в чужом проекте её ответственный получил бы участие.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:828-845`
3. Почему продолженная загрузка не вернёт контакт, который за это время удалили, даже той же версией?
   - Ответ: её списки из архива, не свежие, а без этого условия копия не возвращается.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:138-147`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Узкие перепроверки 8ad89511, 11acc1f8 и d9c90c1f (вливание #502 и main): организация «Франча» больше не получает лишнюю копию в ALPI ни при сверке, ни при повторной загрузке, ни при опросе; прежние находки исправлены.
> Act on: none
> CI: прогон 51650026622 на d9c90c1f — зелёный.
>
> Could not verify: повторная загрузка с удалёнными сделками прогоном — проверена чтением; память и время на полном объёме
> Consider: `apps/api/src/pipedrive-sync/contacts.ts:601` — копия человека в корзине ALPI считается его копией там: организация может получить копию в ALPI; `entities.ts:1254` — прежнее правило выбирает, в каком проекте завести новое поле организации
> Noted: `contacts.ts:903` — новый клиент, чья единственная сделка не прочиталась, получает копию в ALPI, и она остаётся
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: not measured

Code: `apps/api/src/pipedrive-sync/contacts.ts:601-601` · key lines: 601

```ts
  }
```
