# Code story — crm-deals 31: Все поля в окне новой сделки, поиск клиента по телефону и email

Kind: pr · Epic: crm-deals · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

В окне новой сделки не было email, второго телефона, товаров и необязательных своих полей: их дописывали потом в карточке. Сделка с товарами создавалась несколькими запросами. В окне слияния сделка не находилась по имени клиента, а на экране «Дублі» поиска не было совсем.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)

## 2. Строки товаров пишутся вместе со сделкой

Code: `apps/api/src/deals/lines.ts:227-234` · key lines: 232, 233
```ts
export async function insertNewLines(
  ctx: DealContext,
  deal: { id: string; currency: DealCurrency },
  lines: readonly NewLine[],
): Promise<Result<null>> {
  const refused = await insertLines(ctx, deal, lines)
  return refused === null ? ok(null) : refuseLine(refused.index, refused.refusal)
}
```
- Что делает: вставляет все строки новой сделки одним запросом. Негодная строка — отказ всему созданию, и он называет номер строки и поле: `products.1.discount`.
- Почему здесь: пункт 2 тикета. Проверки строки общие с добавлением товара в готовую сделку, поэтому правила одни. Создание сделки вызывает функцию внутри своей транзакции.
- Без него: при ошибке в третьем товаре остались бы сделка, клиент и два товара, а повтор создал бы их ещё раз.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)
- Риски и пробелы test-ов: на полный откат, номер строки, порядок строк и повтор с тем же `Idempotency-Key` есть test-ы. Предел — 100 строк за раз; тело запроса на них поднято до 3 МБ (`MAX_NEW_DEAL_BODY_BYTES`), test шлёт 100 строк с самыми длинными примечаниями.

## 3. Сделка находится по имени клиента, если клиент виден

Code: `apps/api/src/search/search.ts:224-266` · key lines: 237, 244, 261
```ts
export function dealsByNameQuery(
  db: Kysely<Database>,
  query: SearchQuery & { kind: 'text' },
  scopes: { deals: Scope; contacts: Scope | null },
  viewer: Viewer,
  matches: TextMatches = 'all',
) {
  const titled = candidates('deal_search', textMatch(query.q, query.pattern, matches))
  let found = sql`select id, word_similarity(${query.q}, title) as rank from deal where id in ${titled}`
  if (query.pipedriveId !== null) {
    // Похожесть не больше 1.
    found = sql`${found} union all select id, 2 from deal where id in ${pipedriveLinked('deal', query.pipedriveId)}`
  }
  if (scopes.contacts !== null) {
    const contactScope = scopes.contacts
    const contacts = db
      .selectFrom('contact')
      .select(['id', sql<number>`word_similarity(${query.q}, ${CONTACT_NAME})`.as('rank')])
      .where('id', 'in', contactCandidates(query, matches))
      .where('deleted_at', 'is', null)
      .where((eb) => contactScopePredicate(eb, contactScope, viewer))
    found = sql`${found} union all
      select d.id, c.rank from ${contacts} c join deal d on d.primary_contact_id = c.id`
  }
  return db
    .selectFrom('deal')
    .innerJoin(
      sql<{
        id: string
        rank: number
      }>`(select id, max(rank) as rank from (${found}) f group by id)`.as('found'),
      'found.id',
      'deal.id',
    )
    .select(DEAL_COLUMNS.map((column) => `deal.${column}` as const))
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where(dealInScope(sql.ref('deal.owner_id'), scopes.deals, viewer))
    .orderBy('found.rank', 'desc')
    .orderBy('deal.title')
    .orderBy('deal.id')
    .limit(GROUP_SIZE + 1)
}
```
- Что делает: ищет сделки по названию и по имени основного контакта. Контакт проверяется на охват чтения, сделка — на свой.
- Почему здесь: пункты 3 и 4 тикета. Условие стоит внутри запроса: чужой клиент не попадает и в число найденного.
- Без него: в окне слияния по имени клиента ничего не нашлось бы. Без проверки охвата имя чужого клиента находило бы его сделку и тем выдавало его.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)
- Риски и пробелы test-ов: поиск в шапке прежний: там клиент показан своей группой. Скорость — в «Результате» тикета.

## 4. Поиск на экране «Дублі» идёт по видимым группам

Code: `apps/api/src/duplicates/routes.ts:121-130` · key lines: 126, 128, 129
```ts
async function groupsMatching(
  db: Kysely<Database>,
  groups: DuplicateGroup[],
  q: string,
): Promise<DuplicateGroup[]> {
  if (q.length < MIN_QUERY_LENGTH) return groups
  const ids = groups.flatMap((group) => group.recordIds)
  const matching = await matchingAmong(db, parseMatch(q), ids)
  return groups.filter((group) => group.recordIds.some((id) => matching.has(id)))
}
```
- Что делает: оставляет группы, где строке поиска подходит хотя бы одна запись. Правила совпадения — те же, что у общего поиска.
- Почему здесь: пункты 3 и 4 тикета. Сюда приходят только группы, которые человек и так видит, поэтому поиск не выдаёт чужих.
- Без него: искать пару в длинном списке пришлось бы глазами.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)
- Риски и пробелы test-ов: счётчик дублей в шапке от поиска не зависит. Одна буква ничего не отбирает.

## 5. Строка товара в окне проверяется до запроса

Code: `apps/web/src/components/deal-products/new-deal-products.tsx:52-73` · key lines: 58, 59, 67
```tsx
export function readNewLine(
  { product, draft }: Pick<NewProductLine, 'product' | 'draft'>,
  currency: Currency,
): { input: NewLineInput; total: number } | { problem: NewLineProblem } {
  const typed = draft.unitPrice.trim() !== ''
  const price = product.prices[currency]
  if (!typed && price === null) return { problem: 'noCatalogPrice' }
  const read = readDraft(typed ? draft : { ...draft, unitPrice: String(price) })
  if ('problem' in read) return read
  const { quantity, unitPrice, discount, discountType, tax, taxMethod, comment } = read.values
  return {
    total: lineTotal(read.values),
    input: {
      productId: product.id,
      quantity,
      ...(typed ? { unitPrice } : {}),
      ...(discount === 0 ? {} : { discount, discountType }),
      ...(tax === 0 && taxMethod === 'none' ? {} : { tax, taxMethod }),
      ...(comment === null ? {} : { comment }),
    },
  }
}
```
- Что делает: превращает поля строки в тело запроса и считает её сумму той же функцией, что сервер. Пустая цена не отправляется: её возьмёт из каталога сервер.
- Почему здесь: пункт 1 тикета: товары — как в карточке. Разбор полей (`readDraft`) у карточки и окна один.
- Без него: об ошибке в количестве или скидке человек узнавал бы только после отказа сервера.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)
- Риски и пробелы test-ов: цену в каталоге изменили, пока окно открыто, — в сделке будет новая цена, а окно показывало старую.

## 6. Отказ виден у своей строки, введённое остаётся

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:444-467` · key lines: 447, 453, 460, 456
```tsx
  function refuseRow(failure: unknown): boolean {
    if (!(failure instanceof DealsApiError)) return false
    const { code, details } = failure
    const [list, sentIndex, field] = String(details.path ?? '').split('.')
    if (code === 'INVALID_PHONE' || code === 'INVALID_EMAIL') {
      const [rows, setErrors, text] =
        code === 'INVALID_PHONE'
          ? ([phones, setPhoneErrors, t('newDeal.invalidPhone')] as const)
          : ([emails, setEmailErrors, t('newDeal.invalidEmail')] as const)
      const sent = filled(rows)[Number(sentIndex)]
      const index = sent ? rows.indexOf(sent) : 0
      setErrors({ [index]: text })
      if (code === 'INVALID_EMAIL' || index > 0) setExpanded(true)
    } else {
      const line = list === 'products' ? lines[Number(sentIndex)] : undefined
      if (!line) return false
      setLineErrors({ [line.key]: lineErrorOf.ofRefusal(code, field) })
      setExpanded(true)
      // Товар убрали в архив, пока окно было открыто: список перечитывается.
      void queryClient.invalidateQueries({ queryKey: catalogueKey })
    }
    refuse(null)
    return true
  }
```
- Что делает: по пути отказа находит телефон, email или товар, ставит текст у него и раскрывает «Показати всі поля». Потом фокус переходит на это поле.
- Почему здесь: пункт 5 тикета: окно длинное, введённое не теряется при ошибке.
- Без него: свёрнутый блок с ошибкой выглядел бы как кнопка «Створити угоду», которая ничего не делает.
- Требование: [Что сделать](../issues/31-new-deal-window.md#что-сделать)
- Риски и пробелы test-ов: пустые телефоны не отправляются, поэтому номер строки окна и номер в запросе разные; на это есть test. Экран проверен на подставных ответах, не на живом сервере.

## 7. Что сознательно не меняли

- Миграций нет. Права ролей, разделение проектов и row-level security прежние.
- Строки товаров сумму сделки не меняют, как в карточке: рядом «Сума по товарах» и «Підставити».
- Метки и дата закрытия остались видны сразу: в окне они есть с тикета crm-pipedrive-look/22.
- Проверок «такая сделка уже есть» нет.

## 8. Как проверено

- API, по одному файлу `pnpm vitest run <файл>`: `create-with-products`, `lines`, `line-terms`, `lines-api-key`, `windows`, `search`, `phones-plan`, `duplicates` — exit 0.
- Экран: `new-deal-dialog`, `deal-products`, `duplicates-page`, `kanban-page`, `deal-card-page` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Намеренные поломки: снято право на товары, номер строки в отказе всегда ноль. Обе поймал test.
- Снимки 390 и 1440 px, обе темы: `.scratch/crm-deals/evidence/31-*`, настоящий интерфейс на подставных ответах, данные выдуманные.
- Скорость: первый замер цель не выполнил на строках, общих почти для всех («380»). Теперь такой запрос ищется сначала среди первых записей в порядке выдачи (`nearestRows` в `apps/api/src/search/match.ts`), test сравнивает ответ с полным поиском. Второй замер: цель выполнена везде, кроме «Дублей» (95 % — 627 мс). Таблица — в «Результате» тикета.
- Не проверено: экран с живым сервером и e2e — их делает CI.

## Проверить себя

1. Во второй строке товара слишком большая скидка. Что останется в базе и что увидит человек?
   - Ответ: ничего не останется: сделка, клиент и строки пишутся одной транзакцией. В окне ошибка встанет у второй строки, остальное введённое на месте.
   - Строки: `apps/api/src/deals/lines.ts:227-234`
2. Менеджер видит все сделки, а контакты — только свои. Найдёт ли он чужую сделку по имени её клиента?
   - Ответ: нет. Имя ищется только среди контактов, которые он видит; по названию сделка найдётся.
   - Строки: `apps/api/src/search/search.ts:224-266`
3. Почему пустая цена товара не уходит в запросе?
   - Ответ: её ставит сервер из каталога в валюте сделки. Нет цены и в каталоге — окно просит её ввести до отправки.
   - Строки: `apps/web/src/components/deal-products/new-deal-products.tsx:52-73`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка 49557dea: обе находки первой проверки исправлены — набранный, но не выбранный товар останавливает создание сделки; 100 строк товаров с длинными примечаниями проходят по размеру.
>
> Act on: none
> CI: прогон 51627309114 на 49557dea — зелёный.
>
> Could not verify: новая подсказка в браузере — снимка нет, проверена тестами и чтением
> Consider: `apps/api/src/app.ts:324` — запрос без `Content-Length` и без входа сервер читает до 3 МБ и лишь потом отвечает 401; у заметок так же до 1 МБ — общая правка отдельно
> Noted: «Дублі» и поиск по двум буквам в окне слияния сделок не укладываются в 0,5 с — crm-build/26, пункт 9
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 257721

Code: `apps/api/src/app.ts:324-324` · key lines: 324

```ts
        if (isDealCreate(method, path)) return newDealBody(c, next)
```
