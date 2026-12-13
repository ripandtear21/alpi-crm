# Общие помощники синхронизации: удаление, объединение, владелец, проблемы

Type: task
Status: claimed 2026-12-13T22:09Z
Branch: crm-pipedrive-sync/29
Risk: high
Blocked by: 11
Source: расширенное ревью тикетов 09 и 11 (линза упрощения, PR #332 и #336) — `deals.ts` повторяет из `contacts.ts` около 200–250 строк; правила удаления и объединения потребовали четырёх кругов ревью в тикете 09 и не должны копироваться в тикеты 12, 13, 14

## Что сделать

Вынести из `apps/api/src/pipedrive-sync/contacts.ts` и `deals.ts` общие помощники в общие модули, не меняя поведения. Тикеты 12, 13, 14 берут их оттуда, а не копируют.

1. **Ссылки и корзина** (`links.ts` или новый `trash-links.ts`): `unlink`, `unlinkMerged`, `unlinkAbsorbed`, `otherPipedriveIds`, `trashRow(entity)`, `linkedCopies(entity)`, перевод «основным id становится победитель» (`promoteWinner`) и общий `mergeLinked(entity, шаг для своей сущности)`.
2. **Владелец** (`users.ts`): `ensureOwner(trx, projectId, pdOwnerId, users, issues, { addMember })` — ветки с правом на участие и без него; прежний владелец не стирается при несопоставленном ответственном.
3. **Проблемы** (новый `issues.ts`): `PendingIssues`, `newIssues`, `flushIssues` с сущностью параметром.
4. **Несопоставленные данные** (`fields.ts`): одна `writeUnmappedSection(trx, entity, id, key, data)` вместо `writeUnmapped` и двух `writeStandardUnmapped`; одна `currentProject` (сейчас пять копий: `links.ts`, `fields.ts`, `dictionaries.ts`, `contacts.ts`, `deals.ts`).
5. **Разбор записи Pipedrive** (новый `pd-schema.ts`): `parse`, `pdTime`, схемы id, `idOrNull`, `isNewer`, `sameTime`.
6. `deals.ts` и `contacts.ts` после выноса — каждый короче 1000 строк.

## Where in code

- `apps/api/src/pipedrive-sync/contacts.ts`, `deals.ts`, `links.ts`, `users.ts`, `fields.ts`, `dictionaries.ts`, новые `issues.ts`, `pd-schema.ts` — и их тесты

## Done when

- [ ] Все существующие тесты `apps/api/src/pipedrive-sync/` зелёные без правки их ожиданий (поведение не изменилось).
- [ ] В `contacts.ts` и `deals.ts` нет копий перечисленных помощников; `currentProject` объявлен один раз.
- [ ] Тесты общих помощников на удаление и объединение (основная ссылка решает корзину; удаление слитого id снимает только его ссылку; победитель удалён раньше проигравшего) — для двух сущностей.
- [ ] `deals.ts` и `contacts.ts` короче 1000 строк.
- [ ] `pnpm verify` зелёный.

## Результат
