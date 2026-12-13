# Code story — crm-pipedrive-sync 12: Товары сделок

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

Сделки из Pipedrive уже пишутся в проект маршрута своей воронки (тикет 11, `deals.ts`), а строк товаров у них в CRM не было: Pipedrive отдаёт их отдельным списком `GET /api/v2/deals/products?deal_ids=…` (до 100 сделок за запрос). Нужен модуль, который пишет строки `deal_product` в копию сделки, при повторе приводит их к составу Pipedrive, не трогает чужие строки (ручные и строки тикета 27 — брони и пакетов) и не пересчитывает сумму сделки (ADR 0003).
- Требование: [Что сделать](../issues/12-deal-products.md#что-сделать)

## 2. За товарами — только сделки, у которых они есть, пачками по 100

Code: `apps/api/src/pipedrive-sync/deal-products.ts:170-188` · key lines: 176, 179, 180, 182
```ts
export async function fetchDealProducts(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  rawDeals: Iterable<unknown>,
): Promise<unknown[]> {
  const ids: number[] = []
  for (const deal of uniqueDeals(rawDeals).values()) {
    if (!deal.deleted && deal.productsCount !== 0) ids.push(deal.pipedriveId)
  }
  const items: unknown[] = []
  for (let i = 0; i < ids.length; i += DEAL_PRODUCTS_BATCH) {
    const batch = ids.slice(i, i + DEAL_PRODUCTS_BATCH)
    for await (const page of client.getAllCursor(DEAL_PRODUCTS_PATH, {
      deal_ids: batch.join(','),
    })) {
      items.push(...page)
    }
  }
  return items
}
```

- Что делает: спрашивает строки только у живых сделок с `products_count > 0`; сделку без `products_count` (список сделок прочитан без `include_fields=products_count`) тоже спрашивает — иначе её строки нельзя было бы привести к составу. Каждая пачка — до 100 id, страницы — по курсору клиента.
- Почему здесь: тикет называет файл `deal-products.ts` и требует пачки по 100 и только сделки с товарами; исследование (`docs/research/pipedrive-sync.md`, раздел 2) — источник предела в 100 сделок.
- Без него: запрос на каждую сделку или по всем сделкам подряд — лишний расход дневного бюджета токенов Pipedrive.
- Требование: [Что сделать, п. 1](../issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет размеры пачек (100 и 51) и что сделки с 0 товаров и удалённые не запрашиваются. Настоящий ответ Pipedrive не проверялся — токена нет; форма строки взята из документации v2 и поддельного ответа `probe-fake.ts`.

## 3. Строки — только в живой копии сделки, проблемы — там, где копия есть

Code: `apps/api/src/pipedrive-sync/deal-products.ts:352-373` · key lines: 353, 357, 361, 368, 369, 372
```ts
  for (const [projectId, view] of views) {
    const live = !deal.deleted && view.live.has(pdId)
    if (live) copies += 1
    if (!live) {
      // Сделки здесь нет (удалена, перенесена, ещё не записана): проблемы её строк здесь — ничьи.
      if (view.issues.has(pdId)) issues.resolve.push(issueKey(projectId, pdId))
      continue
    }
    // Сделка без товаров и без строк синхронизации — писать нечего.
    if (expected.length === 0 && !view.lined.has(pdId) && !view.issues.has(pdId)) continue
    writes.push(
      await withSyncProject(db, projectId, (trx) =>
        writeLines(trx, projectId, pdId, expected, issues),
      ),
    )
  }
  if (copies === 0 && !deal.deleted && expected.length > 0) {
    issues.raise.push({ ...issueKey(null, pdId), blocking: true })
    writes.push({ ...emptyWrite(pdId, null), pending: expected.length })
  } else if (accountIssue) {
    issues.resolve.push(issueKey(null, pdId))
  }
```

- Что делает: проект строк — проект живой копии сделки (копия в корзине — не копия). В проекте без живой копии открытая проблема строк закрывается (сделку перенесли или удалили). Живой копии нет нигде, а строки есть — `PENDING_LINK` аккаунта; копия появилась — она закрывается. Сделка без товаров и без строк синхронизации не открывает транзакцию записи. Проблемы — после транзакций (`flushIssues`).
- Почему здесь: общие правила волны — «проект записи определяется её данными (товар — проект своей сделки)», «связь с копией в корзине не считается связью», «проблемы в проекте без копии не оставлять навсегда».
- Без него: строки сделки, перенесённой в «Франч», писались бы и в старую копию в корзине, а проблема старого проекта висела бы всегда.
- Требование: [Что сделать, п. 4](../issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: проекты читаются раз на пачку из 100 сделок, до записи; запись сделки между чтением и записью строк закрывает `writeLines` своей проверкой под блокировкой (шаг 4). Ключ проблемы — id сделки, а не строки: решено без владельца, записано в «Результат» тикета.

## 4. Слитая сделка не решает за копию победителя

Code: `apps/api/src/pipedrive-sync/deal-products.ts:468-483` · key lines: 477, 478, 480, 481
```ts
  const linkedDeal = await findLinked(trx, 'deal', dealPipedriveId)
  // Под блокировкой: запись сделки (deals.ts) не уведёт её в корзину посреди записи строк.
  const deal =
    linkedDeal === null
      ? undefined
      : await trx
          .selectFrom('deal')
          .select('id')
          .where('id', '=', linkedDeal)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst()
  if (!deal || (await pipedriveIds(trx, 'deal', [deal.id])).get(deal.id) !== dealPipedriveId) {
    issues.resolve.push(key)
    return result
  }
```

- Что делает: после объединения в Pipedrive ссылка проигравшей ведёт на копию победителя (`mergeLinked`, тикет 11). Строки копии пишет только её основной id (`pipedriveIds`, тикет 03); устаревший список, где проигравшая ещё жива с 0 товаров, строки победителя не удаляет.
- Почему здесь: урок ревью тикетов 09 и 11 в общем брифе волны: «после объединения в Pipedrive основная ссылка решает».
- Без него: проход со старым списком сделок стёр бы все строки победителя (мутант без проверки основного id роняет тест «после объединения»).
- Требование: [Что сделать, п. 3](../issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: проверено на одном проекте; копия победителя в другом проекте покрыта только общей логикой `mergeLinkedCopies`.

## 5. Только строки со ссылкой `deal_product`

Code: `apps/api/src/pipedrive-sync/deal-products.ts:485-506` · key lines: 488, 498, 503
```ts
  const wanted = expected.map((item) => String(item.pipedriveId))
  const current: LinkedLine[] = await trx
    .selectFrom('external_link as l')
    .innerJoin('deal_product as dp', (join) => join.on(sql<boolean>`dp.id::text = l.entity_id`))
    .select([
      'l.external_id as pipedriveId',
      'dp.id as id',
      'dp.deal_id as dealId',
      'dp.product_id as productId',
      'dp.quantity as quantity',
      'dp.unit_price as unitPrice',
      'dp.updated_at as updatedAt',
    ])
    .where('l.entity_type', '=', ENTITY)
    .where('l.source', '=', PIPEDRIVE_SOURCE)
    .where((eb) =>
      wanted.length === 0
        ? eb('dp.deal_id', '=', deal.id)
        : eb.or([eb('dp.deal_id', '=', deal.id), eb('l.external_id', 'in', wanted)]),
    )
    .forUpdate()
    .execute()
```

- Что делает: берёт строки синхронизации этой сделки и строки с id из ответа Pipedrive, где бы они ни лежали (Pipedrive переносит строки к победителю объединения). Строки без ссылки `deal_product` — ручные и строки тикета 27 со ссылкой `deal_product_field` — в выборку не попадают, поэтому их не трогает и удаление.
- Почему здесь: тикет, п. 5: «приведение состава к Pipedrive здесь трогает только строки со ссылкой `deal_product`»; тикет 27 ищет по этой ссылке дубли.
- Без него: повтор стёр бы бронь и пакеты тикета 27 (мутант без отбора по типу ссылки роняет тест «строки без ссылки deal_product»).
- Требование: [Что сделать, п. 5](../issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: индекса `external_link` по `entity_id` нет (тот же `shortcut` у `pipedriveIds`, тикет 15).

## 6. Добавить, обновить не старше, заменить, удалить

Code: `apps/api/src/pipedrive-sync/deal-products.ts:509-582` · key lines: 511, 516, 526, 527, 528, 538, 539, 558, 559, 565, 573, 574
```ts
  // Раздел DEAL_PRODUCTS_KEY — от той версии строки, что записана в CRM: версия, которая строку
  // не записала (старше или товара нет), оставляет прежнюю запись раздела.
  const previous = await unmappedSection(trx, dealPipedriveId)
  const unmapped: Record<string, unknown> = {}
  for (const item of expected) {
    const pdKey = String(item.pipedriveId)
    const keepRecord = () => {
      if (previous[pdKey] !== undefined) unmapped[pdKey] = previous[pdKey]
    }
    if (Object.keys(item.unmapped).length > 0) unmapped[pdKey] = item.unmapped
    const line = byPipedriveId.get(pdKey)
    const older =
      line !== undefined &&
      item.updatedAt !== null &&
      isNewer(new Date(line.updatedAt), item.updatedAt)
    // Записанная версия новее (у этой сделки или у другой, куда строку перенёс Pipedrive) —
    // строка остаётся как есть.
    if (older) {
      delete unmapped[pdKey]
      keepRecord()
      result.unchanged += 1
      continue
    }
    const linkedProduct = await findLinked(trx, 'product', item.productPipedriveId)

    if (line && line.dealId === deal.id && line.productId === linkedProduct) {
      // Та же строка: количество и цена; те же числа в более новой версии — только её время,
      // иначе опоздавшая версия между записанной и этой прошла бы проверку `older`.
      const same = line.quantity === item.quantity && Number(line.unitPrice) === item.unitPrice
      const newer = item.updatedAt !== null && isNewer(item.updatedAt, new Date(line.updatedAt))
      if (same && !newer) {
        result.unchanged += 1
        continue
      }
      await trx
        .updateTable('deal_product')
        .set({
          quantity: item.quantity,
          unit_price: item.unitPrice,
          updated_at: item.updatedAt ?? sql`now()`,
        })
        .where('id', '=', line.id)
        .execute()
      result.updated += 1
      continue
    }
    const productId = await catalogProduct(trx, linkedProduct)
    if (productId === null) {
      // Прежняя строка (с прежним товаром) и её запись раздела остаются до записи этой.
      delete unmapped[pdKey]
      keepRecord()
      result.pending += 1
      continue
    }
    // Товар строки не меняется (права роли приложения): строка заменяется под той же ссылкой.
    // Строка у другой сделки — Pipedrive перенёс её при объединении сделок.
    if (line) await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await insertLine(trx, projectId, deal.id, productId, item)
    if (line && line.dealId === deal.id) result.updated += 1
    else result.created += 1
  }

  const keep = new Set(wanted)
  for (const line of current) {
    if (line.dealId !== deal.id || keep.has(line.pipedriveId)) continue
    await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await trx
      .deleteFrom('external_link')
      .where('entity_type', '=', ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('external_id', '=', line.pipedriveId)
      .execute()
    result.deleted += 1
  }
```

- Что делает: версия строки Pipedrive старше записанной в CRM (`update_time` против `updated_at`) — строка остаётся как есть, и у этой сделки, и у другой, где строка уже лежит. Та же строка — количество и цена; те же числа в более новой версии сдвигают только `updated_at`, иначе опоздавшая версия между записанной и этой прошла бы проверку и перезаписала строку. Товар сменился — строка заменяется под той же ссылкой: у роли приложения есть `UPDATE` только на количество, цену и время (`0011_products.ts`), а товар строки не меняется. Товара нет в каталоге проекта или он в архиве — строка не пишется (`pending`, затем `PENDING_LINK`), прежняя остаётся. Раздел `deal_products` в `pipedrive_unmapped` сделки — от той версии, что записана в CRM: версия, которая строку не записала (старше или `pending`), оставляет прежнюю запись раздела. Строки синхронизации, которых в Pipedrive больше нет, удаляются вместе со ссылкой. Сумма сделки нигде не трогается.
- Почему здесь: тикет, п. 2–4; правило «более старый `update_time` не перезаписывает новый» — общие правила эпика (`spec.md`). Сдвиг времени при тех же числах, раздел от записанной версии и проверка версии у строки другой сделки — находки проверки отчёта (PR #341).
- Без него: старый ответ Pipedrive перезаписал бы новую строку или стёр бы скидку новой версии из раздела; старый список товаров другой сделки забрал бы строку обратно. Мутанты (`same && !newer` → `same`; без сохранения прежней записи у старой версии и у `pending`; проверка версии только у своей сделки) роняют тесты «те же числа в более новой версии…» и «старый список другой сделки…».
- Требование: [Что сделать, п. 3](../issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: у удаления строки нет времени Pipedrive — удаляет любой ответ, где строки нет. Опоздавший старый ответ может удалить строку, добавленную позже; следующий проход её вернёт. Строка `pending` не сдвигает своё время: опоздавшая версия между записанной и незаписанной может её переписать.

## 7. Что сознательно не меняли

- Сумму сделки (ADR 0003): она приходит из Pipedrive через `deals.ts`; тест сверяет `amount` и `updated_at` сделки до и после.
- `deals.ts` и чтение списка сделок: `include_fields=products_count` добавит тикет 15 (константа `DEAL_PRODUCTS_INCLUDE_FIELDS`).
- Очистку корзины (`trash/purgers.ts`): то, чему нет места в строке CRM (скидка, налог, комментарий, вариация, дробное количество), лежит в `pipedrive_unmapped` самой сделки, в разделе `deal_products` (`fields.ts`, `DEAL_PRODUCTS_KEY`) — его стирает существующая очистка строк сделки.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts apps/api/src/pipedrive-sync/fields.test.ts` — exit 0, 46 тестов; `deals.test.ts` вместе с `fields.test.ts` — exit 0, 65 тестов.
- Мутанты (9), каждый роняет `deal-products.test.ts`: сделки с 0 товаров запрашиваются; удалённые запрашиваются; проблема проекта без копии не закрывается; проблема аккаунта не закрывается; архивный товар ставится в строку; нет проверки основного id; нет отбора по типу ссылки; более старая версия перезаписывает; удаляются и строки, которые есть в Pipedrive.
- Мутанты доработки (4), каждый роняет `deal-products.test.ts`: те же числа в более новой версии не сдвигают время; старая версия пишет свою запись раздела; `pending` пишет свою запись раздела; проверка версии только у строки своей сделки.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему проход со списком, где слитая в Pipedrive сделка ещё жива и у неё 0 товаров, не стирает строки сделки-победителя, хотя ссылка слитой ведёт на ту же копию?
   - Ответ: строки копии пишет только её основной id; у копии победителя основной — победитель, и запись по id слитой ничего не делает.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:468-483`
2. Строка брони тикета 27 лежит в той же сделке. Почему повтор с пустым составом Pipedrive её не удаляет?
   - Ответ: выборка строк к удалению идёт через ссылку типа `deal_product`, а у строки брони ссылка `deal_product_field`.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:485-506`
3. У строки в Pipedrive сменился товар на тот, которого нет в каталоге проекта. Что остаётся в CRM?
   - Ответ: прежняя строка с прежним товаром и открытая блокирующая `PENDING_LINK` строк сделки; заменится, когда товар появится в каталоге.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:509-582`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг (56f46474..b349e3d2): находки первого круга исправлены.
>
> - `deal-products.ts:537-542` — более новая версия с теми же количеством и ценой сдвигает `updated_at` строки; сценарий T2 → T3 (скидка 5) → опоздавшая 2025-04-20 (q=9) повторён: q=3, время T3, скидка осталась. Тест в `deal-products.test.ts`.
> - `deal-products.ts:511,526-530,556-561` — раздел `deal_products` берётся от записанной версии; более старая и незаписанная (`pending`) оставляют прежний.
> - `deal-products.ts:526` — проверка «старше записанной» до всех веток; старый список другой сделки не забирает строку (тест).
>
> Act on: ничего.
>
> Noted (признанные долги, названы в «Результат» и Code story): строка `pending` не сдвигает своё время; у удаления строки нет времени Pipedrive. Регрессий в объединении и переносе сделок нет.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run deal-products.test.ts fields.test.ts` exit 0 (46), `story-check` exit 0; мутанты `:539`, `:526`, `:527-528`, `:558-559` красные.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца; сдвигает ли Pipedrive `update_time` строки при объединении сделок — токена нет.
>
> Could not verify: полный pnpm test локально — только CI по правилу владельца.
