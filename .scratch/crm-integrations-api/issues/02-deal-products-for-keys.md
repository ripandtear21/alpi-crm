# Строки товаров сделки и каталог товаров ключу API

Type: task
Status: done 2026-12-21T22:59Z
PR: #377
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
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/store.ts` — `createdAt` у строки товара (бриф)
- `apps/web/src/components/filter-menu/filter-menu-api.ts`, `apps/web/src/routes/deals/$dealId/deal-card-api.ts`, `apps/api/src/deals/api-key.test.ts` — вне первого перечня, разрешены по ранней проверке
- `apps/web/src/routes/settings/products-api.test.ts` — новое; `apps/api/src/deals/lines.test.ts`
- `apps/api/src/history/undo/engine.ts`, `apps/api/src/history/key-undo/key-undo.test.ts`, `apps/web/src/locales/uk/history.json`, `apps/web/src/locales/ru/history.json` — доработка после ревью: откат строки, добавленной ключом

## Done when

- [ ] Тест ключом на embedded PostgreSQL: ключ с «товары: смотреть» читает каталог без архивных и с `includeArchived=true`; без права — `403`; `POST /v1/products` ключом — `403 API_KEY_NOT_ALLOWED`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Тест ключом: добавить строку с ценой из каталога и своей ценой, изменить количество, удалить; сумма сделки не меняется; история сделки пишет автора-ключ; архивный товар — `422 PRODUCT_ARCHIVED`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; ключ с охватом «свои» на сделке менеджера — `404`, как в `api-key.test.ts`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Тест повтора: `POST` строки с тем же `Idempotency-Key` не создаёт вторую строку, ответ с `Idempotent-Replayed: true`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Тест изоляции: товар и сделка проекта A ключом проекта B — `404`; товар проекта A в строку сделки проекта B не добавляется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Тест ключом: бронь и пакет — две строки товаров сделки («Бронь» и товар пакета) с `createdAt`; пользовательские поля сделки не меняются, новых полей нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] Экран «Товари» и блок товаров карточки сделки работают как раньше (их тесты проходят).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] `GET /v1/openapi.json` описывает пять маршрутов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/products apps/api/src/deals apps/api/src/middleware/mirror-mode.test.ts apps/web/src/routes/settings/products apps/web/src/routes/deals apps/web/src/components/filter-menu` exit 0 · mac - · d956de29fec6e325cca95d361de5fea7848efcce
  - evidence: review pass · PR #377 · - - · 434b27c20bcc124974a993e0e6d597d04e901c08
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50919039812 · ci - · 434b27c20bcc124974a993e0e6d597d04e901c08

Проверка: max-review и линза безопасности (`security`) — запись данных ключом, охват изменения сделки.

## Результат

- Ключ API читает каталог: `GET /v1/products` и `GET /v1/products/{id}`, право «товары: смотреть». Создание и изменение товара — только сессия (`apps/api/src/products/products.ts`, `openapi.ts`).
- Ключ добавляет, меняет и удаляет строки товаров сделки: `POST /v1/deals/{id}/products`, `PUT` и `DELETE /v1/deals/{id}/products/{lineId}` (`apps/api/src/deals/lines-openapi.ts`). Логика, права и коды — прежние, из `lines.ts`: одна функция для сессии и ключа. Сумма сделки не меняется; `apply-products-total` ключу закрыт.
- У строки товара в ответе сделки есть `createdAt` — `deal_product.created_at`. Изменение строки его не сдвигает. Он же попал в снимки поля `products` в истории сделки; у старых записей истории его нет.
- `POST` поддерживает `Idempotency-Key`: повтор и два одновременных запроса дают одну строку.
- В проекте-зеркале Pipedrive изменение строк ключом — `409 PROJECT_MIRROR_READ_ONLY`, как у остальных записей сделки. Код для этого не менялся.
- Строка, добавленная ключом, учтена в операции истории (`history_operation_created`) — по этой записи откат ключа за период находит созданное ключом. Изменение и удаление строк ключом этот откат не возвращает: поля `products` он не знает.

Откат ключа за период (доработка после ревью, `apps/api/src/history/undo/engine.ts`):

- Ошибка: откат удалял строку, добавленную ключом, и сам писал `products` в историю сделки. Потом он принимал эту запись за чужую позднюю правку, и отчёт показывал «змінено після» с самим администратором, хотя предпросмотр обещал «не відкочується».
- Теперь поздней правкой не считаются записи самого отката, и причины в отчёте и предпросмотре совпадают. Правка другого пользователя по-прежнему даёт «змінено після». Оба случая — в `apps/api/src/history/key-undo/key-undo.test.ts`, строку добавляет настоящий `POST` ключом.
- У поля `products` в отчёте отката есть подпись: «товари» и «товары» (`history.json`, uk и ru), со строчной буквы, как соседние.

Умолчание каталога:

- `GET /v1/products` без параметра больше не отдаёт архивные товары — ни ключу, ни сессии, как велит тикет. Экран «Товари», карточка сделки и условия фильтра теперь передают `includeArchived=true` и получают то же, что раньше. Карточку пришлось править тоже: у неё с экраном «Товари» общий кэш, и короткий список скрыл бы там архив.
- Вкладка со старым клиентом, открытая во время выкладки, не увидит архивных товаров до перезагрузки.

Тест адресов запроса каталога у трёх клиентов — новый `apps/web/src/routes/settings/products-api.test.ts`.

Файлы сверх первого «Where in code»: `apps/api/src/deals/openapi.ts` (`createdAt` в схеме строки, экспорт примера сделки; 02 шёл после 04), `apps/api/src/deals/store.ts` (`createdAt` в ответе) и три файла, разрешённые по ранней проверке, — `filter-menu-api.ts`, `deal-card-api.ts`, `deals/api-key.test.ts`.

Изменённые ожидания прежних тестов:

- `deals/lines.test.ts` — в строке товара появился `createdAt`; проверки неверного тела убраны: те же шесть есть в `lines-api-key.test.ts`, там их проходят и ключ, и сессия.
- `products/products.test.ts` — архивный товар в списке только с `includeArchived=true`.
- `deals/api-key.test.ts` — три маршрута строк товаров убраны из закрытых ключу; в перечне открытых `/products` пропускается, как `/notes`: эти маршруты проверяет `lines-api-key.test.ts`.

Решено без владельца, подтверждено владельцем 2026-12-22 («Да, принять все», оставить как есть): право «товары: смотреть» для добавления строки не требуется, достаточно «сделки: изменять». Роль без доступа к каталогу, зная id товара, добавит строку и увидит в ответе название и цену товара. Для сессии так было и раньше, тикет велит оставить права прежними; тест закрепляет это и для ключа.

Расхождения тикета с кодом:

- Неверный `includeArchived` отвечает `400 INVALID_INPUT` с `details.path`, как в тикете 01; неверное тело строки — `400 INVALID_DEAL`, как у остальных маршрутов сделок.
- Номера строк в тикете устарели.
