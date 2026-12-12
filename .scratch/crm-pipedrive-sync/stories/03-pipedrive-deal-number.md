# Code story — crm-pipedrive-sync 03: Номер Pipedrive в карточке и поиске; сделка, контакт и организация по `pipedrive_id` через API

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 03 · PR: - · Language: ru

## 1. Что было не так

После переноса из Pipedrive у сделки, контакта и организации CRM есть внешняя ссылка `external_link` с номером Pipedrive, но API её не отдавал и по ней не искал. Наши сервисы хранят числовые id сделок и персон Pipedrive и не могли найти по ним запись. Менеджер не видел номер сделки Pipedrive в карточке и не мог найти сделку по номеру в быстром поиске.
- Требование: [Что сделать](../issues/03-pipedrive-deal-number.md#что-сделать)

## 2. Отбор по номеру — подзапрос по ссылке под RLS

Code: `apps/api/src/contacts/contacts.ts:381-388` · key lines: 383, 384, 385, 386
```ts
export function pipedriveLinked(entity: PipedriveEntity, pipedriveId: number) {
  return sql<string>`(
    select entity_id::uuid from external_link
    where entity_type = ${entity}
      and source = ${PIPEDRIVE_SOURCE}
      and external_id = ${String(pipedriveId)}
  )`
}
```

- Что делает: даёт подзапрос id записи `entity` со ссылкой Pipedrive `pipedriveId`. Его ставят в `where('id', 'in', …)` список сделок, поиск контакта, список организаций и быстрый поиск. Номер сравнивается строкой в десятичной записи.
- Почему здесь: тикет говорит, что id Pipedrive — внешняя ссылка, отдельного столбца нет; spec («Модель данных») — «Отдельных столбцов `pipedrive_id` нет». Таблица `external_link` под row-level security (ADR 0001), поэтому ссылка другого проекта не видна. Место — `contacts/contacts.ts`: сделки и организации уже берут общее из `contacts/*`; ранняя проверка это решение приняла.
- Без него: отбора по номеру нет, а условие на проект пришлось бы писать вручную в каждом маршруте.
- Требование: [Что сделать, п. 2](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: изоляция держится только на политике RLS, явного `project_id` в подзапросе нет. Тест «ключ проекта B находит только свои записи с тем же номером» это проверяет. Ссылка, записанная с нулями впереди («012345»), отбором не найдётся.

## 3. Номер в ответе: одним запросом на страницу, правило для двух ссылок

Code: `apps/api/src/contacts/contacts.ts:400-425` · key lines: 410, 411, 412, 413, 414, 415, 416, 417, 420, 421, 422
```ts
export async function pipedriveIds(
  db: Kysely<Database>,
  entity: PipedriveEntity,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const byRecord = new Map<string, number>()
  if (ids.length === 0) return byRecord
  // shortcut: индекса external_link по entity_id нет, и запрос читает ссылки проекта подряд,
  // нужен индекс (project_id, entity_type, source, entity_id), как только первичная загрузка
  // Pipedrive (тикет crm-pipedrive-sync/15) наполнит external_link.
  const rows = await db
    .selectFrom('external_link')
    .select(['entity_id', 'external_id'])
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', 'in', [...ids])
    .orderBy('created_at')
    .orderBy(sql`length(external_id)`)
    .orderBy('external_id')
    .execute()
  for (const row of rows) {
    if (byRecord.has(row.entity_id)) continue
    const id = pipedriveNumber(row.external_id)
    if (id !== null) byRecord.set(row.entity_id, id)
  }
  return byRecord
```

- Что делает: по id записей страницы читает их ссылки Pipedrive одним запросом и отдаёт `Map` «id записи → номер». Если у записи несколько ссылок, берёт первую в порядке «время создания ссылки, затем номер». Ссылку, которая не похожа на номер, пропускает.
- Почему здесь: тикет требует «загрузка — одним запросом на страницу». Ссылок бывает две: по spec («Конфликты», «Объединение в Pipedrive») ссылка проигравшей записи переводится на победителя. Ранняя проверка попросила детерминированное правило. Признака «ссылка переведена» в `external_link` нет, поэтому правило — самая ранняя ссылка, при равенстве — меньший номер. Вызывают её `dealViews` (`deals/store.ts`), `listDealsPage` (`deals/board.ts`), `contactViews` и `views` организаций.
- Без него: `pipedriveId` всегда `null`; при двух ссылках номер в ответе выбирался бы случайно.
- Требование: [Что сделать, п. 1](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: правило не обязательно даёт собственный номер победителя: если победителя завели в CRM позже проигравшей, в ответе будет номер проигравшей. Индекса `external_link` по `entity_id` нет: запрос читает ссылки проекта без индекса (`shortcut:` в коде). Нужна миграция до первичной загрузки, вопрос — в отчёте.

## 4. `pipedrive_id` у сделок: общий разбор фильтров

Code: `apps/api/src/deals/board.ts:323-336` · key lines: 325, 326, 327, 333, 336
```ts
  // Сделка по id Pipedrive (тикет crm-pipedrive-sync/03): номер ищет одну сделку, какой бы она
  // ни была, поэтому без `status` и `archived` — любой статус, в архиве и нет.
  const pipedriveId = readPipedriveId(c.req.query('pipedrive_id'))
  if (pipedriveId === null) return invalid('pipedrive_id')
  const byPipedrive = pipedriveId !== undefined
  const rawStatus = c.req.query('status')
  // Умолчание: ключ API (actorId null) — any, сессия — open (комментарий в начале файла).
  const explicitStatus = oneOf(
    STATUS_FILTERS,
    rawStatus,
    byPipedrive || ctx.actorId === null ? 'any' : 'open',
  )
  if (explicitStatus === undefined) return invalid('status')
  const archived = oneOf(ARCHIVED_FILTERS, c.req.query('archived'), byPipedrive ? 'any' : 'false')
```

- Что делает: читает `pipedrive_id`. Не число, ноль и больше 2^53 − 1 дают `400 INVALID_DEAL` с `path: pipedrive_id`. С номером умолчания статуса и архива — `any`, а переданные `status` и `archived` действуют. Условие на сделку добавляет `dealsWhere` (`board.ts:416-418`), поэтому охват роли, корзина и слитые сделки работают как у остального списка.
- Почему здесь: тикет называет `readFilters` в `board.ts`. Умолчание `any` — решение (б) ранней проверки: номер ищет одну сделку, какой бы она ни была. `readFilters` общий для списка, счётчика, канбана, итогов и выгрузки. Ранняя проверка попросила описать параметр там, где он принимается: в OpenAPI он есть у `GET /v1/deals` и `GET /v1/deals/count` (`CountQuerySchema` построен из той же схемы), а описание счётчика его называет.
- Без него: параметр игнорировался бы, и ключ получал бы весь список сделок в своём охвате.
- Требование: [Что сделать, п. 2](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: канбан, итоги и выгрузка принимают параметр, но отдельных тестов на них нет. Тесты есть у списка и счётчика.

## 5. Контакт по номеру — как поиск по телефону

Code: `apps/api/src/contacts/contacts.ts:1125-1134` · key lines: 1128, 1129, 1130, 1131, 1133
```ts
      const rawPipedriveId = c.req.query('pipedrive_id')
      if (rawPipedriveId !== undefined) {
        const pipedriveId = readPipedriveId(rawPipedriveId)
        const alone =
          phone === undefined && email === undefined && c.req.query('filter_id') === undefined
        if (!alone || pipedriveId == null) {
          return respond(c, refuse(400, 'INVALID_CONTACT', { path: 'pipedrive_id' }))
        }
        return respond(c, await searchContacts(ctx, undefined, undefined, pipedriveId))
      }
```

- Что делает: `pipedrive_id` вместе с `phone`, `email` или `filter_id` — `400 INVALID_CONTACT` с `path: pipedrive_id`. Иначе контакт ищется прежним `searchContacts` с условием по ссылке. Контакт вне охвата роли попадает в `outOfScope` без своих данных. Организации устроены так же (`organizations.ts:438-448`), только без охвата: у организаций его нет.
- Почему здесь: тикет — «третий способ рядом с `phone`/`email`/`filter_id`, вместе с ними — `400`; контакт вне охвата — `outOfScope`, как при поиске по телефону». Поиск по телефону уже отделяет видимые совпадения от «чужого клиента», и этот путь переиспользован.
- Без него: ключ без `phone` и `email` получал `400`, и найти контакт по id персоны Pipedrive было нельзя.
- Требование: [Что сделать, п. 2](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: `managerName` в `outOfScope` проверен только со значением `null` (у контакта нет открытой сделки). Вариант с менеджером покрывает тест поиска по телефону того же пути.

## 6. Быстрый поиск: номер первым, название — теми же цифрами

Code: `apps/api/src/search/search.ts:136-160` · key lines: 138, 139, 141, 147, 153
```ts
export function dealsQuery(db: Kysely<Database>, query: SearchQuery, scope: Scope, viewer: Viewer) {
  // Номер Pipedrive из одних цифр — запрос вида «телефон»: название ищется теми же цифрами.
  if (query.kind !== 'text' && query.pipedriveId === null) return null
  const pattern = query.kind === 'text' ? query.pattern : likePattern(query.q)
  const titled = candidates('deal_search', textMatch(query.q, pattern))
  const linked = query.pipedriveId === null ? null : pipedriveLinked('deal', query.pipedriveId)
  // Кандидаты по названию и по номеру — одним подзапросом (UNION): условие на id то же, что без
  // номера.
  let ordered = db
    .selectFrom('deal')
    .select(['id', 'title', 'status', 'archived_at'])
    .where('id', 'in', linked === null ? titled : sql<string>`(${titled} union ${linked})`)
    .where('deleted_at', 'is', null)
    // Слитая сделка скрыта (тикет crm-intake/02).
    .where('merged_into_id', 'is', null)
    .where(dealInScope(sql.ref('deal.owner_id'), scope, viewer))
  // Сделка по номеру Pipedrive — первой.
  if (linked !== null) ordered = ordered.orderBy(sql`deal.id in ${linked}`, 'desc')
  return ordered
    .orderBy(sql`word_similarity(${query.q}, title)`, 'desc')
    .orderBy('title')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

```

- Что делает: `parseQuery` (`search.ts:103-107`) распознаёт номер — только цифры или «#» и цифры. Для такого запроса сделки ищутся по названию теми же цифрами и по ссылке Pipedrive. Сделка по ссылке встаёт первой. Охват, корзина и слитые сделки — те же условия, что у поиска по названию.
- Почему здесь: тикет называет `parseQuery` и `dealsQuery`. Раньше запрос из цифр считался телефоном, и группа сделок для него была пустой. Тикет требует, чтобы «название из цифр по-прежнему ищется текстом», и ранняя проверка приняла поиск сделок по запросу из цифр (решение (в)). Контакт по цифрам ищется как телефон, как раньше.
- Без него: «12345» не находит сделку ни по номеру, ни по названию «Група 12345».
- Требование: [Что сделать, п. 3](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: план запроса с UNION проверяли только тестами результата: проверки плана для сделок, как у 10 000 контактов, нет.

## 7. Строка в карточке

Code: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:279-284` · key lines: 280, 282
```tsx
      {/* Номер сделки в Pipedrive (тикет crm-pipedrive-sync/03): только если он есть. */}
      {typeof deal.data.pipedriveId === 'number' && (
        <p className="deal-card__row3">
          {t('pipedriveNumber', { number: String(deal.data.pipedriveId) })}
        </p>
      )}
```

- Что делает: под шапкой карточки показывает «Pipedrive: № 12345», если у сделки есть номер; без номера строки нет. Текст — ключ `pipedriveNumber` в `locales/uk` и `locales/ru`.
- Почему здесь: тикет называет `deal-card-page.tsx`. Тип `DealCard` с полем `pipedriveId` лежит в `deal-card-api.ts`, а подставная сделка — в `fake-deal-card-api.ts`. Этих файлов нет в списке тикета (там `deals-api.ts` канбана), отчёт об этом говорит. Проверка `typeof … === 'number'`, а не `!== null`, чтобы ответ без поля не показал «№ undefined».
- Без него: номер есть в API, но менеджер его не видит.
- Требование: [Что сделать, п. 4](../issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: вид строки (отступы, место под шапкой) не проверен снимком экрана, только текстом.

## 8. Что сознательно не меняли

- Миграции нет: номер берётся из существующей `external_link`, индекс по `entity_id` — вопрос оркестратору.
- `deals-api.ts` и `fake-deals-api.ts` канбана не трогали: `BoardDeal` канбана в клиенте номер не показывает.
- Поиск контактов и организаций в быстром поиске по номеру Pipedrive не делали: тикет говорит только о сделке.

## 9. Как проверено

- До реализации новые тесты были красными: коммит ранней проверки 8462456d, 16 упавших тестов.
- `pnpm vitest run apps/api/src/deals/ apps/api/src/contacts/ apps/api/src/search/ apps/web/src/routes/deals/$dealId/` — exit 0, 449 тестов.
- `gate fast` — exit 0 (lint и typecheck).
- Восемь мутантов (проверка 2^53, «вместе с phone — 400» у контактов и организаций, умолчание статуса, условие в `dealsWhere`, порядок по времени создания, «номер первым», «#» в номере) — каждый роняет тест.

## Проверить себя

1. Почему номер ищет сделку любого статуса и в архиве, хотя список по умолчанию отдаёт только не архивные?
   - Ответ: номер указывает на одну конкретную сделку; сервису, который хранит id Pipedrive, нужна именно она, в каком бы состоянии она ни была. Переданные `status` и `archived` по-прежнему действуют.
   - Строки: `apps/api/src/deals/board.ts:323-336`
2. Что увидит ответ, если у сделки две ссылки Pipedrive, и почему именно это?
   - Ответ: номер самой ранней по времени создания ссылки, при равенстве — меньший. Признака «ссылка переведена при объединении» нет, а правило должно давать один и тот же номер при каждом запросе.
   - Строки: `apps/api/src/contacts/contacts.ts:410-422`
3. Что не даёт ключу проекта A найти запись проекта B с тем же номером?
   - Ответ: политика row-level security на `external_link` и на самих таблицах: подзапрос видит только ссылки проекта транзакции, явного `project_id` в нём нет.
   - Строки: `apps/api/src/contacts/contacts.ts:381-388`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> Act on: ничего.
>
> Consider:
> - `apps/api/src/contacts/contacts.ts:415` — [low] если у записи две ссылки на Pipedrive, побеждает самая ранняя по `created_at`. Если `relink` (тикет 02) не обновляет `created_at`, после объединения записей в Pipedrive карточка покажет номер проигравшей записи. Поиск по обоим номерам находит победителя (`apps/api/src/deals/pipedrive-id.test.ts:355`). Правило нужно закрепить в тикете 02: `relink` ставит `created_at = now()` или признак «перенесена».
>
> Noted:
> - `apps/api/src/contacts/contacts.ts:420` — индекса по `entity_id` нет; его добавляет миграция 0059 тикета 02.
> - `apps/api/src/search/search.ts:137` — запрос из одних цифр теперь ищет сделки и по названию; это заявлено в тикете и в Code story.
> - `apps/api/src/deals/board.ts:323-336` — фильтр `pipedrive_id` работает в счётчике, канбане, итогах и выгрузке; охват роли сохраняется.
> - Ограничения спецификации выполнены: номер хранится только в `external_link` с `source='pipedrive'`, токена в диффе нет, изоляция проектов покрыта тестами.
>
> Проверено: vitest по 3 файлам (130 тестов) exit 0, `pnpm lint` exit 0, `pnpm typecheck` exit 0, story-check exit 0, CI 49025540322 success на `93b52043`.
> Не удалось проверить: мутанты не запускались; как `relink` из тикета 02 обращается с `created_at`.
>
> Review depth: low
> Review tokens: 83372
>
> Could not verify: мутанты не запускались; как relink из тикета 02 обращается с created_at

Code: `apps/api/src/contacts/contacts.ts:415-415` · key lines: 415

```ts
    .where('entity_id', 'in', [...ids])
```

Code: `apps/api/src/deals/pipedrive-id.test.ts:355-355` · key lines: 355

```ts
  describe('две ссылки у одной записи (объединение в Pipedrive)', () => {
```

Code: `apps/api/src/contacts/contacts.ts:420-420` · key lines: 420

```ts
  for (const row of rows) {
```

Code: `apps/api/src/search/search.ts:137-137` · key lines: 137

```ts
  // Номер Pipedrive из одних цифр — запрос вида «телефон»: название ищется теми же цифрами.
```

Code: `apps/api/src/deals/board.ts:323-336` · key lines: 323

```ts
  // Сделка по id Pipedrive (тикет crm-pipedrive-sync/03): номер ищет одну сделку, какой бы она
  // ни была, поэтому без `status` и `archived` — любой статус, в архиве и нет.
  const pipedriveId = readPipedriveId(c.req.query('pipedrive_id'))
  if (pipedriveId === null) return invalid('pipedrive_id')
  const byPipedrive = pipedriveId !== undefined
  const rawStatus = c.req.query('status')
  // Умолчание: ключ API (actorId null) — any, сессия — open (комментарий в начале файла).
  const explicitStatus = oneOf(
    STATUS_FILTERS,
    rawStatus,
    byPipedrive || ctx.actorId === null ? 'any' : 'open',
  )
  if (explicitStatus === undefined) return invalid('status')
  const archived = oneOf(ARCHIVED_FILTERS, c.req.query('archived'), byPipedrive ? 'any' : 'false')
```
