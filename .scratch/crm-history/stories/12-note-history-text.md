# Code story — crm-history 12: История заметок: прежний текст и удаление ключом в корзину

Kind: pr · Epic: crm-history · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

Владелец 2026-12-02 решил: правки и удаления заметок ключом API тоже откатываются (тикет 13). Для этого не хватало двух вещей. Правка заметки ключом писала в `change_log` только `updatedAt` «было → стало», без текста. Удаление ключом стирало заметку сразу и писало `deleted` `false → true`. Значит, нечего было вернуть: ни прежнего текста, ни самой заметки. Этот тикет готовит данные, движок отката он не меняет.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)

## 2. База: кто положил заметку в корзину и триггер стирания истории

Code: `packages/db/migrations/0034_note_history_text.ts:22-53` · key lines: 26, 29, 40, 50
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table note add column deleted_by_api_key_id uuid`.execute(db)
  await sql`
    alter table note
      add constraint note_deleted_by_api_key_fkey foreign key (project_id, deleted_by_api_key_id)
        references api_key (project_id, id),
      add constraint note_deleted_by_api_key_in_trash
        check (deleted_by_api_key_id is null or (deleted_at is not null and deleted_by is null))
  `.execute(db)
  await sql`grant update (deleted_by_api_key_id) on note to alpi_app`.execute(db)

  await sql`
    create function note_history_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.change_log l
        where l.project_id = old.project_id
          and l.entity_type = 'note'
          and l.entity_id = old.id;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function note_history_purge() from public`.execute(db)
  await sql`
    create trigger note_history_purge after delete on note
      for each row execute function note_history_purge()
  `.execute(db)
}
```
- Что делает: добавляет столбец `note.deleted_by_api_key_id` — ключ, положивший заметку в корзину. Составной внешний ключ не даёт записать туда ключ другого проекта. Проверка пускает значение только у заметки в корзине и не вместе с `deleted_by`. Триггер после удаления строки `note` стирает её строки `change_log` — в них теперь лежит текст заметки.
- Почему здесь: тикет требует новую миграцию со столбцом, правилом «только с `deleted_at`», правом `UPDATE` для роли приложения и триггером «как `registration_history_purge`» (`0030_webinar_views.ts`). У роли приложения нет `DELETE` на `change_log`, поэтому стирает функция `security definer`. Условие «не вместе с `deleted_by`» тикет не требовал: оно добавлено без владельца, подтвердить.
- Без него: текст заметки оставался бы в истории после окончательного удаления из корзины, удаления по сессии и каскада от сделки, контакта или организации. Корзина не знала бы, какой ключ удалил заметку.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: строки `history_operation_record` триггер не трогает. Так и задумано (тикет 01): откат покажет такую заметку «видалено остаточно». `down` стирает строки `text`, иначе текст пережил бы заметку. Каскад от контакта и организации отдельным тестом не проверен; проверены корзина, сессия и сделка.

## 3. Правка ключом: строка `text` с прежним текстом

Code: `apps/api/src/notes/notes.ts:247-249` · key lines: 247, 248
```ts
  if (c.get('actor').type === 'api_key' && note.text !== text.value) {
    await recordNoteChange(c, note.id, { field: 'text', before: note.text, after: text.value })
  }
```
- Что делает: правка заметки ключом пишет одну строку истории `text` «прежний текст → новый» той же транзакцией. Строки `updatedAt` больше нет. Если текст не изменился, строки тоже нет. Правка по сессии ничего не пишет.
- Почему здесь: тикет называет `notes.ts` и запись `text`. Пустая правка не пишется, как `diffFields` у других записей (`change-log/record.ts`): иначе одинаковые «было» и «стало» выглядели бы как правка.
- Без него: тикет 13 не смог бы вернуть прежний текст.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: запрос ключа, который не изменил текст, операцию не оставляет: операция создаётся при первой строке истории (тикет 01). Для отката это ничего не меняет — откатывать там нечего. Отдельного теста на такой запрос нет.

## 4. Удаление ключом — в корзину; восстановление — в историю

Code: `apps/api/src/notes/notes.ts:255-288` · key lines: 260, 265, 267, 283, 286
```ts
async function deleteNote(c: Ctx, type: EntityType): Promise<Result<null>> {
  const found = await ownNote(c, type, 'delete')
  if (!found.ok) return found
  const { id } = found.value.note
  const actor = c.get('actor')
  if (actor.type === 'user') {
    await c.get('db').deleteFrom('note').where('id', '=', id).execute()
    return ok(null)
  }
  // Строка заблокирована в ownNote: заметка ещё жива.
  const deletedAt = await trashAttached(c.get('db'), 'note', id, { apiKeyId: actor.apiKeyId })
  if (!deletedAt) return refuse(404, 'NOTE_NOT_FOUND')
  await recordNoteChange(c, id, { field: 'deletedAt', before: null, after: iso(deletedAt) })
  return ok(null)
}

/**
 * Заметка из корзины (тикет crm-history/02) обратно к записи: право «корзина: изменять» (маршрут)
 * и запись в охвате изменения; в историю — `deletedAt` «время → null» (тикет crm-history/12).
 * Заметки нет в корзине этой записи — 404.
 */
async function restoreNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  const found = await trashedNote(c, type)
  if (!found.ok) return found
  const { entity, id, deletedAt } = found.value
  await c
    .get('db')
    .updateTable('note')
    .set({ deleted_at: null, deleted_by: null, deleted_by_api_key_id: null })
    .where('id', '=', id)
    .execute()
  await recordNoteChange(c, id, { field: 'deletedAt', before: iso(deletedAt), after: null })
  return ok(view(await selectNotes(c, entity).where('note.id', '=', id).executeTakeFirstOrThrow()))
}
```
- Что делает: удаление по сессии, как прежде, стирает заметку сразу. Удаление ключом кладёт её в корзину от имени ключа и пишет `deletedAt` `null → время`; ответ тот же — `204`. Восстановление любой заметки пишет `deletedAt` «время → null» от автора запроса и снимает ключа-автора удаления.
- Почему здесь: тикет называет `notes.ts` (удаление ключом в корзину, история восстановления). История восстановления нужна затем, чтобы возврат человеком того, что удалил ключ, стал правкой после операции, и откат её не трогал (ответ владельца 2).
- Без него: удалённую ключом заметку нечего было бы вернуть. Без обнуления `deleted_by_api_key_id` восстановление упало бы на проверке `note_deleted_by_api_key_in_trash`.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: ветка `refuse(404)` после `trashAttached` на практике недостижима: `ownNote` держит строку `FOR UPDATE`. Она оставлена, чтобы не писать историю без корзины.

## 5. Корзина от имени ключа

Code: `apps/api/src/trash/attached.ts:40-62` · key lines: 48, 53
```ts
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  deletedBy: TrashedBy,
): Promise<Date | null> {
  if (!UUID.test(id)) return null
  const byKey = typeof deletedBy === 'object' && deletedBy !== null
  if (byKey && type !== 'note') throw new Error('от имени ключа в корзину кладётся только заметка')
  const query = byKey
    ? db.updateTable('note').set({
        deleted_at: sql`now()`,
        deleted_by: null,
        deleted_by_api_key_id: deletedBy.apiKeyId,
      })
    : db.updateTable(type).set({ deleted_at: sql`now()`, deleted_by: deletedBy })
  const row = await query
    .where('id', '=', id.toLowerCase())
    .where('deleted_at', 'is', null)
    .returning('deleted_at')
    .executeTakeFirst()
  return row?.deleted_at ? new Date(row.deleted_at) : null
}
```
- Что делает: кладёт заметку или файл в корзину от имени пользователя или, только заметку, от имени ключа. Возвращает время корзины, по нему пишется строка истории. Раньше возвращала `true`/`false`; вызов движка отката (`history/key-undo/parts.ts`, `!(await trashAttached(…))`) работает как прежде.
- Почему здесь: тикет называет `trash/attached.ts` — «в корзину от имени ключа». Перегрузка с `'note'` не даёт передать ключ для файла на уровне типов; у файла столбца ключа нет.
- Без него: маршрут заметки ставил бы корзину сам, мимо общей функции корзины.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: ветка исключения для файла с ключом проверена только типами, теста нет.

## 6. Название ключа в списке корзины

Code: `apps/api/src/trash/routes.ts:115-120` · key lines: 117
```ts
    .select(
      (type === 'note'
        ? sql<string | null>`(select k.name from api_key k where k.id = a.deleted_by_api_key_id)`
        : sql<string | null>`null`
      ).as('deleted_by_key_name'),
    )
```
- Что делает: для заметки корзина читает название ключа, положившего её в корзину, и отдаёт его в `deletedByName` вместо имени пользователя.
- Почему здесь: тикет называет `trash/routes.ts` — «корзина показывает имя ключа». Подзапрос идёт в транзакции проекта, и RLS таблицы `api_key` пускает только ключи этого проекта.
- Без него: корзина показала бы удалённую ключом заметку без автора удаления.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: веб-клиент не менялся: он показывает `deletedByName` как строку.

## 7. Временное ожидание в тесте отката ключа

Code: `apps/api/src/history/key-undo/key-undo.test.ts:1038-1044` · key lines: 1038, 1042
```ts
      // временно, чинит тикет 13: удалённая ключом заметка лежит в корзине, а движок даёт любой
      // созданной записи в корзине TRASHED_AFTER (history/undo/engine.ts). Правильно — «повернуто»
      // без действия: заметка и так в корзине.
      expect(itemsOf(report.items, gone)).toEqual([
        expect.objectContaining({ field: null, outcome: 'skipped', reason: 'TRASHED_AFTER' }),
      ])
      expect((await noteRow(gone))?.deleted_at).not.toBeNull()
```
- Что делает: фиксирует текущее, неправильное поведение движка для заметки, которую ключ создал и удалил в периоде. Помечено «временно, чинит тикет 13».
- Почему здесь: тикет прямо требует это ожидание с этой пометкой; движок тикет 12 не меняет.
- Без него: тест отката ключа упал бы, или ожидание пришлось бы молча ослабить.
- Требование: [Что сделать](../issues/12-note-history-text.md#что-сделать)
- Риски и пробелы test-ов: до тикета 13 откат ключа показывает такую заметку «видалено після операції». Комментарий у `NOTE_UNDO_BASE` в `history/key-undo/parts.ts` («прежний текст не хранится») устарел. Файл не входит в список тикета, его правит тикет 13.

## 8. Что сознательно не меняли

Движок отката (`history/undo/engine.ts`, `history/key-undo/parts.ts`) не менялся: заметка по-прежнему `wholeRecord`, правки и удаления заметок ключом — «не відкочується». Прежние строки `updatedAt` и `deleted`, записанные до тикета, остаются как есть. Удаление заметки по сессии, в том числе чужой заметки ключа пользователем с правом «удалять», — по-прежнему сразу.

## 9. Как проверено

`pnpm vitest run apps/api/src/trash/attached.test.ts apps/api/src/deals/api-key.test.ts apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/notes/migration.test.ts` — exit 0, 61 тест. `pnpm verify` — exit 0, 1575 тестов. `gate fast` — exit 0 (lint и typecheck). Семь мутантов красные:
- правка ключом снова пишет `updatedAt`;
- миграция без триггера;
- правка по сессии пишет `text`;
- удаление ключом стирает строку;
- восстановление без истории;
- восстановление не снимает ключ;
- корзина без названия ключа.

## Проверить себя

1. Почему строки истории заметки стирает триггер базы, а не код API при удалении?
   - Ответ: у роли приложения нет `DELETE` на `change_log`, а заметку удаляют и каскады (окончательное удаление сделки, контакта, организации), которые API не видит. Функция `security definer` после удаления строки `note` ловит все пути.
   - Строки: `packages/db/migrations/0034_note_history_text.ts:33-52`
2. Зачем восстановлению любой заметки строка `deletedAt` «время → null», если откат удалений ещё не написан?
   - Ответ: возврат человеком заметки, удалённой ключом, должен быть правкой после операции. Тогда откат ключа (тикет 13) не вернёт её обратно в корзину. Без строки истории движок этого не увидит.
   - Строки: `apps/api/src/notes/notes.ts:279-286`
3. Что сломалось бы при восстановлении, если не обнулить `deleted_by_api_key_id`?
   - Ответ: проверка `note_deleted_by_api_key_in_trash` пускает ключ только при `deleted_at is not null`. `UPDATE` с `deleted_at = null` и оставленным ключом упал бы с ошибкой базы.
   - Строки: `packages/db/migrations/0034_note_history_text.ts:28-29`, `apps/api/src/notes/notes.ts:283`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/deals/api-key.test.ts вырос до 1052 строк (предупреждение gate «file over 1000 lines») — вынести describe «правка заметки ключом — прежний текст в истории» в отдельный файл.
> Noted: [low] вне «Where in code» изменены ещё apps/api/src/history/undo/migration.test.ts, apps/api/src/trash/migration.test.ts, packages/db/src/project-isolation.test.ts (0034 в списках миграций) — правки нужные, отчёт их не назвал. Не проверено: каскад при окончательном удалении контакта и организации с заметкой (держит тот же триггер), повтор нестабильного webhook-endpoints/catch-up.test.ts.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 75479
>
> could not verify: окончательное удаление контакта или организации с заметкой — отдельного теста нет, держит тот же триггер.
> could not verify: повтор нестабильного webhook-endpoints/catch-up.test.ts — в прогоне проверяющего прошёл.
