# Товары сделок

Type: task
Status: done 2026-12-13T23:15Z
PR: #341
Branch: crm-pipedrive-sync/12
Blocked by: 11, 29
Source: решение владельца 2026-12-04 (перенос товаров; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»); docs/research/pipedrive-sync.md (раздел 2: `GET /api/v2/deals/products?deal_ids=…`, до 100 сделок за запрос)

## Что сделать

`apps/api/src/pipedrive-sync/deal-products.ts`:

1. Товары сделок пачками по 100 сделок (`/api/v2/deals/products?deal_ids=…`) — только сделки с `products_count > 0`.
2. Строка `deal_product` (`packages/db/migrations/0011_products.ts:42-54`): товар по ссылке (каталог — тикет 07), количество, цена; ссылка `deal_product`.
3. Повтор — строки сделки приводятся к составу Pipedrive: новые добавляются, изменённые обновляются, удалённые в Pipedrive удаляются. Сумма сделки не пересчитывается (ADR 0003) — она приходит из Pipedrive.
4. Товар, которого нет в каталоге проекта, — проблема `PENDING_LINK`.
5. Бронь и пакеты из полей Pipedrive (ответ владельца B 2026-12-04) — строками товаров делает тикет 27 своей ссылкой; приведение состава к Pipedrive здесь трогает только строки со ссылкой `deal_product` и не удаляет строки тикета 27.

## Where in code

- `apps/api/src/pipedrive-sync/deal-products.ts` (новое) и тест
- общие помощники удаления, объединения, владельца и проблем — из тикета 29, не копировать из contacts.ts/deals.ts

## Done when

- [ ] Тест (поддельный Pipedrive): у сделки два товара — две строки с количеством и ценой; сумма сделки не изменилась.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · e034c1a1c8062b56d3fbbf2f3acbe2396cb6998d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · d38b9808993a40e8166a3540bdafe59e7ef05fc1
- [ ] Тест: один товар удалён в Pipedrive — строка удалена; повтор без изменений — без изменений.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · e034c1a1c8062b56d3fbbf2f3acbe2396cb6998d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · d38b9808993a40e8166a3540bdafe59e7ef05fc1
- [ ] Тест: запрос идёт пачкой по 100 сделок, сделки без товаров не запрашиваются.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · e034c1a1c8062b56d3fbbf2f3acbe2396cb6998d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · d38b9808993a40e8166a3540bdafe59e7ef05fc1
- [ ] Тест: `webhook_event` пуст.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · e034c1a1c8062b56d3fbbf2f3acbe2396cb6998d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · d38b9808993a40e8166a3540bdafe59e7ef05fc1
- [ ] Тест: строка товара без ссылки `deal_product` (её пишет тикет 27) при повторе не удаляется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · e034c1a1c8062b56d3fbbf2f3acbe2396cb6998d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deal-products.test.ts` exit 0 · mac - · d38b9808993a40e8166a3540bdafe59e7ef05fc1
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49176991193 · ci - · b349e3d28dc64d684e68229d6f195c1b25907425

## Результат

- `apps/api/src/pipedrive-sync/deal-products.ts`: `toDealProduct` (строка `/api/v2/deals/products` в вид CRM), `fetchDealProducts` (пачки по `DEAL_PRODUCTS_BATCH = 100` сделок; спрашиваются только живые сделки с `products_count > 0` или без `products_count`), `writeDealProducts` (запись по ответу `fetchDealProducts` для тех же сделок). Тест — `deal-products.test.ts`.
- Строки пишутся в проект живой копии сделки (сделки пишет `deals.ts` раньше). Копия в корзине — не копия. Ссылка слитой сделки, которая ведёт на копию победителя, строк не трогает: пишет только основной id копии (`pipedriveIds`). Сделка удалена в Pipedrive — строки не трогаются (уходят со сделкой), проблемы её строк закрываются.
- Строка CRM — `deal_product` со ссылкой `deal_product` (id строки Pipedrive): товар каталога по ссылке `product`, количество, цена за единицу (`item_price`), `created_at` и `updated_at` — `add_time` и `update_time` Pipedrive (их роль приложения вставляет сама). Сумма сделки не меняется (ADR 0003).
- Повтор приводит состав к Pipedrive: новые строки добавляются; версия строки Pipedrive старше записанной (`update_time` против `updated_at` строки) ничего не меняет — и у своей сделки, и у другой, где строка уже лежит; количество и цена обновляются, а те же числа в более новой версии сдвигают только `updated_at` строки (иначе опоздавшая версия между ними перезаписала бы строку); товар сменился — строка заменяется под той же ссылкой (товар строки роль приложения не меняет); строка, которой нет в Pipedrive, удаляется вместе со ссылкой. У сделки с `products_count = 0` строки синхронизации удаляются без запроса. Строки без ссылки `deal_product` (ручные и строки тикета 27 со ссылкой `deal_product_field`) не трогаются. Строку, перенесённую Pipedrive к победителю объединения (с той же или более новой версией), синхронизация переносит к копии победителя.
- Запись раздела `deal_products` в `pipedrive_unmapped` — от версии строки, записанной в CRM: версия, которая строку не записала (старше записанной или товара нет в каталоге), оставляет прежнюю запись.
- Долг: строка, которую не записали (товара нет в каталоге), не сдвигает своё время, и опоздавшая версия между записанной и незаписанной может её переписать; удаление строки времени Pipedrive не несёт — опоздавший старый ответ может удалить строку, добавленную позже (следующий проход вернёт).
- Товара нет в каталоге проекта или он в архиве (триггер `deal_product_active` не ставит архивный товар в строку) — `PENDING_LINK` с `entity = deal_product` в проекте сделки, блокирующая: строка не пишется, прежняя строка остаётся. Живой копии сделки нет ни в одном проекте — такая же проблема аккаунта (без проекта). Закрывается, когда все строки сделки записаны, сделка удалена или в проекте больше нет её копии.
- Решено без владельца, подтвердить: проблема строк ключена id сделки Pipedrive, а не id строки — её исправляют в сделке, и так её можно закрыть, когда строка ушла из сделки.
- Решено без владельца, подтвердить: скидка, налог, комментарий, вариация, отключённая строка и количество, которое не целое от 1 до 1 000 000, в строку CRM не ложатся (вариации и скидки — вне MVP). (В части скидки, налога, примечания и дробного количества — отменено 2026-12-24, 13.0.5, тикет crm-deals/22: в строке CRM для них есть место; переносить их начнёт crm-pipedrive-sync/36, до него загрузка работает как описано здесь.) (Отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/36: скидка, налог, примечание и дробное количество переносятся; вариация, отключённая строка и отрицательная цена — по-прежнему здесь.) Количество округляется вверх (отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/36: не округляется, хранится до 6 знаков), цена вне пределов — 0; исходные значения — в `pipedrive_unmapped` сделки, раздел `deal_products` (`DEAL_PRODUCTS_KEY`, `fields.ts`). Цена строки — до скидки.
- Для тикета 15: список сделок нужно читать с `include_fields=products_count` (`DEAL_PRODUCTS_INCLUDE_FIELDS`; с тикета 36 — `DEAL_INCLUDE_FIELDS` в `entities.ts`), иначе за товарами спрашиваются все сделки. Записи `change_log`, `webhook_event` нет (тест).
