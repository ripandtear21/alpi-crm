# Товары сделок

Type: task
Status: open
Blocked by: 11
Source: решение владельца 2026-12-04 (перенос товаров; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»); docs/research/pipedrive-sync.md (раздел 2: `GET /api/v2/deals/products?deal_ids=…`, до 100 сделок за запрос)

## Что сделать

`apps/api/src/pipedrive-sync/deal-products.ts`:

1. Товары сделок пачками по 100 сделок (`/api/v2/deals/products?deal_ids=…`) — только сделки с `products_count > 0`.
2. Строка `deal_product` (`packages/db/migrations/0011_products.ts:42-54`): товар по ссылке (каталог — тикет 07), количество, цена; ссылка `deal_product`.
3. Повтор — строки сделки приводятся к составу Pipedrive: новые добавляются, изменённые обновляются, удалённые в Pipedrive удаляются. Сумма сделки не пересчитывается (ADR 0003) — она приходит из Pipedrive.
4. Товар, которого нет в каталоге проекта, — проблема `PENDING_LINK`.

## Where in code

- `apps/api/src/pipedrive-sync/deal-products.ts` (новое) и тест

## Done when

- [ ] Тест (поддельный Pipedrive): у сделки два товара — две строки с количеством и ценой; сумма сделки не изменилась.
- [ ] Тест: один товар удалён в Pipedrive — строка удалена; повтор без изменений — без изменений.
- [ ] Тест: запрос идёт пачкой по 100 сделок, сделки без товаров не запрашиваются.
- [ ] Тест: `webhook_event` пуст.
- [ ] `pnpm verify` зелёный.

## Результат
