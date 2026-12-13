# Очистка pipedrive_unmapped при окончательном удалении записи

Type: task
Status: claimed 2026-12-13T20:51Z
Branch: crm-pipedrive-sync/28
Blocked by: 09
Source: расширенное ревью тикета 09 (PR #332, линза безопасности, находка S2, понижена до low с условием завести этот тикет); spec.md:127 (удалённое стирается через 30 дней, как в Pipedrive)

## Что сделать

Таблица `pipedrive_unmapped` (тикет 02) хранит то, что синхронизация не смогла разложить по полям CRM: значения пользовательских полей без поля 1:1 (`custom_fields`, тикет 08, `apps/api/src/pipedrive-sync/fields.ts`) и нераспознанные телефоны, email, слишком длинные имена и адреса (`standard_fields`, тикет 09, `apps/api/src/pipedrive-sync/contacts.ts`). Это персональные данные.

Сейчас строка живёт, пока жив проект: ни перевод в корзину, ни объединение, ни окончательная очистка корзины (`apps/api/src/trash/purgers.ts`) её не трогают. Значит, через 30 дней после удаления запись CRM стёрта, а телефон и имя остаются.

1. При окончательном удалении записи из корзины (контакт, организация, сделка и другие сущности со ссылкой синхронизации) удалять строку `pipedrive_unmapped` по `(entity_type, pipedrive id)` из ссылки `external_link` этой записи — в том же проекте, в той же транзакции, что и стирание.
2. Один общий крючок в реестре очистки, а не по копии в каждом purger.
3. Ссылка ещё ведёт на другую живую копию (после объединения) — строку не трогать.

## Where in code

- `apps/api/src/trash/purgers.ts` и тест
- читает: `apps/api/src/pipedrive-sync/links.ts`, `packages/db/migrations/0059_pipedrive_sync_model.ts` — не правит

## Done when

- [ ] Тест: контакт со строкой `pipedrive_unmapped` (`standard_fields` и `custom_fields`) переведён в корзину и окончательно удалён — строки нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
- [ ] Тест: то же для организации и сделки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
- [ ] Тест: запись в корзине, срок не вышел — строка на месте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
- [ ] Тест изоляции: очистка в проекте A не трогает строку с тем же id Pipedrive в проекте B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
- [ ] `pnpm verify` зелёный.

## Результат
