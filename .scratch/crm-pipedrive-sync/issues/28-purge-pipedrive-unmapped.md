# Очистка pipedrive_unmapped при окончательном удалении записи

Type: task
Status: done 2026-12-13T22:03Z
PR: #335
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/ apps/api/src/contacts/contacts.test.ts apps/api/src/deals/deals.test.ts` exit 0 · mac - · f6eab7ba25eb94b43a2670f54afaa95273136b56
- [ ] Тест: то же для организации и сделки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/ apps/api/src/contacts/contacts.test.ts apps/api/src/deals/deals.test.ts` exit 0 · mac - · f6eab7ba25eb94b43a2670f54afaa95273136b56
- [ ] Тест: запись в корзине, срок не вышел — строка на месте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/ apps/api/src/contacts/contacts.test.ts apps/api/src/deals/deals.test.ts` exit 0 · mac - · f6eab7ba25eb94b43a2670f54afaa95273136b56
- [ ] Тест изоляции: очистка в проекте A не трогает строку с тем же id Pipedrive в проекте B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` exit 0 · mac - · 90ae2136caf414d7c46fb7fe336bc2c551c20cdc
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/ apps/api/src/contacts/contacts.test.ts apps/api/src/deals/deals.test.ts` exit 0 · mac - · f6eab7ba25eb94b43a2670f54afaa95273136b56
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49164192203 · ci - · 9aed3f7edf25a3586e8c8773ce1bf833dad049b2

## Результат

PR #335.

- Строки `pipedrive_unmapped` стирают две функции `apps/api/src/trash/unmapped.ts`, обе в транзакции проекта (row-level security).
- `purgeOrphanUnmapped` — крючок `pipedrive_unmapped`, последний в реестре очистки корзины (`withPipedriveUnmapped`, `apps/api/src/trash/purgers.ts`). Для каждого типа реестра (задачи, сделки, контакты, организации; в API ещё заметки и файлы) стирает строки, у которых в проекте нет ссылки Pipedrive того же типа на живую запись: ссылка ведёт на стёртую запись или снята синхронизацией (id, слитый в копию, — `unlinkMerged`, `unlinkAbsorbed`). Сделки тикета 11 покрыты типом `deal`.
- `purgeRecordUnmapped` — ручное окончательное удаление из корзины: `purgeFromTrash` (`apps/api/src/change-log/record.ts`) в той же транзакции стирает строки записи по всем её ссылкам Pipedrive.
- Ссылка, переведённая объединением (`relink`) на другую живую копию, держит строку.
- Строку синхронизация пишет только в транзакции, где ссылка уже есть или создаётся (`mapCustomValues` перед `relink` новой записи, `writeStandardUnmapped` после) — пути, где строка живёт без ссылки, нет.
- Скрытые сделки, которые ручное стирание контакта уносит мимо `purgeFromTrash` (`deals/dependents.ts`), и записи, стёртые до этого тикета, теряют строки при ближайшей ежедневной очистке.
