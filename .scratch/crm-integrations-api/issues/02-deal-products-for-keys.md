# Строки товаров сделки и каталог товаров ключу API

Type: task
Status: claimed 2026-12-21T22:08Z
Branch: crm-integrations-api/02
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — строки товаров сделки, чтение и запись; пункт 8 — бронь, оплаты, пакеты — строки товаров, полей нет); .scratch/crm-integrations-api/spec.md («API по пробелам», 02); docs/research/integrations/catalogue.md (3.2 — `POST /deals/{id}/products`, «Пакет»; 5.1 риск 5); docs/research/integrations/payments.md (paymentwebpage, franch-wayforpay); docs/setup/alpi-start-fields.md («Пакет» — товар); после эпика `crm-filters` (spec.md, первый абзац); после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. Каталог товаров ключу (`apps/api/src/products/products.ts:155-170`, новый `apps/api/src/products/openapi.ts`):
   - `GET /v1/products[?includeArchived=true]` — `keyRoute`, массив `ProductSummary` (по умолчанию без архивных; экран настроек передаёт `includeArchived=true`, если ему нужны архивные), право «товары: смотреть»;
   - `GET /v1/products/{id}` — один товар, нет — `404 PRODUCT_NOT_FOUND`;
   - `POST /v1/products` и `PUT /v1/products/{id}` остаются только для сессии.
2. Строки товаров сделки ключу (`apps/api/src/deals/deals.ts:1418-1427`, логика — `apps/api/src/deals/lines.ts`, описание — новый `apps/api/src/deals/lines-openapi.ts`; схемы сделки импортируются из `apps/api/src/deals/openapi.ts` без правки файла):
   - `POST /v1/deals/{id}/products` — `{ productId, quantity, unitPrice? }`, ответ `201` — сделка;
   - `PUT /v1/deals/{id}/products/{lineId}` — `{ quantity?, unitPrice? }`, ответ — сделка;
   - `DELETE /v1/deals/{id}/products/{lineId}` — `204`;
   - права и проверки — прежние (`writableDeal`, `PRODUCT_ARCHIVED`, `PRICE_REQUIRED`, `LINE_NOT_FOUND`); `Idempotency-Key` у `POST`.
3. Строки сумму сделки не меняют (ADR 0003); `POST /v1/deals/{id}/apply-products-total` остаётся только для сессии.
4. Автор изменения строк в истории сделки (`change_log`, поле `products`) и в журнале — ключ.
5. **Бронь, оплаты, пакеты — строки товаров** (решение владельца 2026-12-04): отдельных полей под них нет и тикет их не заводит. Строка товара в ответе сделки (`products[]`) получает `createdAt` — время добавления строки (`deal_product.created_at`); сейчас схема строки его не отдаёт (`apps/api/src/deals/openapi.ts:170-178`) — проверить по коду и добавить. Это и есть «дата брони» для сервисов оплат (решение агента, подтверждено владельцем 2026-12-04; у перенесённых сделок время строки «Бронь» — «Дата брони» из Pipedrive, `crm-pipedrive-sync/27`). Поля платёжной страницы («Страница оплаты», «Сделка WFP» и подобные) — не строки товаров: это обычные пользовательские поля сделки, перенесённые 1:1 (решение владельца 2026-12-04, `crm-pipedrive-sync/08`); тикет их не трогает.

## Where in code

- `apps/api/src/products/**` (`products.ts`, `openapi.ts` — новое, тесты)
- `apps/api/src/deals/deals.ts` — только маршруты строк товаров
- `apps/api/src/deals/lines.ts`, `apps/api/src/deals/lines-openapi.ts` — новое (схема строки с `createdAt`; если ответ сделки берёт её из `apps/api/src/deals/openapi.ts` и без правки этого файла не обойтись — 02 идёт после 04, отметить в «Результат»)
- `apps/api/src/deals/lines-api-key.test.ts` — новое, по образцу `apps/api/src/deals/api-key.test.ts`
- `apps/web/src/routes/settings/products-api.ts`, `fake-products-api.ts` — только если экран настроек передаёт `includeArchived`

## Done when

- [ ] Тест ключом на embedded PostgreSQL: ключ с «товары: смотреть» читает каталог без архивных и с `includeArchived=true`; без права — `403`; `POST /v1/products` ключом — `403 API_KEY_NOT_ALLOWED`.
- [ ] Тест ключом: добавить строку с ценой из каталога и своей ценой, изменить количество, удалить; сумма сделки не меняется; история сделки пишет автора-ключ; архивный товар — `422 PRODUCT_ARCHIVED`.
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; ключ с охватом «свои» на сделке менеджера — `404`, как в `api-key.test.ts`.
- [ ] Тест повтора: `POST` строки с тем же `Idempotency-Key` не создаёт вторую строку, ответ с `Idempotent-Replayed: true`.
- [ ] Тест изоляции: товар и сделка проекта A ключом проекта B — `404`; товар проекта A в строку сделки проекта B не добавляется.
- [ ] Тест ключом: бронь и пакет — две строки товаров сделки («Бронь» и товар пакета) с `createdAt`; пользовательские поля сделки не меняются, новых полей нет.
- [ ] Экран «Товари» и блок товаров карточки сделки работают как раньше (их тесты проходят).
- [ ] `GET /v1/openapi.json` описывает пять маршрутов.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — запись данных ключом, охват изменения сделки.

## Результат
