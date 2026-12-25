# Code story — crm-build 39: Валюты проекта, часть 2 — цены товаров в любой валюте списка

Kind: pr · Epic: crm-build · Ticket: 39 · PR: - · Language: ru

## 1. Что было не так

Цены товара лежали в трёх столбцах: `price_eur`, `price_uah`, `price_usd`. Часть 1 дала проекту свой список валют, а цену в четвёртой валюте записать было некуда.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)

## 2. Цены — отдельная таблица

Code: `packages/db/migrations/0097_product_prices.ts:64-75` · key lines: 69, 70, 72, 73
```ts
  await sql`
    create table product_price (
      project_id uuid not null references project (id) on delete cascade,
      product_id uuid not null,
      currency text not null,
      price numeric(14, 2) not null,
      primary key (project_id, product_id, currency),
      constraint product_price_not_negative check (price >= 0),
      foreign key (project_id, product_id) references product (project_id, id) on delete cascade,
      foreign key (project_id, currency) references project_currency (project_id, code)
    )
  `.execute(db)
```
- Что делает: строка — цена товара в одной валюте. Нет строки — нет цены, ноль — строка с нулём.
- Почему здесь: отдельную таблицу «проект, товар, валюта, цена» требует тикет. Прямая ссылка на `project` нужна при удалении проекта: цены уходят вместе со списком валют, до проверки ссылки на валюту.
- Без него: каждая новая валюта требовала бы нового столбца и миграции. Без ссылки на `project` удаление проекта зависело бы от номеров внутренних триггеров базы и могло бы получить отказ.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: удаление проекта проверено в `packages/db/src/product-prices.test.ts`. База с настоящими данными не обновлялась, только выдуманная на полном объёме.

## 3. Перенос цен одной миграцией

Code: `packages/db/migrations/0097_product_prices.ts:84-100` · key lines: 86, 90, 92, 99
```ts
  await sql`
    insert into project_currency (project_id, code, position, archived_at, first_used_at)
    select lost.project_id, lost.code,
        (select coalesce(max(c.position), 0) from project_currency c
          where c.project_id = lost.project_id)
          + row_number() over (partition by lost.project_id order by lost.code),
        now(), now()
      from (select distinct p.project_id, v.code from ${prices}) lost
      where not exists (
        select from project_currency c
          where c.project_id = lost.project_id and c.code = lost.code
      )
  `.execute(db)
  await sql`
    insert into product_price (project_id, product_id, currency, price)
    select p.project_id, p.id, v.code, v.price from ${prices}
  `.execute(db)
```
- Что делает: сначала возвращает в список валюту, которую из него удалили, хотя цены в ней есть, — сразу архивной. Потом переносит все непустые цены. Столбцы удаляются в конце той же миграции.
- Почему здесь: тикет требует, чтобы цена не жила в двух местах. Столбцы список валют не проверяли, поэтому такая цена могла появиться после части 1.
- Без него: внешний ключ отклонил бы цену в удалённой валюте, и обновление остановилось бы. Пропустить её — значит потерять цену.
- Требование: [Done when](../issues/39-product-prices.md#done-when)
- Риски и пробелы test-ов: при обновлении сразу через 0096 и 0097 сделки ждали до 3072 мс (прогон 51794289631, 221 000 сделок). При работающей CRM миграция может сцепиться с запросом и откатиться целиком, поэтому базу обновляют при остановленном сервере. Сама сцепка выведена из порядка блокировок, прогоном не проверена.

## 4. Откат не теряет цены

Code: `packages/db/migrations/0097_product_prices.ts:124-139` · key lines: 126, 130, 133
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  // Сначала блокировка: цена в четвёртой валюте не появится между проверкой и переносом.
  await sql`lock table product in exclusive mode`.execute(db)
  await sql`lock table product_price in exclusive mode`.execute(db)
  const { rows } = await sql<{ currency: string }>`
    select distinct currency from product_price
      where currency not in (${sql.join(COLUMNS.map(([code]) => sql.lit(code)))})
      order by currency
  `.execute(db)
  if (rows.length > 0) {
    throw new Error(
      `откат 0097_product_prices: у товаров есть цены в других валютах (${rows
        .map((row) => row.currency)
        .join(', ')}), прежняя схема их не хранит`,
    )
  }
```
- Что делает: запирает товары и цены, ищет цены вне трёх прежних валют. Нашёл — откат останавливается, называет валюты и ничего не меняет.
- Почему здесь: этого требует тикет; прежняя схема знает только три валюты.
- Без него: цена в злотых при откате молча пропала бы вместе с таблицей.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: после отката столбцы цен стоят в конце таблицы. Данные и схема без отличий — прогон 51794289631.

## 5. Каталог читает цены одним запросом

Code: `apps/api/src/products/products.ts:90-101` · key lines: 96, 97, 98
```ts
export function selectProducts(db: Kysely<Database>) {
  return db.selectFrom('product').select([
    'id',
    'name',
    'archived_at',
    'created_at',
    sql<Record<CurrencyCode, string> | null>`(
      select jsonb_object_agg(pp.currency, pp.price::text) from product_price pp
      where pp.project_id = product.project_id and pp.product_id = product.id
    )`.as('prices'),
  ])
}
```
- Что делает: собирает цены товара в один объект «валюта → цена» внутри того же запроса.
- Почему здесь: файл назван в тикете; запрос на каждый товар поручение запрещает.
- Без него: список из 500 товаров делал бы ещё 500 запросов.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: список товаров стал медленнее, 5 → 8 мс примерно на 500 товарах. Число запросов закреплено тестом, время — только замером.

## 6. Новая цена в архивной валюте

Code: `apps/api/src/products/products.ts:163-173` · key lines: 168, 170, 172
```ts
/** Новая цена в архивной валюте — отказ; `current` — нынешние цены товара. */
function checkArchived(
  prices: readonly PriceChange[],
  current: Readonly<Record<CurrencyCode, number | null>>,
): Result<null> {
  const chosen = prices.find(
    ({ archived, currency, price }) =>
      archived && price !== null && price !== (current[currency] ?? null),
  )
  return chosen ? refuse(422, 'CURRENCY_ARCHIVED', { path: `prices.${chosen.currency}` }) : ok(null)
}
```
- Что делает: отказывает, только если цена в архивной валюте новая. Прежняя цена и стирание проходят.
- Почему здесь: файл назван в тикете. Отказ `422 CURRENCY_ARCHIVED` — решение исполнителя, записано в тикете.
- Без него: в архивной валюте можно было бы ставить новые цены. А если отказывать всегда, внешняя программа не смогла бы сохранить товар, прислав обратно его же цены.
- Требование: [Done when](../issues/39-product-prices.md#done-when)
- Риски и пробелы test-ов: отмена изменений этой проверки не проходит намеренно: она возвращает прежнюю цену, а не выбирает новую.

## 7. Строка сделки берёт цену в валюте сделки

Code: `apps/api/src/deals/lines.ts:289-305` · key lines: 296, 301, 304
```ts
  // FOR SHARE: товар не уйдёт в архив, пока строка не записана (тот же замок берёт триггер
  // deal_product_active в migrations/0011_products.ts).
  const found = await ctx.db
    .selectFrom('product')
    .select(['id', 'archived_at'])
    .where('id', 'in', [...new Set(lines.map((line) => line.productId))])
    .orderBy('id')
    .forShare()
    .execute()
  const products = new Map(found.map((product) => [product.id, product]))
  // Цены — одним запросом на все строки и после блокировки товаров (products/prices.ts).
  const priceless = lines.filter((line) => line.unitPrice === undefined)
  const prices = await pricesIn(
    ctx.db,
    [...new Set(priceless.map((line) => line.productId))],
    deal.currency,
  )
```
- Что делает: запирает товары, потом одним запросом читает их цены в валюте сделки. Цена, названная в запросе, в каталоге не ищется.
- Почему здесь: файл назван в тикете. Цена читается после блокировки: пока запрос ждал, её могли сменить.
- Без него: строка встала бы по цене другой валюты или по цене, которой уже нет.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: слияние сделок и строки из полей Pipedrive берут цену по валюте в своих запросах (`merge/deal-registry.ts`, `pipedrive-sync/purchases.ts`). Поломка «строка посчитана не по той валюте» роняет тест.

## 8. Загрузка из Pipedrive поверх перенесённых цен

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:565-581` · key lines: 567, 569, 580
```ts
const productPrices = (product: PdProduct, currencies: readonly string[]) =>
  currencies.map((currency): PriceEntry => {
    const found = product.prices?.find((p) => p.currency.toUpperCase() === currency)?.price
    const empty = found === null || found === undefined || found < 0
    return { currency, price: empty ? null : roundDecimal(found, 2) }
  })

/** Цены товара в CRM — не `prices`. Сравнивает база, числами: 9.5 и «9.50» — одна цена. */
function pricesChanged(prices: readonly PriceEntry[]) {
  const wanted = Object.fromEntries(
    prices.flatMap(({ currency, price }) => (price === null ? [] : [[currency, price]])),
  )
  return sql<boolean>`(
    select coalesce(jsonb_object_agg(pp.currency, pp.price), '{}') from product_price pp
    where pp.project_id = product.project_id and pp.product_id = product.id
  ) is distinct from ${JSON.stringify(wanted)}::jsonb`
}
```
- Что делает: берёт из Pipedrive цены в валютах списка проекта, округляет до копеек и сравнивает с базой. Чего в Pipedrive нет, то стирается.
- Почему здесь: файл назван в тикете. Стирание — то же правило, что было для трёх валют.
- Без него: без сравнения каждая загрузка переписывала бы все товары. Без округления 9.999 при 10.00 в базе считалась бы новой ценой каждый раз.
- Требование: [Done when](../issues/39-product-prices.md#done-when)
- Риски и пробелы test-ов: валюта не из списка проекта не переносится и сообщения об этом нет. Проверено на поддельном Pipedrive.

## 9. Отмена правок, сделанных до миграции

Code: `apps/api/src/history/key-undo/directories.ts:150-157` · key lines: 152, 153, 156
```ts
function productChange(values: readonly UndoFieldValue[]): ProductChange {
  const prices = values.flatMap(({ field, value }): PriceChange[] => {
    const currency = productPriceCurrency(field)
    return currency === null ? [] : [{ currency, price: value === null ? null : Number(value) }]
  })
  const others = values.filter(({ field }) => productPriceCurrency(field) === null)
  return { columns: columnsOf(others, PRODUCT_FIELDS), prices }
}
```
- Что делает: узнаёт валюту по имени поля истории (`priceEur` → EUR) и отдаёт цену каталогу. Остальные поля идут столбцами.
- Почему здесь: история не переписана, в ней прежние имена полей. Тикет требует, чтобы отмена прежних правок работала.
- Без него: отмена искала бы столбец цены, которого больше нет.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: имён `price_eur`, `price_uah`, `price_usd` в истории не было никогда, их отмена не знает. Если сервер работал между 0096 и 0097, валюту удалили, а цену в ней поставили и стёрли, эта цена не вернётся. Это вывод из кода, теста нет.

## 10. Поля цен на экране

Code: `apps/web/src/routes/settings/products-page.tsx:293-308` · key lines: 293, 298, 305
```tsx
      {codes.map((currency) => (
        <label key={currency}>
          {t('products.price', { currency })}{' '}
          <input
            className="ui-input ui-input--sm"
            name={currency}
            type="number"
            inputMode="decimal"
            min={0}
            // Не 0.01: в happy-dom (тесты) проверка шага двоичными дробями отвергает и 12.5.
            // Копейки (не больше двух знаков) проверяет API — ответ INVALID_PRODUCT.
            step="any"
            defaultValue={product?.prices[currency] ?? ''}
          />
        </label>
      ))}
```
- Что делает: поле цены на каждую действующую валюту проекта, в порядке списка. Нет цены — поле пустое, ноль — «0».
- Почему здесь: этого требует пункт 3 тикета.
- Без него: цену в четвёртой валюте можно было бы поставить только через API.
- Требование: [Что сделать](../issues/39-product-prices.md#что-сделать)
- Риски и пробелы test-ов: список валют не загрузился — полей цен нет, сохраняется только название. Снимки сделаны на выдуманных данных.

## 11. Что сознательно не меняли

- Записанные строки сделок, их цены и скидки, суммы сделок, округление, права на товары.
- Ответы API: `prices.EUR`, `prices.UAH`, `prices.USD` есть всегда и в прежнем порядке. Другая валюта — ещё один ключ после них.
- Добавление валюты по-прежнему закрыто: курс и итоги делает crm-build/40.

## 12. Как проверено

- Локально ничего не запускали: так сказано в поручении. Всё шло на GitHub, на ветке `bench/crm-build-39`; в main её не вливают.
- Прогон [51794289631](https://github.com/ripandtear21/alpi-crm/actions/runs/51794289631), код `b503633a`, зелёный целиком: формат, типы, тесты 1–6, 53 поломки из 53, обновление базы полного объёма вперёд и назад.
- В нём же: отпечатки 2224 цен, строк и сумм сделок равны во всех копиях; 874 и 560 ответов API без отличий; отмена вернула 300 прежних цен из 300.
- `packages/db/src/product-prices.test.ts` — миграция вперёд и назад, разделение проектов, права роли базы, удаление товара и проекта.
- `apps/api/src/products/prices.test.ts` — каталог, архивная валюта, чужой проект, строки сделки, копия, слияние, отмена прежних правок.
- `apps/api/src/pipedrive-sync/dictionaries.test.ts` — повтор загрузки поверх перенесённых цен.
- Снимки, 390 и 1440 px, обе темы: `.scratch/crm-build/evidence/39-*`, прогон 51792464070.

## Проверить себя

1. Внешняя программа прочитала товар с ценой 110 USD, а USD в архиве. Она присылает новое название и прежние цены. Пройдёт ли запрос?
   - Ответ: да. Цена совпала с нынешней, значит, её никто не выбирал заново. Другая цена в USD получила бы отказ.
   - Строки: `apps/api/src/products/products.ts:168-171`
2. В Pipedrive у товара убрали цену в UAH, а в CRM она есть. Что сделает следующая загрузка?
   - Ответ: сотрёт её. Цены в валютах списка проекта приводятся к тому, что есть в Pipedrive.
   - Строки: `apps/api/src/pipedrive-sync/dictionaries.ts:565-570`
3. Почему цена для новой строки сделки читается отдельным запросом, а не вместе с блокировкой товара?
   - Ответ: блокировка может ждать чужую правку цены. Один запрос вернул бы цену, которая была до ожидания.
   - Строки: `apps/api/src/deals/lines.ts:291-305`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: none
> Noted: список товаров 5 → 8 мс примерно на 500 товарах; обновлять базу при остановленном сервере (правило в docs/setup/pipedrive-sync.md); цена в валюте, удалённой из списка между миграциями 0096 и 0097, отменой не вернётся, теста на это нет.
> Dismissed: чужой проект, гонка отмены с новой правкой, цена не в валюте сделки — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 691051
