# Строки товаров сдвигают время изменения сделки

Type: task
Status: done 2026-12-22T01:12Z
PR: #389
Branch: crm-integrations-api/20
Blocked by: 19
Source: ответ владельца 2026-12-22 «Да, принять все» (передан сессией worfy master) на вопрос 6 финального отчёта эпика; находка тикета 15 (PR #382)

Бронь и оплата записываются строкой товара. Заметка, файл, метка и выполнение задачи сдвигают `updatedAt` сделки, а строка товара — нет. Сервис, который забирает сделки «изменённые с прошлого раза», оплату не заметит.

## Что сделать

1. Добавление, изменение и удаление строки товара сдвигают `deal.updated_at` — у сессии, у ключа API и при откате изменений, который добавляет или удаляет строки.
2. Перенос и синхронизация с Pipedrive (`apps/api/src/pipedrive-sync/**`) времени сделки из-за строк не меняют: там `updated_at` приходит из Pipedrive и по нему сверяются изменения. Проверить тестом. Seed и слияние сделок ведут себя как раньше; если меняются — назвать в «Результате».
3. Повтор с тем же `Idempotency-Key`, отказ (404, 409, 422) и запрос, который ничего не изменил, время не сдвигают.
4. Место правки выбирает исполнитель: код маршрутов (`changeLines` в `apps/api/src/deals/lines.ts`) или триггер, как в `packages/db/migrations/0040_deal_touch.ts`. Предпочтительно без миграции. (Уточнено при проверке 2026-12-22: прежняя причина «триггер сработает и на переносе из Pipedrive» неверна — `deal_touch` с миграции `0059_pipedrive_sync_model.ts` пропускает транзакции синхронизации. Причины другие: не нужна миграция, а `PUT` без изменений время не сдвигает.)
5. Событие `deal.updated` и запись истории о `updatedAt` не появляются: как у заметок.
6. `docs/setup/integrations-api.md`: убрать предупреждения, что строка товара не сдвигает `updatedAt` (рецепты 2 и 7, таблица «чего нет»), перенести строки товаров в перечень того, что сдвигает.
7. Комментарии в коде, которые перечисляют, что сдвигает `updated_at`, называют строки товаров.

## Where in code

- `apps/api/src/deals/lines.ts`
- `apps/api/src/deals/lines-touch.test.ts` — новое
- `apps/api/src/history/**` — если откат строк идёт мимо `lines.ts`
- `docs/setup/integrations-api.md`
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/board.ts` — перечни у `updatedAt` (добавлено после слияния тикета 17)
- `docs/adr/0003-crm-ne-menyaet-sdelki-sama.md` — дополнение о «Час оновлення»
- `apps/api/src/deals/updated-at-touch.test.ts` — комментарий в шапке
- `apps/api/src/registrations/period-limit.test.ts` — тест из проверки тикета 19

## Done when

- [ ] Тест на embedded PostgreSQL ключом и сессией: `POST`, `PUT` и `DELETE` строки сдвигают `updatedAt` сделки; выгрузка по `updatedAt` после оплаты строкой отдаёт сделку.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/lines-touch.test.ts` exit 0 · mac - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] Тест: повтор с тем же `Idempotency-Key` и отказ `updatedAt` не сдвигают.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/lines-touch.test.ts` exit 0 · mac - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] Тест: перенос строк товаров из Pipedrive `updated_at` сделки не меняет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/lines-touch.test.ts` exit 0 · mac - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] Тест: откат ключа за период, который удалил строку, сдвигает `updatedAt`; отчёт отката прежний.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/lines-touch.test.ts` exit 0 · mac - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/lines-touch.test.ts -t "откат ключа"` 15 раз подряд, весь файл 3 раза, exit 0 · mac - · c41dc5cf3826e0ae5b454de33e9ff60d3b428f51
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] В `docs/setup/integrations-api.md` нет предупреждений о строках товаров, перечень верен.
  - evidence: commit pass · crm-integrations-api/20: строка товара сдвигает время изменения сделки · - - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] Прежние тесты модулей `deals`, `history`, `merge`, `pipedrive-sync` (строки товаров) проходят; изменённое ожидание названо в «Результате».
  - evidence: test-run pass · `pnpm vitest run <файл>` по одному файлу: deals, history, merge, registrations, deal-products, purchases, cli/seed exit 0 · mac - · f384cc3a0b1afe367ab19ed1de08ff569bf0bf2e
  - evidence: review pass · PR #389 · - - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50941441709 · ci - · 7fcbefe0d4b6cdb1561448122cbc93dcda025289

## Результат

**Сделано.** Добавление, изменение и удаление строки товара сдвигают `updated_at` сделки. Правка одна — `changeLines` в `apps/api/src/deals/lines.ts`, без миграции. Ответ `POST` и `PUT` несёт уже новое время. Код, а не триггер: миграция не нужна, а `PUT` с прежними значениями виден сравнением строк до и после. Триггер на `UPDATE` сработал бы и на нём: строка перезаписывается в любом случае.

- **Все пути через `changeLines`.** Маршруты строк (`apps/api/src/deals/deals.ts`) зовут `addLine`, `updateLine` и `removeLine` для сессии и ключа. Откат ключа за период удаляет строку той же `removeLine` (`apps/api/src/history/key-undo/parts.ts`), поэтому `history/**` править не пришлось. Добавлять строки откат не умеет: поле `products` он отмечает «не відкочується», как и раньше.
- **Мимо `changeLines`** в `deal_product` пишут перенос из Pipedrive, seed и слияние сделок. Они ведут себя как раньше.
- **Не сдвигают:** отказы 404, 409 и 422, повтор с тем же `Idempotency-Key` и `PUT` с прежними значениями. События `deal.updated` нет, в истории — только `products`.
- **Руководство** (`docs/setup/integrations-api.md`): предупреждения убраны из рецепта 2 и таблицы «чего нет», в рецепте 7 строки товаров перешли в перечень того, что сдвигает.
- **Прежние тесты** проходят, ни одно ожидание не изменилось.

**Что ещё меняется вместе с временем.** От `updated_at` считаются застоявшиеся сделки, условие «Час оновлення» и сортировка по нему. Теперь правка строки товара поднимает сделку в такой сортировке и снимает отметку «застоялась», как заметка.

**Перечни того, что сдвигает время.** Строки товаров названы в описании `updatedAt` в OpenAPI (`apps/api/src/deals/openapi.ts`), в комментарии `apps/api/src/deals/board.ts` и в дополнении ADR 0003. В первых двух не было и метки, хотя она время сдвигает (`apps/api/src/deals/labels.ts`), — добавлена. Комментарий миграции `0040_deal_touch.ts` описывает её триггеры и верен. Сохранённой копии схемы OpenAPI в репозитории нет: `GET /v1/openapi.json` собирается из кода.

**Дополнительно, из проверки тикета 19.** В `apps/api/src/registrations/period-limit.test.ts` добавлен читатель с правами на сделки `{ read: 'all', write: 'own' }`: запрос без `from` даёт 200. Код маршрута не менялся. Если взять охват изменения вместо охвата чтения, тест красный.

**Мутанты** в копии дерева, все четыре красные: сдвиг и без изменений; ответ со старым временем; триггер на `deal_product` без пропуска транзакций синхронизации (падает и тест переноса из Pipedrive); охват изменения вместо чтения у регистраций.
