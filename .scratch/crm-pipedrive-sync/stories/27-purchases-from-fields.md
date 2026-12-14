# Code story — crm-pipedrive-sync 27: Бронь и пакеты из полей Pipedrive — строками товаров сделки

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 27 · PR: - · Language: ru

## 1. Что было не так

Поля «Пакет», «Пакет послуг», «Дата брони» и «Після броні» тикет 08 в проекте не заводит, их значения лежали только в `pipedrive_unmapped` сделки. По ответу владельца B бронь и пакеты — покупки внутри сделки, то есть строки товаров; в CRM их не было ни в карточке, ни в составе сделки.
- Требование: [Что сделать](../issues/27-purchases-from-fields.md#что-сделать)

## 2. Строки из полей пишет запись товаров сделок, в той же транзакции копии

Code: `apps/api/src/pipedrive-sync/deal-products.ts:626-637` · key lines: 628, 629, 630, 635
```ts
  await writeUnmappedSection(trx, 'deal', String(dealPipedriveId), DEAL_PRODUCTS_KEY, unmapped)
  // Строки из полей — после строк Pipedrive: дубль товара строки Pipedrive не создаётся.
  if (fieldLines) {
    const counts = await fieldLines.write(trx, projectId, deal.id, dealPipedriveId)
    for (const k of ['created', 'updated', 'deleted', 'unchanged', 'pending'] as const) {
      result[k] += counts[k]
    }
  }
  if (result.pending > 0) issues.raise.push({ ...key, blocking: true })
  else issues.resolve.push(key)
  return result
}
```

- Что делает: `writeLines` уже нашёл живую копию сделки, проверил, что её ссылка — основной id (не слитая сделка), и заблокировал строку сделки. После строк Pipedrive он зовёт `FieldLines.write` из `purchases.ts`; счёт строк из полей ложится в тот же итог, и ждущая строка из поля поднимает ту же `PENDING_LINK` строк сделки, что и строка Pipedrive.
- Почему здесь: общий бриф волны — «строки товаров сделки пиши через deal-products.ts; удалённая или ждущая строка должна вести себя так же, как строки каталога (долг 8 тикета 16)». Тикет называет `deal-products.ts` только для чтения; бриф волны новее и называет его общим файлом тикета 27 — правка минимальная и названа в «Результате».
- Без него: строки из полей нужно было бы писать отдельным проходом по проектам — копией выбора копии, блокировки и проблемы, которые ревью прошлых волн отклоняло; общая проблема строк сделки закрывалась бы одной записью и открывалась другой.
- Требование: [Что сделать, п. 7](../issues/27-purchases-from-fields.md#что-сделать)
- Риски и пробелы test-ов: проблема строк сделки одна на сделку — по ней не видно, ждёт строка Pipedrive или строка из поля.

## 3. Строки из полей есть и у сделки без товаров Pipedrive

Code: `apps/api/src/pipedrive-sync/deal-products.ts:385-396` · key lines: 390, 391
```ts
  fieldLines: FieldLines | undefined,
): Promise<DealProductsWrite[]> {
  const pdId = deal.pipedriveId
  const issues = newIssues()
  const writes: DealProductsWrite[] = []
  const fromFields = deal.deleted ? 0 : (fieldLines?.count(pdId) ?? 0)
  const wanted = expected.length + fromFields
  let copies = 0
  for (const [projectId, view] of views) {
    const live = !deal.deleted && view.live.has(pdId)
    if (live) copies += 1
    if (!live) {
```

- Что делает: `settleDeal` раньше пропускал сделку без строк Pipedrive и без строк синхронизации; теперь «есть что писать» считает и строки из полей. Тот же счёт решает проблему аккаунта, когда живой копии сделки нет нигде. Отбор `lined` (`projectView`) считает строки обоих типов ссылок, поэтому сделка, у которой поля очистили, тоже проходит запись и её строки удаляются.
- Почему здесь: `settleDeal` — место, где тикет 12 решает, в какие проекты идти и когда поднимать проблему аккаунта.
- Без него: у большинства сделок с пакетом нет товаров Pipedrive — строки из полей не писались бы вовсе (мутант роняет 8 тестов).
- Требование: [Что сделать, пп. 1–2](../issues/27-purchases-from-fields.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 4. Пишется только версия сделки, записанная в CRM

Code: `apps/api/src/pipedrive-sync/purchases.ts:222-231` · key lines: 228, 229, 230
```ts
  const counts = zero()
  const deal = await trx
    .selectFrom('deal')
    .select(['updated_at', 'currency'])
    .where('id', '=', dealId)
    .executeTakeFirstOrThrow()
  if (!sameTime(purchases.version, deal.updated_at)) {
    counts.unchanged = purchases.lines.length
    return counts
  }
```

- Что делает: строки из полей пишутся, только если `update_time` записи Pipedrive равен `deal.updated_at` копии — то есть `deals.ts` эту версию записал. Опоздавший старый ответ и более новая версия, которую `deals.ts` не записал из-за блокирующей проблемы сделки, строк не меняют.
- Почему здесь: spec, «Идемпотентность» — «более старый `update_time` не перезаписывает новый»; spec, «Конфликты» — запись, нарушившая правило CRM, «не меняется частично». Удаление строки из поля несёт время сделки — так долг 8 тикета 16 у строк из полей не повторяется.
- Без него: опоздавший ответ со старыми полями удалил бы строку, добавленную позже (мутант роняет тест «повтор»).
- Требование: [Done when, п. 5](../issues/27-purchases-from-fields.md#done-when)
- Риски и пробелы test-ов: `deal.updated_at` у копии в зеркале пишет только синхронизация; если что-то другое сдвинет его, строки из полей будут ждать следующей версии сделки.

## 5. Без дублей со строками Pipedrive

Code: `apps/api/src/pipedrive-sync/purchases.ts:293-302` · key lines: 293, 300
```ts
    if (pdNames.has(nameKey(line.name))) continue
    let product = catalog.get(nameKey(line.name))
    if (!product) {
      product = await createProduct(trx, projectId, line.name, line.productLink)
      catalog.set(nameKey(line.name), product)
    }
    // Товар уже в строке Pipedrive или в другой строке из полей этой сделки — без дубля.
    if (pdProducts.has(product.id) || taken.has(product.id)) continue
    taken.add(product.id)
    keep.add(line.key)
```

- Что делает: строка Pipedrive этого товара (тот же товар или то же название без регистра и пробелов) у сделки уже есть — строка из поля не создаётся, а прежняя строка из поля удаляется, потому что её ключ не попал в `keep`. Тот же товар в «Пакете» и «Пакете послуг» — одна строка.
- Почему здесь: тикет, п. 3. Сравнение по названию нужно, когда товар «pro» завела синхронизация, а потом каталог Pipedrive принёс свой «PRO»: товары разные, покупка одна.
- Без него: «PRO» из поля и «PRO» из товаров Pipedrive стояли бы в сделке дважды (мутанты по названию и по товару красные).
- Требование: [Что сделать, п. 3](../issues/27-purchases-from-fields.md#что-сделать), [Done when, п. 4](../issues/27-purchases-from-fields.md#done-when)
- Риски и пробелы test-ов: одна строка на товар у полей — решено без владельца, записано в «Результате».

## 6. Бронь: ссылка по полю, время — полночь даты брони

Code: `apps/api/src/pipedrive-sync/purchases.ts:156-167` · key lines: 158, 161, 164
```ts
  // Ссылка строки брони — по полю, которое её дало: дата появилась или ушла — строка заводится
  // заново со своим временем (`created_at` роль приложения не меняет).
  const booking = bookingKey ?? yesKey
  if (booking !== null) {
    lines.push({
      key: `${pd.id}:${booking}:${BOOKING}`,
      name: BOOKING_PRODUCT,
      productLink: BOOKING,
      bookedOn,
    })
  }
  return { pipedriveId: pd.id, version: updatedAt, lines }
```

- Что делает: «Дата брони» заполнена или «Після броні» = «Так» — одна строка «Бронь». Ссылка строки берёт ключ «Дати брони», если дата есть, иначе ключ «Після броні». При записи `created_at` — полночь даты в `project.timezone` (`midnight`), без даты — `update_time` сделки; дата сменилась — строка заменяется под той же ссылкой.
- Почему здесь: тикет, п. 2, и решение владельца 2026-12-04 — время «Брони» — дата брони. Тикет предлагал писать время функцией `pipedrive_apply_source_times`, но `deal_product.created_at` роль приложения вставляет сама и в белом списке функции его нет (`0059_pipedrive_sync_model.ts`, комментарий к `SOURCE_TIMES`): время пишется прямо в INSERT.
- Без него: дата брони, добавленная позже флага «Так», не попала бы во время строки — `created_at` роль приложения не меняет.
- Требование: [Что сделать, п. 2](../issues/27-purchases-from-fields.md#что-сделать), [Done when, п. 3](../issues/27-purchases-from-fields.md#done-when)
- Риски и пробелы test-ов: вид значения поля даты и варианта «Так» взят из документации и аудита полей (`docs/research/pipedrive-fields-audit.md`), настоящий ответ Pipedrive не проверен — токена нет.

## 7. Реестр передаёт строки из полей записи товаров сделок

Code: `apps/api/src/pipedrive-sync/entities.ts:712-714` · key lines: 712, 714
```ts
      const fields = await ctx.fields('deal')
      const write = (batch: unknown[]) =>
        writeDealProducts(ctx.db, batch, itemsOf(batch), purchaseLines(batch, fields))
```

- Что делает: запись товаров сделок реестра строит строки из полей для той же пачки сделок по описаниям полей сделки. Эту запись вызывают загрузка, опрос (после изменённых сделок), перечитывание сделки по id и ночная сверка (товары всех сделок), так что отдельной сущности в реестре нет. `needs` товаров сделок получил `deal_fields`, чтобы список описаний не отпускался до записи.
- Почему здесь: тикет, п. 7 — «вызов — через реестр entities.ts после товаров сделок; опрос подхватывает изменения сделок».
- Без него: строки из полей не писались бы ни загрузкой, ни опросом.
- Требование: [Что сделать, п. 7](../issues/27-purchases-from-fields.md#что-сделать)
- Риски и пробелы test-ов: опрос и сверка с полями брони тестом не прогнаны — тест идёт через ту же запись реестра (`entityDef('deal_product').write`), которую они вызывают.

## 8. Что сознательно не меняли

- `poll.ts`, `reconcile.ts`, `load.ts` не правились: все они уже пишут товары сделок через реестр.
- Поля платёжной страницы («Страница оплаты», «Сделка WFP» и другие) этот код не читает — их заводит тикет 08; тест проверяет, что строк по ним нет, а значения лежат в полях сделки.
- Миграции нет: тип ссылки `deal_product_field` уже есть (`links.ts`), права на `product` и `deal_product` у роли приложения — тоже.

## 9. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/purchases.test.ts` — exit 0, 11 тестов (реестр, поддельный Pipedrive, настоящий PostgreSQL, запись ролью приложения).
- `pnpm vitest run` по `deal-products.test.ts`, `entities.test.ts`, `load.test.ts`, `poll.test.ts`, `reconcile.test.ts`, `leads.test.ts`, `fields.test.ts`, `deals.test.ts` — exit 0, 166 тестов; `jobs.test.ts`, `rates.test.ts`, `cli/pipedrive-sync.test.ts` — exit 0, 43 теста.
- 12 мутантов в копии дерева (версия, дубль по названию и по товару, время брони, удаление убранного варианта, вызов из `writeLines`, счёт строк из полей, цена, регистр названия, ожидающая строка — сохранение и счёт, отбор `lined`) — каждый роняет `purchases.test.ts`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Опрос прислал старую версию сделки, где «Пакет послуг» пуст, а в CRM уже записана более новая с VIP. Что станет со строкой VIP?
   - Ответ: ничего: `update_time` записи не равен `deal.updated_at` копии, `writePurchases` возвращается до чтения строк.
   - Строки: `apps/api/src/pipedrive-sync/purchases.ts:222-231`
2. У сделки была только «Після броні» = «Так», потом менеджер заполнил «Дату брони». Почему строка «Бронь» не остаётся прежней?
   - Ответ: ключ ссылки строки берётся от поля даты, если она есть, — у строки новая ссылка, прежняя удаляется, новая вставляется с полночью даты; обновить `created_at` роль приложения не может.
   - Строки: `apps/api/src/pipedrive-sync/purchases.ts:156-167`
3. Почему строка из поля, ждущая неизвестный вариант, держит ту же проблему, что строка Pipedrive без товара в каталоге?
   - Ответ: её счёт `pending` складывается в итог `writeLines`, а проблема строк сделки поднимается по общему итогу после обеих частей.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:626-637`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> Проверка отчёта исполнителя тикета 27 (бронь и пакеты из полей Pipedrive → строки товаров сделки) на 1b08a1e1: все утверждения подтвердились.
>
> Act on: ничего.
>
> Consider:
> - Раньше сделка без add_time и update_time не мешала записи своих строк товаров из Pipedrive. Теперь для неё `purchaseLines` (`purchases.ts:130`, `:177`) даёт ошибку FORMAT, и её обычные строки тоже не пишутся. В failed уходит только эта сделка (`entities.ts:719-727`), остальная пачка не теряется. `deals.ts` такую сделку и раньше не записывал. Это допустимо.
> - Строки из полей пишутся, только если `deal.updated_at` копии равен update_time записи Pipedrive (`purchases.ts:228`). Если тикеты 19 или 24 сдвинут `deal.updated_at`, строки будут ждать следующей версии сделки. Риск назван в Code story (раздел 4).
>
> Noted:
> - Поведение обычных строк Pipedrive не изменилось. Строки из полей удаляются только по ссылке `deal_product_field` (`purchases.ts:344-353`). Сделка, у которой есть только строки из полей, проходит `writeLines` с пустым ожидаемым списком (`deal-products.ts:402`), и чужие строки не теряются.
> - Часовой пояс брони берётся из `project.timezone` (`purchases.ts:377`), как требуют spec (`spec.md:49`) и тикет. Тест проверяет пояса Europe/Kyiv и UTC.
> - Товар без цены разрешён spec (`spec.md:270`). Оба отклонения обоснованы:
>   - `created_at` пишется прямо в INSERT, потому что этого столбца нет в `SOURCE_TIMES` (`0059:47-51`);
>   - правку `deal-products.ts` требует бриф волны.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run` purchases/deal-products/entities exit 0 (37 тестов), load/poll/reconcile/leads/fields/deals/cli exit 0 (157 тестов), `story-check` exit 0. Семь мутантов красные: `purchases.ts:228`, `:293`, `:305`, `:345`, `deal-products.ts:628`, пояс UTC, `settleDeal`. Evidence-коммит 44d1900e в ветке. CI `ci-ok` зелёный на 1b08a1e1.
> Не удалось проверить: настоящий формат полей «Дата брони» и «Після броні» — токена нет. Полный `pnpm test` локально не запускался: по правилу владельца его гоняет только CI.
