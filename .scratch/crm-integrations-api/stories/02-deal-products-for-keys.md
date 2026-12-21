# Code story — crm-integrations-api 02: Строки товаров сделки и каталог товаров ключу API

Kind: pr · Epic: crm-integrations-api · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

Бронь, оплаты и пакеты в CRM — строки товаров сделки. Сервисы оплат работают ключом API, но каталог и изменение строк были открыты только сессии: ключ получал `403 API_KEY_NOT_ALLOWED`. А когда строку добавили, ответ сделки не говорил, поэтому узнать дату брони было неоткуда.
- Требование: [Что сделать](../issues/02-deal-products-for-keys.md#что-сделать)

## 2. Ключу открыты три маршрута строк, логика прежняя

Code: `apps/api/src/deals/deals.ts:1503-1520` · key lines: 1504, 1509, 1514
```ts
  app.openapi(
    addDealProductRoute,
    async (c) => typed(respond(c, await addLine(c, await dealContext(c), id(c)), 201)),
    dealInputHook,
  )
  app.openapi(
    updateDealProductRoute,
    async (c) => typed(respond(c, await updateLine(c, await dealContext(c), id(c), lineId(c)))),
    dealInputHook,
  )
  app.openapi(
    deleteDealProductRoute,
    async (c) => {
      const outcome = await removeLine(await dealContext(c), id(c), lineId(c))
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    dealInputHook,
  )
```

- Что делает: регистрирует добавление, изменение и удаление строки как маршруты `keyRoute`. Они доступны и ключу, и сессии, проверяют тело по схеме и попадают в OpenAPI. Обработчики зовут те же `addLine`, `updateLine` и `removeLine`, что и раньше.
- Почему здесь: тикет называет маршруты строк в `deals.ts` и отдельный файл описания `lines-openapi.ts`.
- Без него: ключ получал бы `403 API_KEY_NOT_ALLOWED`, и сервису оплат некуда было бы записать бронь.
- Требование: [Что сделать, п. 2](../issues/02-deal-products-for-keys.md#что-сделать)
- Риски и пробелы test-ов: маршрут `apply-products-total` остался обычным `app.post`, тест проверяет, что ключу он закрыт. Охват «команда» у ключа отдельно не проверен: проверка охвата общая с остальными действиями сделки и не менялась.

## 3. Чужой и архивный товар в строку не попадают

Code: `apps/api/src/deals/lines.ts:98-107` · key lines: 101, 104, 105, 107
```ts
    const product = await ctx.db
      .selectFrom('product')
      .select(['archived_at', 'price_eur', 'price_uah', 'price_usd'])
      .where('id', '=', productId)
      .forShare()
      .executeTakeFirst()
    if (!product) return refuse(404, 'PRODUCT_NOT_FOUND')
    if (product.archived_at !== null) return refuse(422, 'PRODUCT_ARCHIVED')
    const price = unitPrice ?? product[PRICE_COLUMN[row.currency as DealCurrency]]
    if (price === null) return refuse(422, 'PRICE_REQUIRED')
```

- Что делает: читает товар в контексте проекта ключа. Товар чужого проекта скрывает row-level security, поэтому ответ — 404, как на несуществующий. Цена берётся из запроса, иначе из каталога в валюте сделки. Этот код не менялся, но теперь его вызывает и ключ.
- Почему здесь: тикет требует прежних проверок и прежних кодов.
- Без него: в сделку можно было бы поставить товар другого проекта или снятый с продажи.
- Требование: [Что сделать, п. 2](../issues/02-deal-products-for-keys.md#что-сделать)
- Риски и пробелы test-ов: права «товары: смотреть» эта проверка не требует. Роль без каталога, зная id товара, увидит в ответе его название и цену. Так было и для сессии; тест это закрепляет, а вопрос вынесен владельцу.

## 4. Время добавления строки

Code: `apps/api/src/deals/store.ts:474-482` · key lines: 481
```ts
      {
        id: line.id,
        productId: line.product_id,
        name: line.name,
        quantity: line.quantity,
        unitPrice: Number(line.unit_price),
        total: Number(line.total),
        createdAt: iso(line.created_at),
      },
```

- Что делает: отдаёт `deal_product.created_at` в каждой строке товара — во всех ответах, где есть сделка целиком.
- Почему здесь: владелец решил, что время строки «Бронь» и есть дата брони. У перенесённых сделок в этом столбце лежит «Дата брони» из Pipedrive.
- Без него: сервису пришлось бы заводить отдельное поле под дату брони, а таких полей по решению владельца нет.
- Требование: [Что сделать, п. 5](../issues/02-deal-products-for-keys.md#что-сделать)
- Риски и пробелы test-ов: поле попадает и в снимки `products` в истории сделки; у записей, сделанных раньше, его нет. Тест проверяет только новые снимки.

## 5. Каталог по умолчанию — без архивных

Code: `apps/api/src/products/products.ts:174-181` · key lines: 176, 177
```ts
  app.openapi(listProductsRoute, async (c) => {
    let query = selectProducts(c.get('db'))
    if (c.req.valid('query').includeArchived !== 'true') {
      query = query.where('archived_at', 'is', null)
    }
    const rows = await query.orderBy('name').orderBy('id').execute()
    return typed(c.json<ProductSummary[]>(rows.map(productSummary)))
  })
```

- Что делает: отдаёт архивные товары только с `includeArchived=true`, одинаково ключу и сессии. Право «товары: смотреть» проверяет сам маршрут (`products/openapi.ts`).
- Почему здесь: такое умолчание задаёт тикет.
- Без него: сервис получил бы в списке снятые с продажи пакеты и натыкался бы на `422 PRODUCT_ARCHIVED`.
- Требование: [Что сделать, п. 1](../issues/02-deal-products-for-keys.md#что-сделать)
- Риски и пробелы test-ов: раньше маршрут отдавал архивные всегда, и на это полагались три места интерфейса, см. следующий шаг. Вкладка со старым клиентом до перезагрузки архивных не увидит.

## 6. Экраны просят и архивные

Code: `apps/web/src/routes/deals/$dealId/deal-card-api.ts:298-298` · key lines: 298
```ts
    products: (projectId) => send(projectId, 'GET', '/v1/products?includeArchived=true'),
```

- Что делает: карточка сделки получает тот же полный каталог, что и раньше. Такая же правка — у экрана «Товари» и у условий фильтра.
- Почему здесь: у карточки и экрана «Товари» один ключ кэша, `projectQueryKey(projectId, 'products')`. Файл не был назван в тикете, его разрешили править по ранней проверке.
- Без него: после захода в карточку экран «Товари» показал бы из кэша список без архивных, и вернуть товар из архива было бы нельзя.
- Требование: [Done when: экран «Товари» и блок товаров работают как раньше](../issues/02-deal-products-for-keys.md#done-when)
- Риски и пробелы test-ов: тест сверяет адрес запроса у всех трёх клиентов. Сами экраны в браузере не открывались; их прежние тесты проходят.

## 7. Что сознательно не меняли

- Сумму сделки строки не трогают (ADR 0003). «Підставити» (`apply-products-total`) ключу закрыт, сумму сервис ставит сам через `PATCH`.
- Создавать и менять товары каталога ключом нельзя.
- Режим зеркала Pipedrive и `Idempotency-Key` уже действовали на все маршруты `/v1`. Кода для них нет, есть только тесты.
- Откат действий ключа за период удаляет добавленные ключом строки, но не возвращает изменённые и удалённые.

## 8. Как проверено

- `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` — exit 0, 861 тест.
- До реализации 28 новых и изменённых тестов были красными.
- `gate fast` (lint и typecheck) — exit 0.
- Двенадцать мутантов в копии дерева, все красные: снято право у каждого из пяти маршрутов; не проверяется охват изменения; изменяется и удаляется строка чужой сделки; пропускается архивный товар; `createdAt` не из строки; архивные всегда в каталоге; карточка без `includeArchived`.

## Проверить себя

1. Сервис оплат отправил `POST` строки, ответа не дождался и повторил запрос. Когда в сделке окажутся две брони?
   - Ответ: если повтор ушёл без `Idempotency-Key` или с другим значением. Каждый `POST` добавляет новую строку, даже с тем же товаром; с тем же значением вернётся сохранённый ответ.
   - Строки: `apps/api/src/deals/lines.ts:108-119`
2. Почему ключ проекта B на товар проекта A получает 404, хотя в `addLine` нет сравнения проектов?
   - Ответ: запрос идёт в транзакции проекта ключа, и row-level security скрывает чужую строку `product`. Для кода товара просто нет.
   - Строки: `apps/api/src/deals/lines.ts:98-104`
3. Почему умолчание каталога потребовало править карточку сделки, если она сама скрывает архивные товары в выборе?
   - Ответ: карточка кладёт список в общий с экраном «Товари» кэш, и короткий список скрыл бы архив уже там.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card-api.ts:298`
