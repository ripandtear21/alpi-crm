# Code story — crm-pipedrive-sync 44: Запись строк товаров не перебирает все строки проекта

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 44 · PR: - · Language: ru

## 1. Что было не так

Запись товаров искала строки сделки по их ссылкам Pipedrive и соединяла два столбца разных типов: `dp.id::text = l.entity_id`. Под row-level security (база сама показывает только строки своего проекта) такое сравнение не идёт в индекс. Ради одной строки база читала все строки товаров проекта и их ссылки, и так на каждую сделку. На полном объёме шаг занимал 167 с, хотя менять было нечего.
- Требование: [Что сделать](../issues/44-product-lines-query.md#что-сделать)

## 2. Искать ссылки по готовому списку строк

Code: `apps/api/src/pipedrive-sync/deal-products.ts:394-405` · key lines: 396, 405
```ts
export const linesOfDeals = (dealIds: readonly string[]) =>
  sql<{ id: string }>`
    select own.id from deal_product own where own.deal_id = any(cast(${dealIds} as uuid[]))
  `

/**
 * Условие «ссылка `link` ведёт на строку из `lines`» готовыми значениями id — в дополнение к соединению
 * ссылки со строкой. Соединение приводит uuid к text, под row-level security оно не уходит в индекс, и без
 * этого условия на каждую сделку читались бы ссылки всех строк проекта (тикет 44).
 */
export const linkOfLine = (link: string, lines: RawBuilder<{ id: string }>) =>
  sql<boolean>`${sql.ref(`${link}.entity_id`)} = any(array(select line.id::text from (${lines}) line))`
```

- Что делает: первая функция отдаёт id строк товаров нужных сделок, вторая требует, чтобы ссылка вела на одну из них. Список id база собирает один раз и ищет по нему ссылки в индексе.
- Почему здесь: файл назван в тикете. Приведение `uuid` к `text` здесь стоит у значений списка, а не у столбца таблицы, поэтому индексу не мешает.
- Без него: база читала бы ссылки всех строк проекта на каждую сделку.
- Требование: [Что сделать, п. 2](../issues/44-product-lines-query.md#что-сделать)
- Риски и пробелы test-ов: выбор плана зависит от объёма; тест проверяет его на 5 тыс. сделок, замер — на 220 тыс.

## 3. Строки одной сделки

Code: `apps/api/src/pipedrive-sync/deal-products.ts:893-923` · key lines: 896, 898, 914, 915
```ts
  const wanted = expected.map((item) => String(item.pipedriveId))
  // Строки самой сделки и строки, на которые ведут ссылки `wanted` (их мог перенести Pipedrive).
  const near = sql<{ id: string }>`
    ${linesOfDeals([deal.id])}
    union
    select w.entity_id::uuid from external_link w
    where w.entity_type = ${ENTITY} and w.source = ${PIPEDRIVE_SOURCE}
      and w.external_id = any(cast(${wanted} as text[]))
  `
  const current: LinkedLine[] = await trx
    .selectFrom('external_link as l')
    .innerJoin('deal_product as dp', (join) => join.on(sql<boolean>`dp.id::text = l.entity_id`))
    .select([
      'l.external_id as pipedriveId',
      'dp.id as id',
      'dp.deal_id as dealId',
      'dp.product_id as productId',
      ...LINE_COLUMNS,
    ])
    .where('l.entity_type', '=', ENTITY)
    .where('l.source', '=', PIPEDRIVE_SOURCE)
    .where(linkOfLine('l', near))
    .where(sql<boolean>`dp.id = any(array(${near}))`)
    .where((eb) =>
      wanted.length === 0
        ? eb('dp.deal_id', '=', deal.id)
        : eb.or([eb('dp.deal_id', '=', deal.id), eb('l.external_id', 'in', wanted)]),
    )
    .forUpdate()
    .execute()
  const byPipedriveId = new Map(current.map((line) => [line.pipedriveId, line]))
```

- Что делает: заранее собирает строки, которые запрос может вернуть. Это строки самой сделки и строки, на которые уже ведут ссылки с номерами из Pipedrive. Прежнее условие «или — или» остаётся и решает, что вернуть.
- Почему здесь: тикет называет `writeLines`; этот запрос занимал 89,5 с из 143,7 с в запросах.
- Без него: условие задевает две таблицы сразу, и индекс не берёт даже служебная роль.
- Требование: [Что сделать, п. 2–3](../issues/44-product-lines-query.md#что-сделать)
- Риски и пробелы test-ов: вторая половина списка нужна строке, которую Pipedrive перенёс из другой сделки. Без неё строка завелась бы второй раз.

## 4. Строки из полей «Пакет» и «Бронь»

Code: `apps/api/src/pipedrive-sync/purchases.ts:253-269` · key lines: 265
```ts
  const fromPipedrive = await trx
    .selectFrom('deal_product as dp')
    .innerJoin('product as p', 'p.id', 'dp.product_id')
    .select(['p.id as id', 'p.name as name'])
    .where('dp.deal_id', '=', dealId)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('external_link')
          .select('external_link.id')
          .where('external_link.entity_type', '=', 'deal_product')
          .where('external_link.source', '=', PIPEDRIVE_SOURCE)
          .where(sql<boolean>`external_link.entity_id = dp.id::text`)
          .where(linkOfLine('external_link', linesOfDeals([dealId]))),
      ),
    )
    .execute()
  const pdProducts = new Set(fromPipedrive.map((r) => r.id))
```

- Что делает: берёт товары строк Pipedrive этой сделки, чтобы строка из поля их не повторила. Добавлено одно условие с `linkOfLine`.
- Почему здесь: тикет называет `writePurchases`; запрос занимал 13,7 с.
- Без него: под ролью приложения он читал бы ссылки всего проекта.
- Требование: [Что сделать, п. 2](../issues/44-product-lines-query.md#что-сделать)
- Риски и пробелы test-ов: на полном объёме сделок со строками из этих полей в выдуманных данных нет, их запрос проверен только тестом плана.

## 5. Тест на прочитанные строки, а не на время

Code: `apps/api/src/pipedrive-sync/deal-products-plan.test.ts:159-170` · key lines: 160, 167, 170
```ts
  expect(commands.size).toBeGreaterThanOrEqual(5)
  await withProject(sync.appDb, sync.projects.a.id, async (trx) => {
    for (const [text, parameters] of commands) {
      const { rows } = await trx.executeQuery<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        CompiledQuery.raw(`explain (analyze, buffers, format json) ${text}`, [...parameters]),
      )
      const plan = rows[0]?.['QUERY PLAN'][0].Plan
      if (!plan) throw new Error('нет плана')
      expect.soft(mostRows(plan), text).toBeLessThanOrEqual(4)
      // Обход всего индекса строк не показывает — только страницы.
      const pages = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
      expect.soft(pages, text).toBeLessThan(100)
```

- Что делает: запоминает запросы настоящей записи, выполняет их ещё раз с `explain analyze` под ролью приложения и сверяет, сколько строк и страниц прочитано.
- Почему здесь: время зависит от машины, число прочитанных строк — нет.
- Без него: прежний медленный запрос мог бы вернуться незаметно: результат у него тот же.
- Требование: [Done when, п. 4](../issues/44-product-lines-query.md#done-when)
- Риски и пробелы test-ов: новый запрос записи попадёт в проверку, только если его текст начинается с `select` и называет `deal_product`.

## 6. Что сознательно не меняли

- Правила записи строк, блокировки, row-level security и миграции прежние.
- Сделки, у которых ничего не изменилось, по-прежнему проходят запись целиком. Отсюда оставшиеся 73 с. Пропускать их значит завести новый путь в записи денег; расчёт и условия записаны в «Результате» тикета.

## 7. Как проверено

Локально тесты не запускались: по условию поручения они идут только на GitHub. Полный объём измерен до и после на одной машине, база после записи та же. С прежними `deal-products.ts` и `purchases.ts` новый тест падает. Номера запусков — в «Результате» тикета. Результата CI на итоговом коммите на момент записи нет.

## Проверить себя

1. Почему к прежнему условию добавили второе, а не заменили его?
   - Ответ: прежнее решает, какие строки вернуть, новое только даёт базе индекс. Итог записи поэтому не меняется.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:893-923`
2. Зачем в списке строки, на которые ведут ссылки с номерами из Pipedrive, если есть строки самой сделки?
   - Ответ: Pipedrive мог перенести строку из другой сделки. В CRM она ещё лежит там, и найти её можно только по номеру.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:893-923`
3. Почему тест выполняет запросы под ролью приложения, а не служебной?
   - Ответ: служебной роли row-level security не мешает брать индекс, и часть медленных запросов выглядела бы быстрой.
   - Строки: `apps/api/src/pipedrive-sync/deal-products-plan.test.ts:159-170`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Набор строк в каждом из изменённых запросов прежний, ссылки ищутся по индексу; базы до и после на 10 % совпали по 19 отпечаткам, запись товаров на полном объёме 166,7 → 72,6 с. Документы замеров прежнего #525 согласованы между собой.
> Act on: none
> CI: прогон 51686197322 на b27286b2 — зелёный.
>
> Could not verify: одновременная правка строк человеком — только по коду; сделки со строками из полей «Пакет» и «Бронь» на полном объёме
> Consider: none
> Noted: `apps/api/src/pipedrive-sync/deal-products.ts:921` — порядок блокировки строк может стать другим, он не был задан и раньше
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, scale 2026-12
> Review tokens: 148915

Code: `apps/api/src/pipedrive-sync/deal-products.ts:921-921` · key lines: 921

```ts
    .forUpdate()
```
