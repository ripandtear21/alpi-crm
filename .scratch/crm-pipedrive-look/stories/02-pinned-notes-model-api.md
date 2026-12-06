# Code story — crm-pipedrive-look 02: Закреплённые заметки: столбец pinned_at, закрепить и открепить, отбор закреплённых — сессией и ключом

Kind: pr · Epic: crm-pipedrive-look · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

Заметку сделки, контакта или организации нельзя было закрепить (в Pipedrive это pinned note). Интерфейс «Фокус» (тикет 32), перенос из Pipedrive (`crm-pipedrive-sync/25`) и сервисы `crm-integrations-api` ждут модель и API: столбец `note.pinned_at`, `PUT` и `DELETE .../notes/{noteId}/pin`, `pinned` при создании, отбор `?pinned=` и `pinnedAt` в ответе. Нужны и пределы, которые владелец подтвердил 2026-12-04: любая заметка записи, не больше 100 закреплённых на запись.
- Требование: [Что сделать](../issues/02-pinned-notes-model-api.md#что-сделать), [Модель данных](../spec.md#модель-данных)

## 2. Столбец, частичные индексы и право роли приложения

Code: `packages/db/migrations/0051_note_pinned.ts:21-30` · key lines: 22, 25, 26, 29
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table note add column pinned_at timestamptz`.execute(db)
  for (const target of TARGETS) {
    await sql`
      create index ${sql.id(indexName(target))} on note (project_id, ${sql.id(target)})
        where pinned_at is not null
    `.execute(db)
  }
  await sql`grant insert (pinned_at), update (pinned_at) on note to alpi_app`.execute(db)
}
```
- Что делает: добавляет `note.pinned_at` (null — не закреплена). Создаёт три частичных индекса `(project_id, deal_id|contact_id|organization_id) where pinned_at is not null`. Даёт роли приложения `alpi_app` право задавать и менять только этот столбец.
- Почему здесь: тикет называет новую миграцию и эти индексы в пункте 1 «Что сделать». Права на столбцы `note` в проекте выдаются списком (`0012_notes_files.ts`), поэтому нужен отдельный `grant`.
- Без него: роль приложения получила бы `permission denied for table note` на любом закреплении. Без индексов отбор и счёт закреплённых читали бы все заметки записи.
- Требование: [Что сделать](../issues/02-pinned-notes-model-api.md#что-сделать), п. 1
- Риски и пробелы test-ов: откат и повторное применение проверяет `packages/db/src/project-isolation.test.ts`. Список миграций в нём дополнен `0051_note_pinned`, хотя файла нет в «Where in code» тикета. Индексы тест не проверяет: используются ли они планом, не проверено.

## 3. Закрепить и открепить — любую заметку записи, повтор ничего не меняет

Code: `apps/api/src/notes/notes.ts:392-416` · key lines: 394, 404, 405, 412, 415
```ts
async function pinNote(c: Ctx, type: EntityType, pinned: boolean): Promise<Result<NoteView>> {
  // Строка записи — до строки заметки, как в ownNote (слияние держит записи и переносит заметки).
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value)
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  if (!note) return refuse(404, 'NOTE_NOT_FOUND')
  if ((note.pinned_at !== null) !== pinned) {
    if (pinned) {
      const allowed = await pinAllowed(c, entity.value)
      if (!allowed.ok) return allowed
    }
    await c
      .get('db')
      .updateTable('note')
      .set({ pinned_at: pinned ? sql<Date>`now()` : null })
      .where('id', '=', note.id)
      .execute()
    await recordPin(c, entity.value, note.id, pinned)
  }
```
- Что делает: проверяет запись на изменение (`entityFor(..., 'write')`: вне охвата чтения — 404, видна, но вне охвата изменения — 403). Затем блокирует заметку этой записи. Заметка в корзине, чужой записи или с чужим id даёт `404 NOTE_NOT_FOUND`. Автора заметки код не проверяет: закрепить можно любую заметку записи. Если состояние уже такое, как просят, ничего не пишется. Иначе меняется `pinned_at`, и в журнал проекта идёт `note.pinned` или `note.unpinned` с автором запроса.
- Почему здесь: тикет называет `apps/api/src/notes/**`. Порядок «запись, потом заметка» повторяет `ownNote`: комментарий там ссылается на слияние (`crm-intake/12`), которое держит записи и переносит заметки.
- Без него: с проверкой `ownedBy`, как у `PATCH`, ключ не смог бы закрепить заметку менеджера, а это требование владельца. Без сравнения состояний каждый повтор писал бы в журнал и сдвигал `pinnedAt`.
- Требование: [Что сделать](../issues/02-pinned-notes-model-api.md#что-сделать), п. 2–4; [Done when](../issues/02-pinned-notes-model-api.md#done-when), п. 1, 2, 6
- Риски и пробелы test-ов: мутанты «`'read'` вместо `'write'`», «без сравнения состояний» и «перепутан код журнала» роняют `apps/api/src/notes/pinned.test.ts`. Ответ 403 для видимой сделки вне охвата изменения решён оркестратором без владельца. Он записан в «Результате» с пометкой «подтвердить».

## 4. Предел 100 — под рекомендательной блокировкой записи

Code: `apps/api/src/notes/notes.ts:153-167` · key lines: 155, 162, 163, 166
```ts
async function pinAllowed(c: Ctx, entity: EntityRef): Promise<Result<null>> {
  const db = c.get('db')
  await sql`select pg_advisory_xact_lock(hashtextextended(${`note_pin:${entity.id}`}, 0))`.execute(
    db,
  )
  const { count } = await db
    .selectFrom('note')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('project_id', '=', c.get('projectId'))
    .where(ENTITY_COLUMN[entity.type], '=', entity.id)
    .where('pinned_at', 'is not', null)
    .where('deleted_at', 'is', null)
    .executeTakeFirstOrThrow()
  return Number(count) < MAX_PINNED_NOTES ? ok(null) : refuse(422, 'PIN_LIMIT_REACHED')
}
```
- Что делает: берёт блокировку `pg_advisory_xact_lock` по id записи до конца транзакции. Считает живые закреплённые заметки записи: заметки в корзине не входят. На ста закреплённых отвечает `422 PIN_LIMIT_REACHED`. Функцию зовут и закрепление, и создание с `pinned: true`.
- Почему здесь: предел записан в спецификации («Контракт меток и закреплений»). Блокировка — тот же приём, что у предела меток (`deal-labels.ts`, тикет 41). Почему заметки в корзине не считаются, нигде не записано: это решение исполнителя, оно отражено в «Результате».
- Без него: у организации `entityFor` строку не блокирует, и два одновременных закрепления на 99 заметках оба увидели бы 99.
- Требование: [Done when](../issues/02-pinned-notes-model-api.md#done-when), п. 3
- Риски и пробелы test-ов: мутанты «`<=` вместо `<`», «заметки в корзине считаются» и «создание без проверки предела» роняют тесты. Гонку двух запросов тест не воспроизводит. Восстановление из корзины и слияние могут дать больше 100 закреплённых: это долг, записанный в «Результате».

## 5. Отбор `?pinned=` — порядок и курсор прежние

Code: `apps/api/src/notes/notes.ts:203-205` · key lines: 204
```ts
  if (pinned !== undefined) {
    query = query.where('note.pinned_at', pinned === 'true' ? 'is not' : 'is', null)
  }
```
- Что делает: добавляет к выборке заметок записи условие на `pinned_at`. Сортировка `created_at desc, id desc` и курсор не меняются. Неверное значение получает `400 INVALID_NOTE` с `path: pinned`: его отказывает zod-схема маршрута, и та же проверка повторена в коде.
- Почему здесь: тикет, п. 2: «порядок и курсор прежние».
- Без него: интерфейсу «Фокус» и сервисам пришлось бы листать все заметки записи.
- Требование: [Что сделать](../issues/02-pinned-notes-model-api.md#что-сделать), п. 2
- Риски и пробелы test-ов: мутант «условие наоборот» роняет тесты. Курсор вместе с `?pinned=` отдельным тестом не проверен.

## 6. Почему «Час оновлення» сделки не сдвигается

Code: `packages/db/migrations/0040_deal_touch.ts:63-67` · key lines: 64
```ts
  await sql`
    create trigger deal_touch after insert on note
      referencing new table as new_rows
      for each statement execute function public.deal_touch()
  `.execute(db)
```
- Что делает: триггер `deal_touch` срабатывает только на `insert` в `note`. Закрепление и открепление — это `update`, поэтому `deal.updated_at` они не трогают. Новая заметка с `pinned: true` — это вставка, и время она сдвигает, как любая новая заметка.
- Почему здесь: тикет, п. 4, и урок `crm-filters/21` из брифа. Код триггера не менялся, тест подтверждает его поведение для нового пути.
- Без него: если бы закрепление сдвигало «Час оновлення», застоявшаяся сделка оживала бы от одного щелчка «Закріпити».
- Требование: [Что сделать](../issues/02-pinned-notes-model-api.md#что-сделать), п. 4; [Done when](../issues/02-pinned-notes-model-api.md#done-when), п. 3
- Риски и пробелы test-ов: тест «закрепление и открепление не сдвигают «Час оновлення» сделки» в `pinned.test.ts`. Если позже кто-то добавит триггер на `update of pinned_at`, тест станет красным.

## 7. Что сознательно не меняли

- Правку текста заметки (`PATCH`, `PUT .../notes/:noteId`) и её проверку автора `ownedBy`: ключ по-прежнему не меняет текст чужой заметки (403). Тест в `pinned.test.ts` это подтверждает.
- Историю записи (`change_log`) и события вебхуков: закрепление пишется только в журнал проекта, поэтому откат операций ключа (`crm-history/13`) его не возвращает. Это долг, записанный в «Результате».
- `restoreNote` и слияние (`apps/api/src/merge`): они переносят `pinned_at` как есть, без проверки предела.

## 8. Как проверено

- `pnpm vitest run apps/api/src/notes/pinned.test.ts apps/api/src/notes/migration.test.ts` — 15 тестов, exit 0.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` — 63 теста, exit 0.
- `pnpm vitest run apps/web/src/routes/settings/audit-page.test.tsx apps/api/src/deals/updated-at-touch.test.ts` — 30 тестов, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): предел `<=`, заметки в корзине в счёте, отбор наоборот, без сравнения состояний, `'read'` вместо `'write'`, перепутан код журнала, создание без записи в журнал, создание без проверки предела. Каждый роняет `pinned.test.ts`.

## Проверить себя

1. Почему закрепление проверяет запись через `entityFor(..., 'write')`, а не автора заметки, как `PATCH`?
   - Ответ: закрепить можно любую заметку записи, и пользователем, и ключом. Право — изменять запись в её охвате, а текст по-прежнему меняет только автор.
   - Строки: `apps/api/src/notes/notes.ts:392-416`
2. Зачем перед подсчётом закреплённых брать рекомендательную блокировку?
   - Ответ: строку организации `entityFor` не блокирует. Без блокировки два одновременных закрепления на 99 заметках оба насчитали бы 99, и закреплённых стало бы 101.
   - Строки: `apps/api/src/notes/notes.ts:153-167`
3. Почему закрепление не сдвигает «Час оновлення» сделки, а создание закреплённой заметки сдвигает?
   - Ответ: триггер `deal_touch` висит только на `insert` в `note`. Закрепление — это `update`, а создание — вставка.
   - Строки: `packages/db/migrations/0040_deal_touch.ts:63-67`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: гонка двух закреплений у предела 100 тестом не воспроизводится (защита — pg_advisory_xact_lock, notes.ts:153-167); курсор вместе с ?pinned= отдельным тестом не проверен.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 74735
> could not verify: гонку двух одновременных закреплений у предела 100 тест не воспроизводит (порядок блокировок прочитан: запись, заметка, рекомендательная блокировка последней).
> could not verify: курсор вместе с ?pinned= отдельным тестом не проверен (условие ставится до сортировки и курсора, notes.ts:203-205).
