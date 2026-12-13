# Code story — crm-pipedrive-sync 28: Очистка pipedrive_unmapped при окончательном удалении записи

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Таблица `pipedrive_unmapped` хранит то, что синхронизация не разложила по полям CRM: значения пользовательских полей (`custom_fields`, тикет 08) и нераспознанные телефоны, email, длинные имена (`standard_fields`, тикет 09). Строка ключена `(entity_type, id Pipedrive)`. Ни очистка корзины через 30 дней, ни ручное «стереть из корзины» эту строку не трогали: телефон и имя оставались, пока жив проект. Строки id, слитых в другую копию, после снятия их ссылки синхронизацией (`unlinkMerged`, `unlinkAbsorbed` в `pipedrive-sync/contacts.ts`) тоже оставались навсегда.
- Требование: [Что сделать](../issues/28-purge-pipedrive-unmapped.md#что-сделать)

## 2. Строка уходит, когда в проекте нет ссылки Pipedrive на живую запись

Code: `apps/api/src/trash/unmapped.ts:28-54` · key lines: 41, 45, 46, 47
```ts
export async function purgeOrphanUnmapped(
  trx: Kysely<Database>,
  types: readonly string[],
): Promise<number> {
  let deleted = 0
  for (const type of types) {
    // r.id::text, а не l.entity_id::uuid: ссылка с id не в виде uuid не обрывает очистку
    // проекта ошибкой приведения (записи с таким id в таблице всё равно нет). Тип ссылки
    // сравнивается и ради уникального ключа external_link (project_id, entity_type, source,
    // external_id): поиск ссылки строки идёт по нему.
    const { rows } = await sql<{ id: string }>`
      delete from pipedrive_unmapped u
      where u.entity_type = ${type}
        and not exists (
          select from external_link l
          where l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
        )
      returning u.id
    `.execute(trx)
    deleted += rows.length
  }
  return deleted
}
```

- Что делает: для каждого типа записей реестра корзины стирает строки `pipedrive_unmapped`, у которых в проекте нет ссылки Pipedrive того же типа (`external_link`, `source = 'pipedrive'`, `external_id` = id Pipedrive строки), ведущей на существующую запись. Два случая: ссылка ведёт на стёртую запись (после окончательного удаления ссылка остаётся — её держит синхронизация, `trashLinked`) или ссылки нет вовсе (её сняла синхронизация для слитого id). Возвращает число стёртых строк.
- Почему здесь: тикет называет `apps/api/src/trash/purgers.ts`. Функция вынесена в `unmapped.ts`, потому что её соседку зовёт и `change-log/record.ts` (шаг 4), а `purgers.ts` сам импортирует `record.ts`. Стирать строку без ссылки безопасно: синхронизация пишет строку только в транзакции, где ссылка уже есть или создаётся (`mapCustomValues` перед `relink` новой записи, `writeStandardUnmapped` после него — `pipedrive-sync/contacts.ts`, `upsertOrganization`, `upsertContact`). Ссылка, переведённая объединением на другую копию (`relink`, `mergeLinked`), ведёт на живую запись — строка остаётся (тикет, п. 3). Имя таблицы = тип ссылки — так в `SOURCE_TIMES` миграции 0059 и `PartyEntity` в `contacts.ts`.
- Без него: телефоны, email и имена из Pipedrive живут после стирания записи (находка S2 ревью тикета 09), а строки слитых id — вечно.
- Требование: [Что сделать, п. 1 и 3](../issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: мутант без `l.entity_type = u.entity_type` тесты не роняют — он равносилен: запись ищется в таблице типа `type`, и ссылка другого типа на неё вести не может (uuid разных таблиц не совпадают); условие держит поиск по уникальному ключу. Гонка не проверялась: синхронизация, которая в этот момент заново связывает слитый id и обновляет его строку, может потерять обновление строки до следующей записи этой записи синхронизацией. Сделки тикета 11 пишутся параллельно — что их запись идёт тем же порядком, здесь не проверено.

## 3. Один крючок на весь реестр, последним

Code: `apps/api/src/trash/purgers.ts:221-225` · key lines: 222, 223, 224
```ts
function withPipedriveUnmapped(purgers: ReadonlyArray<[string, TrashPurger]>): TrashRegistry {
  const types = purgers.map(([type]) => type)
  const hook: TrashPurger = { purgeExpired: (trx) => purgeOrphanUnmapped(trx, types) }
  return new Map([...purgers, [PIPEDRIVE_UNMAPPED_PURGE, hook]])
}
```

- Что делает: добавляет в конец реестра запись `pipedrive_unmapped`, которая знает все типы реестра. `TRASH_PURGERS` и `trashPurgers(storage)` собираются через неё: задачи, сделки, контакты, организации, а в API ещё заметки и файлы.
- Почему здесь: тикет, п. 2 — «один общий крючок в реестре очистки, а не по копии в каждом purger». `purgeProjectTrash` (`purge.ts`) проходит реестр по порядку в одной транзакции `withProject`, поэтому крючок последним стоит в той же транзакции, что и стирание (п. 1). Последним — потому что контакт уносит и скрытые сделки (`purgeDealsLeft`), уже после purger сделок.
- Без него: сделки, которые пишет тикет 11, пришлось бы добавлять отдельно; крючок раньше записей не увидел бы стёртое в этом проходе.
- Требование: [Что сделать, п. 2](../issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: в результате `purgeProjectTrash` появляется ключ `pipedrive_unmapped` (число строк, а не записей); `purgeTrash` результат не читает. Тест `wiring.test.ts` обновлён: ключ стоит последним в реестре API.

## 4. Ручное «стереть из корзины» — строки записи в той же транзакции

Code: `apps/api/src/change-log/record.ts:107-113` · key lines: 112
```ts
export async function purgeFromTrash(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
): Promise<void> {
  await sql`select purge_from_trash(${entity.type}, ${entity.id}::uuid)`.execute(author.db)
  await purgeRecordUnmapped(author.db, entity)
}
```

- Что делает: после стирания записи стирает её строки `pipedrive_unmapped` по всем её ссылкам Pipedrive (`purgeRecordUnmapped`, `apps/api/src/trash/unmapped.ts:61-75`): у копии, в которую слиты другие id, их несколько.
- Почему здесь: все ручные окончательные удаления контакта, сделки и организации идут через `purgeFromTrash` (вызовы в `contacts/contacts.ts`, `deals/deals.ts`, `organizations/organizations.ts`) — так указал оркестратор в доработке. `author.db` — транзакция проекта запроса, тот же row-level security.
- Без него: строка ручного стирания жила бы до ближайшей ежедневной очистки (п. 1 тикета требует той же транзакции).
- Требование: [Что сделать, п. 1](../issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: скрытые сделки, которые ручное стирание контакта уносит мимо `purgeFromTrash` (`deals/dependents.ts`, `purgeDealsLeft`), теряют строки только при ежедневной очистке. Тест — на контакт; сделка и организация идут тем же вызовом, отдельно не проверены.

## 5. Что сознательно не меняли

- Сами ссылки `external_link` стёртых записей не трогаются: их держит синхронизация (объединение и удаление в Pipedrive, `contacts.ts`).
- Файлы `apps/api/src/pipedrive-sync/` и `purge.ts` не менялись.

## 6. Как проверено

- `pnpm vitest run apps/api/src/trash/ apps/api/src/contacts/contacts.test.ts apps/api/src/deals/deals.test.ts` — exit 0, 103 теста.
- Мутанты: без проверки записи по ссылке, прежнее «только строки со ссылкой», без `source` (крючок и ручное стирание), без сравнения id Pipedrive (оба), без вызова в `purgeFromTrash`, без `l.entity_id` записи, крючок первым, крючок только для контактов — каждый роняет `purgers.test.ts`. Без `l.entity_type = u.entity_type` в крючке — равносилен (шаг 2).
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. P2 слит в P1, потом P1 удалён в Pipedrive. Почему через 30 дней уходит и строка P2, хотя ссылки P2 к этому времени нет?
   - Ответ: крючок стирает строку, у которой в проекте нет ссылки Pipedrive на живую запись, — и «нет ссылки вовсе» тоже; ссылку P2 сняла синхронизация (`unlinkAbsorbed`).
   - Строки: `apps/api/src/trash/unmapped.ts:28-54`
2. Почему стирать строку без ссылки безопасно — не сотрёт ли крючок строку, которую синхронизация только что записала?
   - Ответ: синхронизация пишет строку и ссылку в одной транзакции; очистка видит обе или ни одной.
   - Строки: `apps/api/src/trash/unmapped.ts:28-54`
3. Почему крючок стоит в реестре последним, а не сразу после purger контактов?
   - Ответ: purger контактов стирает и скрытые сделки контакта уже после purger сделок; крючок после всех видит все стёртые в этом проходе записи, в той же транзакции.
   - Строки: `apps/api/src/trash/purgers.ts:221-225`

## 7. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг (36594384..9aed3f7e): все утверждения отчёта исполнителя подтвердились. Крючок очистки стирает и строки слитых id, у которых синхронизация сняла ссылку; ручное «стереть из корзины» (`purgeFromTrash`) стирает строки записи в той же транзакции под RLS.
>
> Act on: ничего.
>
> Consider:
> - Правило «строка без ссылки на живую запись стирается» держится на порядке записи: строка `pipedrive_unmapped` должна писаться в одной транзакции со ссылкой. Сейчас так у `contacts.ts:789`, `:935` (`relink` на `:811`, `:959`). Сделки тикета 11 должны писать так же — иначе строки полей брони (тикет 27) сотрёт суточная очистка. Требование передано в тикет 11.
> - Гонка: синхронизация заново связывает слитый id одновременно с очисткой (`apps/api/src/trash/unmapped.ts:38-50`) — свежая строка может стереться, вернётся при следующей правке записи в Pipedrive. Окно узкое, описано в Code story.
> - Сделки, которые ручное стирание контакта уносит мимо `purgeFromTrash` (`apps/api/src/deals/dependents.ts:35-39`), теряют строки только при суточной очистке (до 24 ч). Сейчас сделки строк не пишут.
>
> Noted:
> - `apps/api/src/trash/unmapped.ts:61-75`: ручной путь соединяет по `project_id`, транзакция проекта запроса — изоляция в порядке.
> - Строки слитых id удаляются сразу после `unlinkAbsorbed`; восстановление копии их не вернёт — данные устарели, так и задумано.
>
> Проверено: `pnpm lint` exit 0, `pnpm typecheck` exit 0, vitest `apps/api/src/trash/` exit 0 (29), contacts и deals exit 0 (74), четыре мутанта красные, story-check exit 0. CI 49164192203 зелёный.
> Не удалось проверить: гонка разобрана только по коду; ручное стирание сделки и организации тестом не покрыто (тот же вызов).
>
> Could not verify: гонка повторной связи и очистки разобрана только по коду.

Code: `apps/api/src/trash/unmapped.ts:38-50` · key lines: 38

```ts
    const { rows } = await sql<{ id: string }>`
      delete from pipedrive_unmapped u
      where u.entity_type = ${type}
        and not exists (
          select from external_link l
          where l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
        )
      returning u.id
    `.execute(trx)
```

Code: `apps/api/src/deals/dependents.ts:35-39` · key lines: 35

```ts
export async function purgeDealsLeft(db: Kysely<Database>, ids: readonly string[]) {
  for (const id of ids) {
    const left = await db.selectFrom('deal').select('id').where('id', '=', id).executeTakeFirst()
    if (left) await sql`select purge_from_trash('deal', ${id}::uuid)`.execute(db)
  }
```

Code: `apps/api/src/trash/unmapped.ts:61-75` · key lines: 61

```ts
export async function purgeRecordUnmapped(
  trx: Kysely<Database>,
  entity: { type: string; id: string },
): Promise<void> {
  await sql`
    delete from pipedrive_unmapped u
    using external_link l
    where l.entity_type = ${entity.type}
      and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_id = ${entity.id}
      and u.project_id = l.project_id
      and u.entity_type = l.entity_type
      and u.entity_id = l.external_id
  `.execute(trx)
}
```
