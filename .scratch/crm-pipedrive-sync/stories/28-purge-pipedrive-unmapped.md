# Code story — crm-pipedrive-sync 28: Очистка pipedrive_unmapped при окончательном удалении записи

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Таблица `pipedrive_unmapped` хранит то, что синхронизация не разложила по полям CRM: значения пользовательских полей (`custom_fields`, тикет 08) и нераспознанные телефоны, email, длинные имена (`standard_fields`, тикет 09). Строка ключена `(entity_type, id Pipedrive)`. Очистка корзины через 30 дней стирала запись CRM, но эту строку не трогала: телефон и имя оставались, пока жив проект.
- Требование: [Что сделать](../issues/28-purge-pipedrive-unmapped.md#что-сделать)

## 2. Строка уходит, когда у её ссылки Pipedrive больше нет записи

Code: `apps/api/src/trash/purgers.ts:229-250` · key lines: 237, 239, 240, 241, 242
```ts
function pipedriveUnmappedPurger(types: readonly string[]): TrashPurger {
  return {
    async purgeExpired(trx) {
      let deleted = 0
      for (const type of types) {
        const { rows } = await sql<{ id: string }>`
          delete from pipedrive_unmapped u
          using external_link l
          where u.entity_type = ${type}
            and l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and not exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
          returning u.id
        `.execute(trx)
        deleted += rows.length
      }
      return deleted
    },
  }
}
```

- Что делает: для каждого типа записей реестра корзины стирает строки `pipedrive_unmapped`, чья ссылка Pipedrive того же типа в проекте (`external_link`, `source = 'pipedrive'`, `external_id` = id Pipedrive строки) ведёт на запись, которой в таблице типа уже нет. Возвращает число стёртых строк.
- Почему здесь: тикет называет `apps/api/src/trash/purgers.ts`. Ссылка после окончательного удаления записи остаётся (синхронизация держит её: `trashLinked` в `pipedrive-sync/contacts.ts` — «ссылка удалённого id остаётся»; тест п. 1 это подтверждает, иначе строка не нашлась бы). Поэтому стёртая запись — это ссылка без записи, и определять её можно после всех purger, не меняя их. Ссылка, которую объединение перевело на другую копию (`relink`, `mergeLinked`), ведёт на живую запись — её строка остаётся (тикет, п. 3). Имя таблицы = тип ссылки — так в `SOURCE_TIMES` миграции 0059 и `PartyEntity` в `contacts.ts`.
- Без него: телефоны, email и имена из Pipedrive живут после стирания записи (находка S2 ревью тикета 09).
- Требование: [Что сделать, п. 1 и 3](../issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: `r.id::text = l.entity_id`, а не `l.entity_id::uuid`: ссылка с id не в виде uuid не обрывает очистку проекта ошибкой приведения. Цена — сравнение по тексту не берёт первичный ключ; на ежедневной задаче и объёмах проекта это не замечено, но не измерялось. Проект ограничивает транзакция `withProject` (row-level security обеих таблиц); `l.project_id = u.project_id` — вторая граница внутри соединения.

## 3. Один крючок на весь реестр, последним

Code: `apps/api/src/trash/purgers.ts:252-256` · key lines: 254, 255
```ts
/** Реестр из `purgers` и крючка pipedrive_unmapped по их типам — последним. */
function withPipedriveUnmapped(purgers: ReadonlyArray<[string, TrashPurger]>): TrashRegistry {
  const types = purgers.map(([type]) => type)
  return new Map([...purgers, [PIPEDRIVE_UNMAPPED_PURGE, pipedriveUnmappedPurger(types)]])
}
```

- Что делает: добавляет в конец реестра запись `pipedrive_unmapped`, которая знает все типы реестра. `TRASH_PURGERS` и `trashPurgers(storage)` собираются через неё: задачи, сделки, контакты, организации, а в API ещё заметки и файлы.
- Почему здесь: тикет, п. 2 — «один общий крючок в реестре очистки, а не по копии в каждом purger». `purgeProjectTrash` (purge.ts) проходит реестр по порядку в одной транзакции `withProject`, поэтому крючок последним стоит в той же транзакции, что и стирание (п. 1). Последним — потому что контакт уносит и скрытые сделки (`purgeDealsLeft`), уже после purger сделок.
- Без него: сделки, которые пишет тикет 11, пришлось бы добавлять отдельно; крючок раньше записей не увидел бы стёртое в этом проходе.
- Требование: [Что сделать, п. 2](../issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: в результате `purgeProjectTrash` появляется ключ `pipedrive_unmapped` (число строк, а не записей); `purgeTrash` результат не читает. Тест `wiring.test.ts` обновлён: ключ стоит последним в реестре API.

## 4. Что сознательно не меняли

- Окончательное удаление вручную («стереть» в корзине, `DELETE /v1/contacts/{id}/permanent` и подобные) — вне файлов тикета. Его строки `pipedrive_unmapped` уходят при ближайшей ежедневной очистке: после стирания ссылка без записи, и крючок её находит. Не в той же транзакции.
- Сами ссылки `external_link` стёртых записей не трогаются: их держит синхронизация (объединение и удаление в Pipedrive, `contacts.ts`).
- Файлы `apps/api/src/pipedrive-sync/` и `purge.ts` не менялись.

## 5. Как проверено

- `pnpm vitest run apps/api/src/trash/purgers.test.ts apps/api/src/trash/wiring.test.ts apps/api/src/trash/attached.test.ts apps/api/src/trash/migration.test.ts` — exit 0, 27 тестов. До кода новый `purgers.test.ts` — 5 красных из 7.
- Мутанты (без `source`, без сравнения типа ссылки, без сравнения id Pipedrive, `not exists` → `exists`, крючок первым в реестре, крючок только для контактов) — каждый роняет `purgers.test.ts`.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Контакт A слит в Pipedrive в контакт B: ссылка id A ведёт на копию B, копия A стёрта очисткой. Что станет со строкой `pipedrive_unmapped` id A и почему?
   - Ответ: останется: её ссылка ведёт на живую копию B, а крючок стирает строку только когда записи по ссылке нет.
   - Строки: `apps/api/src/trash/purgers.ts:229-250`
2. Почему крючок стоит в реестре последним, а не сразу после purger контактов?
   - Ответ: purger контактов стирает и скрытые сделки контакта уже после purger сделок; крючок после всех видит все стёртые в этом проходе записи, в той же транзакции.
   - Строки: `apps/api/src/trash/purgers.ts:252-256`
3. Почему сравнение `r.id::text = l.entity_id`, а не приведение ссылки к uuid?
   - Ответ: ссылка с id не в виде uuid оборвала бы ошибкой очистку всего проекта; текстовое сравнение просто не найдёт записи — а записи с таким id в таблице с uuid и быть не может.
   - Строки: `apps/api/src/trash/purgers.ts:229-250`
