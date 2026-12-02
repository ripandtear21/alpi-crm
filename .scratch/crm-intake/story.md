# Code story — crm-intake

Kind: epic · Epic: crm-intake · Language: ru

## Начало

Регистрации с лендингов и форм шли в Pipedrive. Эпик `crm-intake` (пятый эпик реализации CRM: приём регистраций, слияние и дубли) учит CRM принимать их самой. Внешний сервис с ключом источника присылает регистрацию. CRM в том же запросе находит или создаёт контакт, кладёт регистрацию в открытую сделку воронки источника или создаёт новую сделку на первом этапе и больше ничего со сделкой не делает (ADR 0003 — CRM сама сделки не меняет). Повтор того же `event_id` ничего не создаёт. Каждый входящий запрос с сырым телом 30 дней лежит в журнале входящих, и его можно провести заново. Дубли контактов и сделок неизбежны, поэтому эпик добавляет ручное слияние с откатом на 30 дней (ADR 0005) и надсмотрщика, который дубли только находит.

- Требование: [Входит](spec.md#входит)

Главы идут в порядке слияния PR в `main`, а не по номерам тикетов: тикет 03 (источники и ключи) слит первым, тикет 02 (слияние сделок) — раньше тикета 01, потому что принёс общие таблицы слияния. В эпике 12 PR с кодом; каждой главе нужен хотя бы один шаг, поэтому шагов 12 — больше ориентира в 5–10, по одному главному шагу на PR. У PR #38 (тикет 03) и PR #45 (тикет 12) нет своей истории: главы «Источники регистраций и ключи источников» и «Общий код слияния контактов и сделок; порядок блокировок» взяты из их диффа и тикетов. PR #52 (тикет 11, приёмка) на момент сборки ещё не слит; его проверка — `VERIFIED`, глава читается по голове PR.

## PR #38 · 03 — Источники регистраций и ключи источников

### 1. Источник по отпечатку ключа — до того, как известен проект

Code: `packages/db/migrations/0025_intake_sources.ts:78-95` · key lines: 83, 88, 89
```ts
  await sql`
    create function public.intake_source_by_key_hash(p_key_hash text)
      returns table (id uuid, project_id uuid, pipeline_id uuid)
      language sql
      stable
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
      select s.id, s.project_id, s.pipeline_id
      from public.intake_source s
      where s.key_hash = p_key_hash
        and s.disabled_at is null
    $$
  `.execute(db)
  await sql`revoke all on function public.intake_source_by_key_hash(text) from public`.execute(db)
  await sql`grant execute on function public.intake_source_by_key_hash(text) to alpi_app`.execute(
    db,
  )
```
- Что делает: по отпечатку SHA-256 ключа возвращает id источника, проект и воронку, и только у включённого источника. Неизвестный и отключённый ключ дают одинаковый пустой ответ. Сам ключ в базе не хранится. Роль приложения не читает столбец `key_hash` и находит источник только этой функцией.
- Почему здесь: запрос приёма приходит без сессии, проект ещё не известен, а row-level security (RLS, изоляция строк по проекту) без проекта ничего не покажет. Поэтому функция `SECURITY DEFINER`, по образцу `api_key_by_secret_hash` (миграция 0019) — так велят общие правила эпика.
- Без него: приём регистраций (тикет 06) и просмотров (тикет 08) не смог бы узнать по ключу проект и воронку; или роли приложения пришлось бы читать отпечатки всех проектов в обход RLS.
- Требование: [Что сделать](issues/03-intake-sources-and-keys.md#что-сделать)
- Риски и пробелы test-ов: тест `верный ключ даёт источник; неизвестный, отключённый, старый после смены, ключ API и не ключ — одинаковое «нет» и одинаковый 401` и тест прав роли приложения на отпечаток (`apps/api/src/intake/intake-sources.test.ts`). Своей истории у PR нет: глава собрана из диффа, мутанты не записаны.

## PR #40 · 02 — Слияние сделок с откатом

### 2. Перенос, скрытие, запись слияния, история и событие — одной транзакцией

Code: `apps/api/src/merge/deals.ts:281-301` · key lines: 289, 292, 296, 297
```ts
async function mergeDeals(
  ctx: DealMergeContext,
  survivorId: string,
  mergedId: string,
): Promise<Result<DealMergeResult>> {
  const checked = await checkedPair(ctx, survivorId, mergedId)
  if (!checked.ok) return checked
  const { pair } = checked.value
  const items = await planAll(DEAL_MERGE_REGISTRY, ctx, pair)
  const survivorBefore = await snapshot(ctx, pair.survivorId)
  const mergedBefore = await snapshot(ctx, pair.mergedId)
  await applyAll(DEAL_MERGE_REGISTRY, ctx, pair, items)
  await ctx.db
    .updateTable('deal')
    .set({
      merged_into_id: pair.survivorId,
      merged_at: sql`clock_timestamp()`,
      updated_at: sql`now()`,
    })
    .where('id', '=', pair.mergedId)
    .execute()
```
- Что делает: реестр переноса (`deal-registry.ts`) сначала планирует, что перейдёт, потом переносит. Вторая сделка не удаляется, а скрывается ссылкой на оставшуюся; время слияния — `clock_timestamp()` после блокировок. Дальше в той же функции — запись слияния, история обеих сделок, журнал проекта и событие `deal.merged`.
- Почему здесь: тикет требует одной транзакцией «перенос, записи слияния, история обеих сделок, журнал проекта, событие». Общие таблицы `merge_record` и `merge_moved_item`, на которых держится откат и контактов, и сделок, вводит этот PR.
- Без него: упавшее слияние оставляло бы половину переноса или событие без переноса; откату было бы не из чего узнать, что вернуть.
- Требование: [Что сделать](issues/02-merge-deals-with-undo.md#что-сделать)
- Риски и пробелы test-ов: переносится только то, что нашёл план. Запись, которую добавляют ко второй сделке во время слияния, должна дождаться его и получить 404 — это держит блокировка `FOR SHARE` при загрузке файла и заметки.

## PR #39 · 01 — Слияние контактов с откатом

### 3. Скрытый контакт — столбцы в миграции 0027

Code: `packages/db/migrations/0027_contact_merge.ts:146-158` · key lines: 149, 151, 152
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table contact
      add column merged_into_id uuid,
      add column merged_at timestamptz,
      add column possible_duplicate_of uuid,
      add constraint contact_merged_into_fkey foreign key (project_id, merged_into_id)
        references contact (project_id, id),
      add constraint contact_possible_duplicate_of_fkey foreign key (project_id, possible_duplicate_of)
        references contact (project_id, id) on delete set null (possible_duplicate_of),
      add constraint contact_merged_pair check ((merged_into_id is null) = (merged_at is null)),
      add constraint contact_merged_not_self check (merged_into_id <> id),
      add constraint contact_duplicate_not_self check (possible_duplicate_of <> id)
```
- Что делает: слитый контакт помечается `merged_into_id` и `merged_at`. Ссылка составная, с `project_id`: контакт другого проекта слить нельзя на уровне базы. `possible_duplicate_of` связывает отметку «возможный дубль» с конкретным контактом.
- Почему здесь: по ADR 0005 второй контакт не стирается, а скрывается со ссылкой на оставшийся. Номер 0026 уже занят общими таблицами слияния тикета 02, поэтому столбцы контакта легли в новую миграцию.
- Без него: скрытый контакт не отличить от видимого, а откату некуда вернуть перешедшее.
- Требование: [Что сделать](issues/01-merge-contacts-with-undo.md#что-сделать)
- Риски и пробелы test-ов: ключ `contact_merged_into_fkey` без каскада — любое удаление контакта должно сначала убрать слитые в него; это делают окончательное удаление из корзины и сброс демо-данных. Применение и откат миграции проверяет `packages/db/src/project-isolation.test.ts`.

## PR #41 · 06 — Приём регистраций и журнал входящих

### 4. Повтор: захват события вставкой, а не проверкой

Code: `apps/api/src/intake/process.ts:328-340` · key lines: 337, 340
```ts
  }
  const claimed = await trx
    .insertInto('intake_event')
    .values({
      project_id: source.projectId,
      intake_source_id: source.id,
      kind: 'registration',
      event_id: reg.eventId,
    })
    .onConflict((oc) => oc.columns([...INTAKE_EVENT_KEY]).doNothing())
    .returning('event_id')
    .executeTakeFirst()
  if (!claimed) return repeated(trx, source, reg.eventId)
```
- Что делает: первая транзакция вставляет пару «источник, `event_id`» в `intake_event`. Вторая с тем же `event_id` ждёт её на первичном ключе и после фиксации первой получает «ничего не вставлено» — ответ 200 с теми же id регистрации, контакта и сделки.
- Почему здесь: тикет требует, чтобы два одновременных одинаковых запроса давали одну регистрацию. Таблица `intake_event` хранит `event_id` вечно и без персональных данных, поэтому повтор узнаётся и после окончательного удаления контакта.
- Без него: проверка «есть ли уже» и вставка после неё дают гонку — мутант с такой парой отвечал [201, 500] вместо [200, 201]. На этом же держится безопасное «провести заново».
- Требование: [Done when](issues/06-registration-intake-and-inbound-journal.md#done-when)
- Риски и пробелы test-ов: тест `два одновременных одинаковых запроса …` на настоящем PostgreSQL красный на мутанте.

## PR #42 · 04 — Слияние контактов вместе с конфликтующими сделками

### 5. Строка слияния контактов первой, слияния сделок — до переноса

Code: `apps/api/src/merge/contacts.ts:598-612` · key lines: 604, 606, 611, 612
```ts
async function mergeLocked(
  ctx: MergeContext,
  pair: MergePair,
  dealPairs: readonly MergePair[],
): Promise<MergeResult> {
  const survivorBefore = await snapshot(ctx, pair.survivorId)
  const mergedBefore = await snapshot(ctx, pair.mergedId)
  const record = await insertMergeRecord(ctx, 'contact', pair)
  const deals = dealContext(ctx)
  for (const { survivorId, mergedId } of dealPairs) {
    unwrap(await mergeDeals(deals, survivorId, mergedId, record.id))
  }
  // Перешедшее контакта — после слияний сделок: слитые сделки пар уже скрыты, и перенос сделок
  // (contact-registry.ts, DEALS) не нарушит индекс; участие, которое добавило слияние сделок,
  // учтено.
```
- Что делает: пишет `merge_record` контакта, сливает каждую пару конфликтующих сделок функцией тикета 02 с `parent_id` этой строки и только потом переносит перешедшее контакта.
- Почему здесь: владелец снял запрет — открытые сделки обоих контактов в одной воронке объединяются в том же действии. Роль приложения не может поставить `parent_id` задним числом, поэтому родитель пишется первым. Индекс `deal_one_open_per_contact` (одна открытая сделка контакта в воронке) не отложенный: слитая сделка пары должна быть скрыта до переноса сделок к оставшемуся контакту.
- Без него: перенос дал бы ошибку уникальности 23505 и ответ 500; без `parent_id` откат контакта не нашёл бы свои слияния сделок.
- Требование: [Что сделать](issues/04-merge-contacts-with-conflicting-deals.md#что-сделать)
- Риски и пробелы test-ов: отказ `mergeDeals` внутри цикла возможен только при гонке; он становится исключением и откатывается до точки сохранения. Тест гонки двух одновременных слияний с конфликтующими сделками не написан.

## PR #43 · 05 — Надсмотрщик за дублями и экран «Дублі»

### 6. Задача поиска дублей ставится той же транзакцией, что изменение

Code: `apps/api/src/duplicates/queue.ts:58-86` · key lines: 68, 73, 83
```ts
/**
 * Ставит поиск дублей записей `records` транзакцией `trx` — той же, что их изменила. Повтор
 * записи в списке и задача той же записи, уже поставленная этой транзакцией, новой задачи не дают.
 */
export async function enqueueDuplicateScan(
  trx: Kysely<Database>,
  projectId: string,
  records: readonly { entity: DuplicateScanMessage['entity']; id: string }[],
): Promise<void> {
  const boss = attached.at(-1)
  if (boss === undefined) {
    throw new Error(
      'очередь поиска дублей не подключена: attachDuplicateQueue (duplicates/queue.ts)',
    )
  }
  const { rows } = await sql<{ txid: string }>`select txid_current()::text as txid`.execute(trx)
  const txid = rows[0]?.txid ?? ''
  const seen = new Set<string>()
  for (const { entity, id } of records) {
    const key = `${entity}:${id}`
    if (seen.has(key)) continue
    seen.add(key)
    const message: DuplicateScanMessage = { projectId, entity, id }
    await boss.send(DUPLICATE_SCAN_QUEUE, message, {
      db: fromKysely(trx),
      singletonKey: `${key}:${txid}`,
    })
  }
}
```
- Что делает: задача pg-boss (очередь фоновых задач в PostgreSQL) пишется в базу транзакцией изменения: откат изменения откатывает и задачу. Ключ задачи — запись и номер транзакции, поэтому постановки одной записи в одной транзакции дают одну задачу. Вызовы стоят после каждой регистрации (`intake/process.ts`), при смене телефона или email, при восстановлении контакта и в записи слияния и отката.
- Почему здесь: тикет требует «той же транзакцией, что изменение». Надсмотрщик только находит пары и показывает их на «Дублі»; объединяет человек (ADR 0003, ADR 0005).
- Без него: откаченная правка оставляла бы задачу, а задача, поставленная после фиксации, терялась бы при падении процесса между ними.
- Требование: [Done when](issues/05-duplicate-supervisor-and-screen.md#done-when)
- Риски и пробелы test-ов: смена основного контакта сделки, перенос в другую воронку, закрытие и корзина сделки задачу не ставят — их догоняет ночной проход. Тест «изменение телефона ставит задачу той же транзакцией» красный на мутанте без вызова.

## PR #45 · 12 — Общий код слияния контактов и сделок; порядок блокировок

### 7. Один порядок блокировок: контакт, потом сделка

Code: `apps/api/src/deals/store.ts:241-268` · key lines: 252, 256, 264
```ts
/**
 * Сделки `ids` под блокировкой до конца транзакции, в одном порядке (по id): одновременные
 * слияния и откаты не сцепятся. Без охвата, в том числе слитые и в корзине: проверяет вызывающий.
 *
 * Порядок блокировок (тикет crm-intake/12) — контакт, потом сделка: сначала FOR SHARE основных
 * контактов этих сделок (lockDealContacts), потом сделки. Слияние и откат контактов держат
 * контакты FOR UPDATE и потом пишут в их сделки — путь «сделка, потом контакт» сцепился бы с
 * ними (40P01).
 */
export async function lockDeals(db: Kysely<Database>, ids: readonly string[]): Promise<DealRow[]> {
  if (ids.length === 0) return []
  const shared = await lockDealContacts(db, ids)
  const rows = await selectDeals(db)
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forUpdate()
    .execute()
  // Основной контакт сменился, пока ждали контакты (сделки перенесло слияние контактов): его
  // блокировка — уже после сделки. shortcut: порядок здесь не соблюдён. Взаимоблокировку с ещё
  // одним слиянием этого контакта слияние и откат превращают в 409 MERGE_RETRY
  // (merge/store.ts, deadlockRefusal); окончательное удаление сделки (deals/deals.ts, purgeDeal)
  // и фоновая очистка корзины (trash/purgers.ts) не обёрнуты — там это 500 или повтор задачи.
  // Переделать, если такие отказы станут заметны в журнале.
  await shareContacts(
    db,
    rows.map((row) => row.primary_contact_id).filter((id) => !shared.includes(id)),
  )
  return rows
```
- Что делает: перед сделками блокирует их основные контакты (`FOR SHARE`), потом сами сделки в порядке id. Редкий случай, когда основной контакт сменился во время ожидания, оставлен: слияние и откат ловят взаимоблокировку (код PostgreSQL 40P01) функцией `deadlockRefusal` и отвечают 409 `MERGE_RETRY` вместо 500.
- Почему здесь: слияние контактов (тикеты 01 и 04) блокировало контакт, потом сделки, а слияние сделок (тикет 02), правка заметки и добавление участника — сделку, потом контакт. Одновременно это давало взаимоблокировку и ответ 500. Тикет 12 пришёл из расширенных проверок PR #39 и PR #40; заодно он свёл копии кода слияния контактов и сделок в общие функции `merge/store.ts`, `merge/registry.ts` и `components/merge/`.
- Без него: слияние контактов одновременно с правкой заметки или откатом слияния сделок того же человека падало бы с 500.
- Требование: [Что сделать](issues/12-merge-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: четыре теста `apps/api/src/merge/lock-order.test.ts` на настоящей базе, включая «взаимоблокировка, которую порядок не покрыл, — 409 MERGE_RETRY без изменений». Окончательное удаление сделки и фоновая очистка корзины не обёрнуты: в том же редком случае там 500 или повтор задачи. Своей истории у PR нет: глава собрана из диффа.

## PR #46 · 08 — Просмотры вебинара

### 8. Просмотр находит контакт, потом его последнюю регистрацию на этот вебинар

Code: `apps/api/src/intake/webinar.ts:115-136` · key lines: 121, 130, 133
```ts
async function findRegistration(trx: Kysely<Database>, view: ParsedWebinarView) {
  const keys = {
    phones: view.phone === null ? [] : [view.phone],
    emails: view.email === null ? [] : [view.email],
  }
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const match = await findContactMatch(trx, keys)
    if (match === null) return null
    // Слияние и корзина ключей не блокируют: найденный мог уйти до блокировки строки.
    const live = await trx
      .selectFrom('contact')
      .select('id')
      .where('id', '=', match.contactId)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!live) continue
    return (await lockLatestRegistration(trx, live.id, view.webinar)) ?? null
  }
  throw new Error('контакт просмотра не найден: найденный каждый раз уходил до блокировки')
}
```
- Что делает: ищет контакт по телефону, затем по email, блокирует его `FOR SHARE` и берёт его последнюю регистрацию с тем же `webinar` под `FOR UPDATE`. Нет регистрации — запрос пишется в журнал входящих с итогом «без регистрации», контакт не создаётся.
- Почему здесь: владелец решил, что просмотр ничего не создаёт, а дополняет существующую регистрацию, и последние значения заменяют прежние. Порядок «контакт, потом его регистрации» повторяет порядок блокировок тикета 12.
- Без него: слияние, которое между поиском и блокировкой переносит регистрации контакта, увело бы регистрацию из-под запроса, и просмотр ответил бы `matched: false`, хотя регистрация есть.
- Требование: [Что сделать](issues/08-webinar-views.md#что-сделать)
- Риски и пробелы test-ов: одновременное слияние тестом не покрыто. Покрыты: последняя регистрация на этот вебинар, а не на другой; поиск по email; ключ проекта A не находит контакт проекта B.

## PR #48 · 09 — Регистрации в карточках и в API

### 9. Регистрация видна тому, кто видит её сделку

Code: `apps/api/src/registrations/registrations.ts:75-88` · key lines: 84, 85, 86
```ts
function selectVisible({ db, dealScope, viewer }: Reader) {
  return db
    .selectFrom('registration as r')
    .innerJoin('intake_source as s', 's.id', 'r.intake_source_id')
    .leftJoin('deal as d', 'd.id', 'r.deal_id')
    .selectAll('r')
    .select(['s.name as source_name', 'd.title as deal_title'])
    .select(isoMicros('r.created_at').as('cursor_at'))
    .where(
      sql<SqlBool>`case when r.deal_id is null then ${dealScope === 'all' ? sql`true` : sql`false`}
        else d.deleted_at is null and d.merged_into_id is null
          and ${dealInScope(sql.ref('d.owner_id'), dealScope, viewer)} end`,
    )
}
```
- Что делает: одно условие видимости на все три запроса чтения (регистрация по id, список сделки, список контакта). Сделка регистрации должна быть не в корзине, не слита и в охвате чтения сделок пользователя или ключа API. Регистрация без сделки видна только с охватом «все».
- Почему здесь: тикет: регистрация видна тому, кто видит её сделку, иначе 404. Регистрации пишет приём (тикет 06), а просмотр вебинара (тикет 08) дописывает в них свои столбцы — их и показывают карточки.
- Без него: менеджер с охватом «свои» прочитал бы по id регистрацию чужой сделки вместе с телефоном и email.
- Требование: [Что сделать](issues/09-registrations-in-cards-and-api.md#что-сделать)
- Риски и пробелы test-ов: тесты охвата «свои», регистрации без сделки и сделки в корзине; мутант с условием корзины и слияния, заменённым на `true`, красный.

## PR #47 · 07 — Экран «Налаштування → Джерела» и журнал входящих источника

### 10. Ключ источника живёт только в состоянии окна

Code: `apps/web/src/routes/settings/intake-sources/intake-sources-page.tsx:134-155` · key lines: 141, 144, 149
```tsx
  const confirmAction = async () => {
    if (!confirm) return
    const { action, source } = confirm
    setConfirm(null)
    setNotice(null)
    try {
      if (action === 'reissue') {
        const result = (await change.mutateAsync(() =>
          api.reissueKey(projectId, source.id),
        )) as IntakeSourceWithKey
        setIssued({ ...result, rotated: true })
        change.reset()
        return
      }
      await change.mutateAsync(() =>
        action === 'disable' ? api.disable(projectId, source.id) : api.enable(projectId, source.id),
      )
      setNotice({ kind: 'status', text: t(`done.${action}`, { name: source.name }) })
    } catch (error) {
      setNotice({ kind: 'alert', text: errorText(error) })
    }
  }
```
- Что делает: смена ключа уходит в API только после подтверждения. Новый ключ кладётся в состояние окна `issued`, а `change.reset()` сразу убирает ответ из кэша мутаций TanStack Query. После закрытия окна ключа на странице нет: в списке остаются только первые 12 символов.
- Почему здесь: API тикета 03 показывает ключ один раз, и экран должен держать это обещание — окно с кнопкой «скопіювати» и текстом «більше не буде показано».
- Без него: ключ остался бы на странице после закрытия окна или в кэше мутаций, где его видно, например, в React DevTools (замечание проверки PR #47).
- Требование: [Что сделать](issues/07-sources-settings-screen.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют `document.body.innerHTML` без ключа после закрытия окна и кэш мутаций; мутант без `reset()` красный.

## PR #49 · 10 — Тестовые данные: источники, регистрации, журнал и готовые дубли

### 11. Слияния seed — функцией слияния приложения, старые сдвигаются в прошлое

Code: `apps/api/src/seed/intake-store.ts:327-356` · key lines: 329, 348, 355
```ts
  if (mergeId === null) {
    const result = await withProject(appDb, pid, async (trx) =>
      mergeContacts(await adminMergeContext(trx, pid, adminId), found.survivorId, {
        mergedId: found.mergedId,
        keepDealIds: [],
      }),
    )
    if (!result.ok) throw new Error(`слияние ${merge.key}: отказ ${result.code}`)
    mergeId = result.value.merge.id
  }
  const id = mergeId
  await serviceDb.transaction().execute(async (trx) => {
    if (merge.ageDays > 0) {
      // Старое слияние: время слияния и срок отката — в прошлом, вместе с вложенными слияниями
      // сделок и отметкой скрытых записей.
      const shift = sql`make_interval(days => ${merge.ageDays})`
      await sql`
        update deal set merged_at = merged_at - ${shift}
        where id in (select merged_id from merge_record where parent_id = ${id})
      `.execute(trx)
      await sql`
        update merge_record set merged_at = merged_at - ${shift}, undo_until = undo_until - ${shift}
        where id = ${id} or parent_id = ${id}
      `.execute(trx)
      await sql`
        update contact set merged_at = merged_at - ${shift} where id = ${found.mergedId}
      `.execute(trx)
    }
    await link(trx, pid, 'merge_record', [{ id, key: merge.key }])
  })
```
- Что делает: `pnpm seed` сливает пары плана функцией `mergeContacts` тикетов 01 и 04 от имени администратора; пара с открытыми сделками в одной воронке даёт вложенное слияние сделок. Старое слияние сдвигается в прошлое вместе с вложенными, и его откат уже недоступен.
- Почему здесь: тикет просит свежие слияния, слияния старше 30 дней и одно с вложенным слиянием сделок, по возможности через функции приложения. Регистрации и журнал seed так же идут через функции приёма тикета 06, а готовые дубли — по правилам тикета 05.
- Без него: владельцу и автотесту приёмки (тикет 11) не на чем было бы проверить откат и экран «Дублі» на чистой базе.
- Требование: [Что сделать](issues/10-seed-sources-registrations-duplicates.md#что-сделать)
- Риски и пробелы test-ов: сдвиг времени не пишет историю изменений — в истории контакта слияние остаётся сегодняшним. Обрыв seed посреди порции фоновых задач и seed одновременно с живым API тестами не покрыты.

## PR #52 · 11 — Приёмка: регистрация, повтор, просмотр, слияние с откатом и объединение с экрана «Дублі»

### 12. Откат: оба контакта и обе сделки вернулись, заметка — у оставшегося

Code: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:782-806` · key lines: 788, 794, 801
```ts
      noteAfterMerge = await addNote(contactC, "Додано після об'єднання (тест).")
      const undone = await json<UndoResult>(await admin.api('POST', `/v1/merges/${mergeCD}/undo`))
      expect(undone.merge).toMatchObject({ id: mergeCD, undoneAt: expect.any(String) })

      expect(await contactRow(contactD)).toMatchObject({ merged_into_id: null, deleted_at: null })
      expect(await dealRow(dealD)).toMatchObject({
        merged_into_id: null,
        status: 'open',
        primary_contact_id: contactD,
      })
      expect(await openDealsOf(contactC)).toEqual([dealC])
      expect(await openDealsOf(contactD)).toEqual([dealD])
      expect((await admin.api('GET', `/v1/contacts/${contactD}`)).status).toBe(200)
      expect((await admin.api('GET', `/v1/deals/${dealD}`)).status).toBe(200)
      const note = await h.owner
        .selectFrom('note')
        .select('contact_id')
        .where('id', '=', noteAfterMerge)
        .executeTakeFirstOrThrow()
      expect(note.contact_id).toBe(contactC)
      expect(
        await eventsWith('deal.unmerged', { deal_id: dealC, merged_deal_id: dealD }),
      ).toHaveLength(1)
      expect(
        await eventsWith('contact.unmerged', { contact_id: contactC, merged_contact_id: contactD }),
```
- Что делает: после слияния контактов с конфликтующими сделками тест добавляет заметку оставшемуся и откатывает слияние. Затем проверяет, что второй контакт и его сделка снова видны, у каждого контакта ровно одна открытая сделка, заметка осталась у оставшегося, а события `deal.unmerged` и `contact.unmerged` записаны.
- Почему здесь: это шаг 7 сценария приёмки владельцем из `spec.md`; весь сценарий идёт одним автотестом на настоящем API, обработчике фоновых задач и данных `pnpm seed`, а экраны — проектом Playwright `crm-intake` в `pnpm e2e` и CI.
- Без него: откат слияния контактов, который забывает вложенное слияние сделок (тикеты 04 и 12), оставил бы сделку второго контакта скрытой, и ни один тест эпика целиком этого бы не заметил.
- Требование: [Done when](issues/11-acceptance-e2e.md#done-when)
- Риски и пробелы test-ов: отказы отката (409) здесь не проверяются — это тесты тикетов 01, 02 и 04. Мутант без отката вложенных слияний сделок делает этот шаг красным.

## 13. Стыки между Ticket-ами

Тикеты эпика передают друг другу таблицы, функции и правила. Ключ источника (тикет 03) открывает приём (06) и просмотры (08). Общие таблицы слияния (02) несут слияние контактов (01), его вложенные слияния сделок (04) и экран «Дублі» (05). Тикет 12 появился из долгов расширенных проверок 01 и 02 и задал порядок блокировок, которому следует просмотр вебинара (08). Тестовые данные (10) собраны функциями приложения, и на них стоит приёмка (11). Одна передача не доделана: описание поля `phoneRaw` в API регистраций.

- 03 → 06: функция `intake_source_by_key_hash` и проверка ключа источника — проект, источник и воронка запроса приёма; автор-источник в истории изменений · done: yes
- 03 → 07: API источников с ключом, который показывается один раз, — экран «Джерела» с окном ключа · done: yes
- 02 → 01: общие таблицы `merge_record` и `merge_moved_item` и откат в миграции 0026 — слияние контактов перебазировалось на них · done: yes
- 02 → 04: функция `mergeDeals` с родительским слиянием (`parent_id`) — вложенные слияния конфликтующих сделок · done: yes
- 01 → 04: слияние и откат контактов, отказ `MERGE_DEAL_CONFLICT` заменён объединением сделок в том же действии · done: yes
- 04 → 05: блок пар конфликтующих сделок и `swapDealPair` окна слияния — окно «Об'єднати» экрана «Дублі» · done: yes
- 06 → 05: постановка поиска дублей после каждой регистрации в `intake/process.ts` · done: yes
- 01 → 12: копии кода слияния и порядок блокировок «контакт, потом сделка» из расширенной проверки PR #39 · done: yes
- 02 → 12: копии кода слияния сделок и взаимоблокировка «откат слияния сделок — окончательное удаление сделки» из расширенной проверки PR #40 · done: yes
- 12 → 08: порядок блокировок «контакт, потом его регистрации» для поиска регистрации просмотра · done: yes
- 06 → 08: таблица `intake_event` со столбцом `kind`, журнал входящих и «провести заново» — второй канал, просмотры вебинара · done: yes
- 06 → 07: журнал входящих и запрос «провести заново» — экран журнала источника и кнопка администратора · done: yes
- 08 → 07: итог «без регистрации» (`unmatched`) и канал «Перегляд вебінару» — подписи в журнале источника · done: yes
- 06 → 09: таблица `registration` — блок «Реєстрації» в карточках и запросы `/api/v1/registrations` · done: yes
- 08 → 09: столбцы просмотра (`view_started_at`, `view_finished_at`, `view_minutes`) — показ просмотра в регистрации · done: yes
- 06 → 09: поле `phoneRaw` — присланный телефон · done: no — описание OpenAPI тикета 09 говорит «как прислан, если не разобран», а приём тикета 06 хранит присланную запись всегда; расхождение записано в «Результате» тикета 11, не исправлено
- 05 → 10: правила дублей и задачи поиска — готовые дубли каждого правила в `pnpm seed` · done: yes
- 04 → 10: экспорт `mergeContacts` — свежие, старые и вложенные слияния seed · done: yes
- 10 → 11: данные `pnpm seed` с готовой группой дублей — шаги «Дублі» и откат сценария приёмки · done: yes

## Итог

CRM принимает регистрации и просмотры вебинара по ключу источника, обрабатывает их в том же запросе и узнаёт повтор по `event_id`. Каждый входящий запрос лежит в журнале 30 дней, и его можно провести заново без дублей. Контакты и сделки объединяются руками, в том числе вместе с конфликтующими сделками, и откатываются 30 дней. Надсмотрщик находит дубли и показывает их на «Дублі», но сам ничего не объединяет. Регистрации видны в карточках и ключу API. Главные решения: ключ хранится только отпечатком, проект узнаётся функцией `SECURITY DEFINER`; повтор ловит вставка в `intake_event`, а не проверка; скрытие вместо удаления и запись перешедшего для отката; один порядок блокировок «контакт, потом сделка» и 409 `MERGE_RETRY` на остаток. Остались долги: описание `phoneRaw` в OpenAPI; события о просмотре вебинара нет (открытый вопрос спецификации); окончательное удаление сделки и фоновая очистка корзины при редкой взаимоблокировке отвечают 500; в доказательствах тикета 11 три строки ссылаются на коммит `c84070b`, которого после rebase нет в ветке.

## Проверка

Эпик целиком проверяет тикет 11. Автотест `apps/api/src/acceptance/crm-intake.acceptance.test.ts` проходит сценарий приёмки владельцем на настоящем API и данных `pnpm seed` — exit 0, 11 шагов. Два мутанта красные: без возврата повтора `event_id` и без отката вложенных слияний сделок. `pnpm e2e` — exit 0, 26 тестов, из них 5 проекта `crm-intake`. Проверка PR #52 — `VERIFIED`, глубина low. Сам проверяющий `pnpm e2e` на голове `ac72ccf` не перезапускал и опирается на лог CI-запуска (26 passed, 5 `crm-intake`). Каждый PR эпика до слияния прошёл `pnpm verify` и `gate fast` с exit 0. Ручную приёмку владельцем на данных `pnpm seed` эта история не фиксирует.

## Проверить себя

1. Почему повтор регистрации узнаётся по вставке в `intake_event`, а не по поиску существующей регистрации?
   - Ответ: два одновременных запроса оба не нашли бы регистрацию и создали бы две. Вставка с `on conflict do nothing` заставляет вторую транзакцию ждать первую на первичном ключе; к тому же `intake_event` живёт вечно, а регистрация уходит вместе с контактом при окончательном удалении.
   - Строки: `apps/api/src/intake/process.ts:329-340`
2. Почему при слиянии контактов с конфликтующими сделками строка `merge_record` контакта пишется до слияний сделок?
   - Ответ: слияния сделок ссылаются на неё через `parent_id`, а роль приложения не может проставить его задним числом. По `parent_id` откат контакта находит и откатывает свои слияния сделок — это и проверяет шаг отката в приёмке.
   - Строки: `apps/api/src/merge/contacts.ts:605-608`, `apps/api/src/acceptance/crm-intake.acceptance.test.ts:786-793`
3. Где порядок «контакт, потом сделка» всё же нарушается и что тогда видит пользователь?
   - Ответ: если основной контакт сделки сменился, пока `lockDeals` ждал блокировку. Слияние и откат ловят взаимоблокировку и отвечают 409 `MERGE_RETRY`; окончательное удаление сделки и фоновая очистка корзины не обёрнуты — там 500 или повтор задачи.
   - Строки: `apps/api/src/deals/store.ts:258-267`
