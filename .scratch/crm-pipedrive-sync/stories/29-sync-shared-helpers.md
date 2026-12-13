# Code story — crm-pipedrive-sync 29: Общие помощники синхронизации: удаление, объединение, владелец, проблемы

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

`pipedrive-sync/deals.ts` (тикет 11, сделки) повторял из `contacts.ts` (тикет 09, организации и контакты) около 200–250 строк: снятие ссылок при удалении (`unlinkMerged`, `unlinkAbsorbed`), корзину (`trashRow`), объединение (`mergeLinked` с переводом «основным id становится победитель»), владельца копии (`resolveOwner`), проблемы прохода (`PendingIssues`, `flushIssues`), запись `pipedrive_unmapped` и разбор записи Pipedrive (`parse`, `pdTime`, `isNewer`). Правила удаления и объединения прошли четыре круга ревью в тикете 09; тикеты 12, 13, 14 скопировали бы их ещё трижды. `currentProject` был объявлен пять раз.
- Требование: [Что сделать](../issues/29-sync-shared-helpers.md#что-сделать)

## 2. Корзину решает основная ссылка — одна функция для всех сущностей

Code: `apps/api/src/pipedrive-sync/trash-links.ts:95-105` · key lines: 101, 102, 103
```ts
export async function unlinkMerged(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<boolean> {
  const primary = (await pipedriveIds(trx, entity, [id])).get(id)
  if (primary === undefined || primary === pipedriveId) return false
  await unlink(trx, entity, pipedriveId)
  return true
}
```

- Что делает: удалён id Pipedrive копии. Если он не основной (основной — тот, чей номер показывает карточка: самая ранняя ссылка, при равенстве — меньший номер, `pipedriveIds` тикета 03), снимается только его ссылка, и вызывающий не кладёт копию в корзину. Основной — `false`: копия идёт в корзину (`trashRow`), ссылки перенесённых в неё id снимаются (`unlinkAbsorbed`). Рядом в том же файле — `trashRow` (один запрос на таблицу сущности), `otherPipedriveIds`, `projectsWithLink`, `projectIds`, `promoteWinner`. Отбор «ссылки копии, кроме id X» один на три запроса — приватный `otherLinks`; `unlink` не экспортируется.
- Почему здесь: тикет называет `links.ts` или новый `trash-links.ts`; выбран новый файл: `links.ts` остаётся нижним слоем (ссылки и проблемы), а этим помощникам нужны `pipedriveIds` (contacts/contacts.ts) и `withSyncProject` (context.ts).
- Без него: каждая следующая сущность (тикеты 12–14) копирует правило, а расхождение копий — это сделка, которую удаление проигравшего после объединения кладёт в корзину вместе с победителем.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: `trash-links.test.ts` проверяет правило для контакта и сделки; организация проверяется только тестами `contacts.test.ts`.

## 3. Удаление без проверки версии — один шаг

Code: `apps/api/src/pipedrive-sync/trash-links.ts:149-159` · key lines: 155, 156, 157, 158
```ts
export async function trashOrUnlink(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<'unlinked' | 'trashed' | 'unchanged'> {
  if (await unlinkMerged(trx, entity, id, pipedriveId)) return 'unlinked'
  const moved = await trashRow(trx, entity, id)
  await unlinkAbsorbed(trx, entity, id, pipedriveId)
  return moved ? 'trashed' : 'unchanged'
}
```

- Что делает: порядок «не основной — снять ссылку; основной — корзина и снятие перенесённых ссылок» одной функцией. Её берёт `trashLinked` контактов (удаление без записи: вебхук, ночная сверка).
- Почему здесь: ревью тикета попросило такой помощник там, где его можно применить без изменения поведения.
- Без него: тикеты 12–14 собирали бы три шага сами и могли бы пропустить `unlinkAbsorbed`.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: `deletedInPipedrive` (contacts.ts) и `retireCopy` (deals.ts) его не берут: между `unlinkMerged` и корзиной у них проверка версии (более старое удаление не трогает копию, но перенесённую ссылку снимает), у сделок ещё заглушка, `unlinkAbsorbed` только при удалении (не при переносе) и `applySourceTimes`. Перестановка этих шагов поменяла бы поведение.

## 4. Объединение — один ход для всех сущностей, свои шаги — крючками

Code: `apps/api/src/pipedrive-sync/trash-links.ts:210-242` · key lines: 220, 221, 225, 226, 229, 230, 231, 234, 236, 241
```ts
export async function mergeLinkedCopies<Row extends { id: string }>(
  db: Kysely<Database>,
  steps: MergeSteps<Row>,
  loserPipedriveId: number,
  winnerPipedriveId: number,
): Promise<void> {
  if (loserPipedriveId === winnerPipedriveId) return
  const { entity } = steps
  for (const projectId of await projectIds(db)) {
    const linked = await withSyncProject(db, projectId, async (trx) => {
      await steps.beforeLinkCheck?.(trx, loserPipedriveId)
      if ((await findLinked(trx, entity, loserPipedriveId)) === null) return false
      const loser = await steps.row(trx, loserPipedriveId)
      const winner = await steps.row(trx, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        const absorbed = await otherPipedriveIds(trx, entity, loser.id, loserPipedriveId)
        for (const pdId of [String(loserPipedriveId), ...absorbed]) {
          await relink(trx, entity, winner.id, pdId)
        }
        await steps.beforeTrash?.(trx, loser, winner)
        await trashRow(trx, entity, loser.id)
        await steps.afterTrash?.(trx, loser, winner)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, entity, winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        await promoteWinner(trx, entity, loser.id, winnerPipedriveId)
      }
      return true
    })
    if (linked) await steps.afterProject?.(projectId)
  }
}
```

- Что делает: в каждом проекте своей транзакцией: крючок до проверки ссылки, затем — только где есть ссылка проигравшей — три ветки прежних `mergeLinked`: копии обоих — ссылки проигравшей и слитых в неё раньше id переходят победителю, проигравшая в корзину; копии проигравшей нет — её ссылка победителю; копии победителя нет — `promoteWinner` (ссылка победителя на копию проигравшей и её `created_at` раньше остальных через `clock_timestamp()`). Крючок после транзакции зовётся только в проектах, где ссылка была.
- Почему здесь: тикет просит «общий `mergeLinked(entity, шаг для своей сущности)`»; порядок крючков взят из прежнего кода: контакты переводили контакты организации до корзины (`beforeTrash`), сделки клали заглушку в корзину после корзины сделки (`afterTrash`), сделки закрывали проблемы проигравшей до проверки ссылки (`beforeLinkCheck`), контакты закрывали PENDING_LINK своей транзакцией после транзакции проекта (`afterProject`).
- Без него: два почти одинаковых тела `mergeLinked` с разной обработкой проблем и заглушек.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: контакты раньше обходили только проекты со ссылкой проигравшей (`linkedCopies`, чтение без флага синхронизации), теперь — все проекты, ссылка проверяется в транзакции `withSyncProject`; набор проектов, где что-то пишется, тот же. Сделки раньше переводили ссылки проигравшей в порядке, который вернула база (без `ORDER BY`), теперь — сначала проигравшая, потом слитые в неё; набор ссылок тот же, у всех них `created_at` позже ссылки победителя.

## 5. Сделки: свои шаги объединения

Code: `apps/api/src/pipedrive-sync/deals.ts:902-919` · key lines: 911, 913, 914
```ts
export async function mergeLinked(
  db: Kysely<Database>,
  loserPipedriveId: number,
  winnerPipedriveId: number,
): Promise<void> {
  await mergeLinkedCopies(
    db,
    {
      entity: ENTITY,
      row: dealRow,
      // И в проекте без копии проигравшей: там могла остаться проблема её последней версии.
      beforeLinkCheck: (trx, loser) => resolveDealIssues(trx, loser),
      afterTrash: (trx, loser) => trashStubContact(trx, loser.primary_contact_id),
    },
    loserPipedriveId,
    winnerPipedriveId,
  )
}
```

- Что делает: проблемы проигравшей закрываются в каждом проекте до проверки её ссылки, в той же транзакции; поглощённая копия уходит в корзину вместе со своим контактом-заглушкой (В11). Сама заглушка уходит в корзину общим `trashRow(trx, 'contact', id)`.
- Почему здесь: тикет называет `deals.ts`; правило «проблемы проигравшей закрываются и в проекте без её копии» — тикет 11, тест `mergeLinked закрывает проблемы проигравшей и в проекте без её копии`.
- Без него: проблема последней версии проигравшей в проекте без копии остаётся открытой навсегда.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: остальное удаление сделок (`retireCopy`, `retireIn`) осталось в `deals.ts` и берёт из `trash-links.ts` только `unlinkMerged`, `trashRow`, `unlinkAbsorbed` (шаг 3): правило «блокирующие проблемы закрывает только запись или удаление» у сделок своё.

## 6. Контакты и организации: свои шаги объединения

Code: `apps/api/src/pipedrive-sync/contacts.ts:791-813` · key lines: 801, 802, 804, 805, 806, 807
```ts
export async function mergeLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  loserPipedriveId: number,
  winnerPipedriveId: number,
): Promise<void> {
  await mergeLinkedCopies(
    db,
    {
      entity,
      row: async (trx, pipedriveId) => (await linkedRow(trx, entity, pipedriveId)).row,
      beforeTrash: entity === 'organization' ? moveContacts : undefined,
      // Проблемы — своими транзакциями, после транзакции проекта со ссылкой проигравшей.
      afterProject: async (projectId) => {
        const issues = newIssues()
        resolvePending(issues, entity, loserPipedriveId, projectId)
        await flushIssues(db, issues)
      },
    },
    loserPipedriveId,
    winnerPipedriveId,
  )
}
```

- Что делает: у организаций шаг `moveContacts` переводит контакты проигравшей на организацию-победителя до её корзины; у контактов шага нет. PENDING_LINK персоны-проигравшей закрывается после транзакции проекта, где была её ссылка, — как раньше.
- Почему здесь: тикет называет `contacts.ts`; почему проблемы открываются и закрываются своими транзакциями — комментарий модуля и `issues.ts`: проблема остаётся, даже если запись откатилась.
- Без него: контакты остались бы на организации в корзине.
- Требование: [Что сделать, п. 1 и 3](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: not recorded.

## 7. Владелец без права на участие: несопоставимый ответственный не стирает прежнего

Code: `apps/api/src/pipedrive-sync/users.ts:371-391` · key lines: 377, 379, 383, 390
```ts
export async function existingOwner(
  trx: Transaction<Database>,
  projectId: string,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
): Promise<string | null | undefined> {
  if (ownerPipedriveId === null) return null
  const user = users.get(ownerPipedriveId)
  if (!user) return undefined
  // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
  // ensureMember называет UNKNOWN_USER: владельца не меняем.
  const linked = await findLinked(trx, USER_ENTITY, ownerPipedriveId)
  if (linked !== null && linked !== user.userId) return undefined
  const member = await trx
    .selectFrom('project_member')
    .select('user_id')
    .where('project_id', '=', projectId)
    .where('user_id', '=', user.userId)
    .executeTakeFirst()
  return member ? user.userId : null
}
```

- Что делает: прежний `resolveOwner` обоих модулей стал двумя функциями без флага. `ensureOwner` заводит участие (`ensureMember`): UNKNOWN_USER блокирует запись, сопоставленный закрывает свои UNKNOWN_USER и MEMBER_NOT_DISABLED; его берут сделки и контакты в проектах с правом на участие. `existingOwner` — только существующий участник, без проблем; несопоставимый ответственный — `undefined`, и Kysely пропускает `owner_id` в `set`: прежний владелец остаётся. В `contacts.ts` выбор — тернарный оператор по `addOwnerMember` (`ownerIn`).
- Почему здесь: тикет называет `users.ts` и `ensureOwner`; разделение на две функции — находка ревью тикета.
- Без него: `undefined`, превращённый в `null`, стирал бы владельца копии при каждом несопоставимом ответственном (тест `без права на участие несопоставимый ответственный не стирает прежнего владельца`).
- Требование: [Что сделать, п. 2](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: своих тестов у `ensureOwner` и `existingOwner` нет; их ветки проверяют тесты `contacts.test.ts` и `deals.test.ts`.

## 8. Проблемы прохода — без сущности

Code: `apps/api/src/pipedrive-sync/issues.ts:13-28` · key lines: 17, 18, 19, 26, 27
```ts
/**
 * Проблемы прохода записи: открыть и закрыть после транзакции. Проблемы о несопоставленных
 * полях (UNMAPPED_FIELD) вызывающий кладёт в `raise` сам (`unmappedFieldIssues`, fields.ts).
 */
export interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
}

export const newIssues = (): PendingIssues => ({ raise: [], resolve: [] })

/** Проблемы прохода записи — после транзакции записи: сначала закрываются, потом открываются. */
export async function flushIssues(db: Kysely<Database>, issues: PendingIssues): Promise<void> {
  for (const key of issues.resolve) await resolveIssue(db, key)
  for (const issue of issues.raise) await raiseIssue(db, issue)
}
```

- Что делает: `flushIssues(db, issues)` не знает сущности и подойдёт задачам (тикет 13) и заметкам (тикет 14). Проблемы о несопоставленных полях запись кладёт в `raise` сама сразу после `mapCustomValues` (`unmappedFieldIssues` в `fields.ts`); после этого места в организациях, контактах и сделках `raise` больше не пополняется, так что UNMAPPED_FIELD, как и раньше, открываются последними.
- Почему здесь: тикет называет новый `issues.ts`; параметр сущности убран по находке ревью.
- Без него: каждой новой сущности пришлось бы держать свою копию `flushIssues` или поле `unmappedFields`.
- Требование: [Что сделать, п. 3](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: порядок «закрыть, потом открыть» проверяет `issues.test.ts` (один ключ в обоих списках — проблема открыта); в текущих вызовах один ключ в обоих списках одного прохода не встречается.

## 9. Раздел `pipedrive_unmapped` — одна функция, имя раздела не приходит извне

Code: `apps/api/src/pipedrive-sync/fields.ts:630-650` · key lines: 630, 640, 642, 648
```ts
export type UnmappedSection = typeof CUSTOM_FIELDS_KEY | typeof STANDARD_FIELDS_KEY

/**
 * Раздел `key` в `pipedrive_unmapped.data` записи Pipedrive `pdId` типа `entity` (тип ссылки,
 * `external_link.entity_type`) в проекте транзакции: заменяет его целиком, другие разделы не
 * трогает; пусто — убирает раздел. Пишется в транзакции записи копии, рядом с её ссылкой:
 * очистка корзины стирает строки без живой ссылки (тикет 28).
 */
export async function writeUnmappedSection(
  trx: Transaction<Database>,
  entity: PipedriveEntityType,
  pdId: string,
  key: UnmappedSection,
  unmapped: Record<string, unknown>,
): Promise<void> {
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${key}::text`, updated_at: sql`now()` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', pdId)
```

- Что делает: заменяет `writeUnmapped` (`custom_fields`) и две `writeStandardUnmapped` (`standard_fields`): раздел `key` заменяется целиком, пустой — убирается. Ключ — только `CUSTOM_FIELDS_KEY` или `STANDARD_FIELDS_KEY`; тип записи — любой тип ссылки Pipedrive (тикету 14 нужен `note`). Вызовы остались на прежних местах — в транзакции записи копии, рядом с её ссылкой. `currentProject` теперь один — `links.ts`; `fields.ts` и `dictionaries.ts` берут его оттуда.
- Почему здесь: тикет называет `fields.ts` и имя `writeUnmappedSection(trx, entity, id, key, data)`; сужение ключа и расширение типа — находки ревью.
- Без него: три копии одного запроса.
- Требование: [Что сделать, п. 4](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: прежний `writeUnmapped` писал имя раздела литералом в SQL, теперь — параметром `::text`; смысл запроса тот же, тесты `fields.test.ts` и `deals.test.ts` (строка `pipedrive_unmapped` переживает очистку корзины) зелёные.

## 10. Что сознательно не меняли

- Удаление сделок (`retireCopy`, `retireIn`, `trashLinked`) и `deletedInPipedrive` контактов собирают шаги сами (шаг 3): между шагами у них проверка версии, заглушка и время Pipedrive.
- Ожидания существующих тестов не менялись; в `contacts.test.ts` поменялись только импорты (`pdTime` — из `pd-schema.ts`, `STANDARD_FIELDS_KEY` — из `fields.ts`). `PENDING_LINK` переехал в `issues.ts`. Новые тесты добавлены рядом.
- `raiseUnmappedFields` остался: его зовёт `fields.test.ts`; запись копий берёт `unmappedFieldIssues`.
- Разбор записи (`pd-schema.ts`): `optionalIdSchema` сам приводит 0 и пусто к null (вместо `idOrNull`); `parseAll` справочников идёт через `parse` с тем же текстом ошибки.

## 11. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/` — exit 0, 12 файлов, 215 тестов (старые 207 зелёные без правки ожиданий; новые — UNMAPPED_FIELD после записи контакта, организации и сделки, `pd-schema.test.ts`, `issues.test.ts`).
- `pnpm vitest run apps/api/src/pipedrive-sync/ apps/api/src/trash/purgers.test.ts apps/api/src/members/members.test.ts` — exit 0, 257 тестов.
- Мутанты (28): 19 в `trash-links.ts` (основной id не проверяется; основной id тоже только снимает ссылку; `unlinkAbsorbed` ничего не снимает; отбор без `external_id <> X`; `trashRow` без `deleted_at is null`; `promoteWinner` без сдвига `created_at` и без ссылки победителя; без перевода слитых раньше id; проигравшая не в корзину; крючок до проверки ссылки — после неё; одна копия у обоих — тоже поглощение; стёртая копия проигравшей — ссылка не переходит; крючок после транзакции во всех проектах; `unlink` без отбора по сущности; без `beforeTrash`; без `afterTrash`; `projectsWithLink` — все проекты; `trashOrUnlink` — «уже в корзине» как `trashed`; `trashOrUnlink` без `unlinkAbsorbed`) — каждый роняет `trash-links.test.ts`. Ещё 9: UNMAPPED_FIELD не поднимается (организация, контакт, сделка), `optionalIdSchema` оставляет 0, `existingOwner` возвращает null, выбор владельца наоборот, `flushIssues` открывает раньше, чем закрывает, шаг контактов у контактов, `trashLinked` считает уже лежавшую в корзине копию — каждый роняет свой тест.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Объединили P2 в P1 (у обоих копии), потом в Pipedrive удалили P1, потом P2. Что с копией P1 и ссылкой P2 после каждого шага?
   - Ответ: после удаления P1 (основной id) копия в корзине и ссылка P2 снята (`unlinkAbsorbed`); удаление P2 ссылки уже не находит и ничего не трогает.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:149-159`
2. Почему у сделок проблемы проигравшей закрываются крючком до проверки её ссылки, а не после?
   - Ответ: в проекте без ссылки проигравшей ход объединения на проверке заканчивается, а открытая проблема её последней версии там могла остаться; крючок до проверки зовётся в каждом проекте.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:210-242`
3. Почему `existingOwner` возвращает `undefined`, а не `null`, когда ответственного нельзя сопоставить?
   - Ответ: Kysely пропускает `undefined` в `set`, и прежний владелец копии остаётся; `null` стёр бы его.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:371-391`

## 12. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг (727ba5ea..38c4f995): все утверждения отчёта исполнителя подтвердились, поведение сохранено.
>
> Act on: ничего.
>
> Noted:
> - Старые `contacts.test.ts` и `deals.test.ts` из `origin/main` на новом коде — 79/79 (в тесте контактов поправлены только импорты).
> - UNMAPPED_FIELD открывается после коммита и последним: `flushIssues` после `withSyncProject` (`contacts.ts:592`, `:739`, `deals.ts:829`), сначала закрыть, потом открыть (`issues.ts:26-27`); проблемы кладутся сразу после `mapCustomValues` (`contacts.ts:554`, `:699`, `deals.ts:709`).
> - `existingOwner` (`users.ts:371-391`) совпадает с прежней веткой без права на участие: несопоставимый ответственный даёт `ownerId` undefined, прежний владелец остаётся.
> - `trashOrUnlink` в `trashLinked` контактов (`contacts.ts:762-763`, `trash-links.ts:149-159`) работает так же, как main.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, `pnpm vitest run apps/api/src/pipedrive-sync/` exit 0 (215), мутанты порядка `flushIssues`, `existingOwner` и UNMAPPED_FIELD организации — красные.
> Не удалось проверить: полный `pnpm test` локально — только CI по правилу владельца.
>
> Could not verify: полный pnpm test локально — только CI по правилу владельца.
