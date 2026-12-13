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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/` exit 0 (10 файлов, 207 тестов; в существующих тестах менялись только импорты contacts.test.ts) · mac - · 25ca66d7a35eb31780c6643d7ab568bb58247a78
- [ ] В `contacts.ts` и `deals.ts` нет копий перечисленных помощников; `currentProject` объявлен один раз.
  - evidence: commit pass · crm-pipedrive-sync/29: общие помощники синхронизации — удаление, объединение, владелец, проблемы · - - · 25ca66d7a35eb31780c6643d7ab568bb58247a78
- [ ] Тесты общих помощников на удаление и объединение (основная ссылка решает корзину; удаление слитого id снимает только его ссылку; победитель удалён раньше проигравшего) — для двух сущностей.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/trash-links.test.ts` exit 0 (контакт и сделка, 20 тестов; 16 мутантов trash-links.ts роняют его) · mac - · 25ca66d7a35eb31780c6643d7ab568bb58247a78
- [ ] `deals.ts` и `contacts.ts` короче 1000 строк.
  - evidence: commit pass · crm-pipedrive-sync/29: общие помощники синхронизации — удаление, объединение, владелец, проблемы (contacts.ts 798 строк, deals.ts 926) · - - · 25ca66d7a35eb31780c6643d7ab568bb58247a78
- [ ] `pnpm verify` зелёный.

## Результат

- `trash-links.ts` (новый): `projectIds`, `linkedCopies`, `otherPipedriveIds`, `unlink`, `unlinkMerged`, `unlinkAbsorbed`, `trashRow(entity)`, `promoteWinner` и общий ход объединения `mergeLinkedCopies(db, шаги сущности, проигравший, победитель)`; шаги — `row`, `beforeLinkCheck` (сделки закрывают проблемы проигравшей), `beforeTrash` (организации переводят контакты), `afterTrash` (сделки кладут заглушку в корзину), `afterProject` (контакты закрывают PENDING_LINK). Тесты — `trash-links.test.ts`, для контакта и сделки.
- `users.ts`: `ensureOwner(trx, projectId, pdOwnerId, users, issues, { addMember })`; несопоставимый ответственный без права на участие — `ownerId` undefined, прежний владелец остаётся.
- `issues.ts` (новый): `PENDING_LINK`, `PendingIssues`, `newIssues`, `flushIssues(db, projectId, entity, issues)`.
- `fields.ts`: `writeUnmappedSection(trx, entity, id, key, data)`, ключи `CUSTOM_FIELDS_KEY`, `STANDARD_FIELDS_KEY`. `currentProject` — один, в `links.ts`.
- `pd-schema.ts` (новый): `parse`, `pdTime`, `pdTimes`, `pipedriveIdSchema`, `optionalIdSchema`, `timeSchema`, `idOrNull`, `isNewer`, `sameTime`.
- Удаление сделок (`retireCopy`, `retireIn`) и контактов (`deletedInPipedrive`, `trashLinked`) осталось в своих модулях и берёт кирпичи из `trash-links.ts`.
