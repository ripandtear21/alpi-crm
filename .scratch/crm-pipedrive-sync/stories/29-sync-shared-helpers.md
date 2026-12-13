# Code story — crm-pipedrive-sync 29: Общие помощники синхронизации: удаление, объединение, владелец, проблемы

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

`pipedrive-sync/deals.ts` (тикет 11, сделки) повторял из `contacts.ts` (тикет 09, организации и контакты) около 200–250 строк: снятие ссылок при удалении (`unlinkMerged`, `unlinkAbsorbed`), корзину (`trashRow`), объединение (`mergeLinked` с переводом «основным id становится победитель»), владельца копии (`resolveOwner`), проблемы прохода (`PendingIssues`, `flushIssues`), запись `pipedrive_unmapped` и разбор записи Pipedrive (`parse`, `pdTime`, `isNewer`). Правила удаления и объединения прошли четыре круга ревью в тикете 09; тикеты 12, 13, 14 скопировали бы их ещё трижды. `currentProject` был объявлен пять раз.
- Требование: [Что сделать](../issues/29-sync-shared-helpers.md#что-сделать)

## 2. Корзину решает основная ссылка — одна функция для всех сущностей

Code: `apps/api/src/pipedrive-sync/trash-links.ts:87-97` · key lines: 93, 94, 95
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

- Что делает: удалён id Pipedrive копии. Если он не основной (основной — тот, чей номер показывает карточка: самая ранняя ссылка, при равенстве — меньший номер, `pipedriveIds` тикета 03), снимается только его ссылка, и вызывающий не кладёт копию в корзину. Основной — `false`: вызывающий кладёт копию в корзину (`trashRow`) и снимает ссылки перенесённых в неё id (`unlinkAbsorbed`). Рядом в том же файле — `unlink`, `unlinkAbsorbed`, `trashRow` (один запрос на таблицу сущности вместо тернарника по типу), `otherPipedriveIds`, `linkedCopies`, `projectIds`, `promoteWinner`.
- Почему здесь: тикет называет `links.ts` или новый `trash-links.ts`; выбран новый файл: `links.ts` остаётся нижним слоем (ссылки и проблемы), а этим помощникам нужны `pipedriveIds` (contacts/contacts.ts) и `withSyncProject` (context.ts).
- Без него: каждая следующая сущность (тикеты 12–14) копирует правило, а расхождение копий — это сделка, которую удаление проигравшего после объединения кладёт в корзину вместе с победителем.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: `trash-links.test.ts` проверяет правило для контакта и сделки; организация проверяется только тестами `contacts.test.ts`.

## 3. Объединение — один ход для всех сущностей, свои шаги — крючками

Code: `apps/api/src/pipedrive-sync/trash-links.ts:186-218` · key lines: 196, 197, 202, 203, 205, 206, 207, 211, 213, 217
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

## 4. Сделки: свои шаги объединения

Code: `apps/api/src/pipedrive-sync/deals.ts:909-926` · key lines: 918, 920, 921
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

- Что делает: проблемы проигравшей закрываются в каждом проекте до проверки её ссылки, в той же транзакции; поглощённая копия уходит в корзину вместе со своим контактом-заглушкой (В11).
- Почему здесь: тикет называет `deals.ts`; правило «проблемы проигравшей закрываются и в проекте без её копии» — тикет 11, тест `mergeLinked закрывает проблемы проигравшей и в проекте без её копии`.
- Без него: проблема последней версии проигравшей в проекте без копии остаётся открытой навсегда.
- Требование: [Что сделать, п. 1](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: остальное удаление сделок (`retireCopy`, `retireIn`) осталось в `deals.ts` и берёт из `trash-links.ts` только `unlinkMerged`, `trashRow`, `unlinkAbsorbed`: правило «блокирующие проблемы закрывает только запись или удаление» у сделок своё.

## 5. Контакты и организации: свои шаги объединения

Code: `apps/api/src/pipedrive-sync/contacts.ts:769-798` · key lines: 779, 780, 789, 790, 791, 792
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
      beforeTrash: async (trx, loser, winner) => {
        if (entity !== 'organization') return
        await trx
          .updateTable('contact')
          .set({ organization_id: winner.id })
          .where('organization_id', '=', loser.id)
          .execute()
      },
      // Проблемы — своими транзакциями, после транзакции проекта со ссылкой проигравшей.
      afterProject: async (projectId) => {
        const issues = newIssues()
        resolvePending(issues, entity, loserPipedriveId, projectId)
        await flushIssues(db, projectId, entity, issues)
      },
    },
    loserPipedriveId,
    winnerPipedriveId,
  )
}
```

- Что делает: контакты организации-проигравшей переходят на организацию-победителя до её корзины; PENDING_LINK персоны-проигравшей закрывается после транзакции проекта, где была её ссылка, — как раньше.
- Почему здесь: тикет называет `contacts.ts`; почему проблемы открываются и закрываются своими транзакциями — комментарий модуля и `issues.ts`: проблема остаётся, даже если запись откатилась.
- Без него: контакты остались бы на организации в корзине.
- Требование: [Что сделать, п. 1 и 3](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: not recorded.

## 6. Владелец: несопоставимый ответственный не стирает прежнего

Code: `apps/api/src/pipedrive-sync/users.ts:370-385` · key lines: 374, 378, 384
```ts
): Promise<EnsuredOwner> {
  if (ownerPipedriveId === null) return { ownerId: null, blocked: false }
  const user = users.get(ownerPipedriveId)
  if (!addMember) {
    if (!user) return { ownerId: undefined, blocked: false }
    // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
    // ensureMember называет UNKNOWN_USER: владельца не меняем.
    const linked = await findLinked(trx, USER_ENTITY, ownerPipedriveId)
    if (linked !== null && linked !== user.userId) return { ownerId: undefined, blocked: false }
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .executeTakeFirst()
    return { ownerId: member ? user.userId : null, blocked: false }
```

- Что делает: `ensureOwner` — прежние `resolveOwner` обоих модулей. Без права на участие владелец — только существующий участник; несопоставимый ответственный — `ownerId: undefined`, и Kysely пропускает `owner_id` в `set`: прежний владелец остаётся. Это записано в типе `EnsuredOwner` и в комментарии вызова в `contacts.ts`. С правом на участие — `ensureMember`, UNKNOWN_USER блокирует запись. Перегрузка с `{ addMember: true }` возвращает `ownerId: string | null` — сделки (только этот путь) не видят `undefined` в типе.
- Почему здесь: тикет называет `users.ts` и сигнатуру `ensureOwner(trx, projectId, pdOwnerId, users, issues, { addMember })`.
- Без него: `undefined`, превращённый в `null`, стирал бы владельца копии при каждом несопоставимом ответственном (тест `без права на участие несопоставимый ответственный не стирает прежнего владельца`).
- Требование: [Что сделать, п. 2](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: своего теста у `ensureOwner` нет; его ветки проверяют тесты `contacts.test.ts` и `deals.test.ts`.

## 7. Раздел `pipedrive_unmapped` — одна функция, в транзакции записи

Code: `apps/api/src/pipedrive-sync/fields.ts:634-646` · key lines: 637, 638, 644
```ts
export async function writeUnmappedSection(
  trx: Transaction<Database>,
  entity: FieldEntity,
  pdId: string,
  key: string,
  unmapped: Record<string, unknown>,
): Promise<void> {
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${key}::text`, updated_at: sql`now()` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', pdId)
```

- Что делает: заменяет `writeUnmapped` (`custom_fields`) и две `writeStandardUnmapped` (`standard_fields`): раздел `key` заменяется целиком, пустой — убирается. Ключи — `CUSTOM_FIELDS_KEY` и `STANDARD_FIELDS_KEY` в `fields.ts`. Вызовы остались на прежних местах — в транзакции записи копии, рядом с её ссылкой (очистка корзины тикета 28 стирает строки без живой ссылки). `currentProject` теперь один — `links.ts`; `fields.ts` и `dictionaries.ts` берут его оттуда.
- Почему здесь: тикет называет `fields.ts` и имя `writeUnmappedSection(trx, entity, id, key, data)`.
- Без него: три копии одного запроса.
- Требование: [Что сделать, п. 4](../issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: прежний `writeUnmapped` писал имя раздела литералом в SQL, теперь — параметром `::text`; смысл запроса тот же, тесты `fields.test.ts` и `deals.test.ts` (строка `pipedrive_unmapped` переживает очистку корзины) зелёные.

## 8. Что сознательно не меняли

- Удаление сделок (`retireCopy`, `retireIn`, `trashLinked`) и контактов (`deletedInPipedrive`, `trashLinked`) осталось в своих модулях: правила проблем и времени версии у них разные; общие у них только кирпичи из `trash-links.ts`.
- `parseAll` и схема id в `dictionaries.ts` не тронуты: тикет просит оттуда только `currentProject`.
- Ожидания существующих тестов не менялись; в `contacts.test.ts` поменялись только импорты (`pdTime` — из `pd-schema.ts`, `STANDARD_FIELDS_KEY` — из `fields.ts`). `PENDING_LINK` переехал в `issues.ts`.

## 9. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/` — exit 0, 10 файлов, 207 тестов (до изменения `contacts.test.ts` и `deals.test.ts` — 79 тестов, после — те же 79).
- `pnpm vitest run apps/api/src/trash/purgers.test.ts` — exit 0 (вместе с файлами pipedrive-sync — 175 тестов).
- Мутанты `trash-links.ts` (16): основной id не проверяется; основной id тоже только снимает ссылку; `unlinkAbsorbed` ничего не снимает; `unlinkAbsorbed` снимает и ссылку удалённого id; `trashRow` без `deleted_at is null`; `promoteWinner` без сдвига `created_at`; `promoteWinner` без ссылки победителя; без перевода слитых раньше id; проигравшая не в корзину; крючок до проверки ссылки — после неё; одна копия у обоих — тоже поглощение; стёртая копия проигравшей — ссылка не переходит; крючок после транзакции во всех проектах; `unlink` без отбора по сущности; без `beforeTrash`; без `afterTrash` — каждый роняет `trash-links.test.ts`. Пять из них (слитые раньше id, одна копия у обоих, стёртая копия, крючок после транзакции, `unlink` без сущности) тесты `contacts.test.ts` и `deals.test.ts` не роняли.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Объединили P2 в P1 (у обоих копии), потом в Pipedrive удалили P1, потом P2. Что с копией P1 и ссылкой P2 после каждого шага?
   - Ответ: после удаления P1 (основной id) копия в корзине и ссылка P2 снята (`unlinkAbsorbed`); удаление P2 ссылки уже не находит и ничего не трогает.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:87-97`
2. Почему у сделок проблемы проигравшей закрываются крючком до проверки её ссылки, а не после?
   - Ответ: в проекте без ссылки проигравшей ход объединения на проверке заканчивается, а открытая проблема её последней версии там могла остаться; крючок до проверки зовётся в каждом проекте.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:186-218`
3. Почему `ensureOwner` без права на участие возвращает `undefined`, а не `null`, когда ответственного нельзя сопоставить?
   - Ответ: Kysely пропускает `undefined` в `set`, и прежний владелец копии остаётся; `null` стёр бы его.
   - Строки: `apps/api/src/pipedrive-sync/users.ts:370-385`
