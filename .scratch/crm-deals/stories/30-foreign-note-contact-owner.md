# Code story — crm-deals 30: Чужая заметка правится, владелец видит свой контакт

Kind: pr · Epic: crm-deals · Ticket: 30 · PR: - · Language: ru

## 1. Что было не так

Менеджера ставили владельцем контакта, а открыть контакт он не мог, пока у него не было сделки с этим человеком. Чужую заметку правил только её автор, а удалённая человеком заметка стиралась сразу.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)

## 2. Владелец — ещё одно правило охвата

Code: `apps/api/src/contacts/scope.ts:48-52` · key lines: 49, 52
```ts
export const OWNER_RULE: ContactScopeRule = (eb, scope, viewer) =>
  scopePredicate(eb, scope, viewer, 'contact.owner_id')

/** Контакт свой сам по себе, без сделок: по владельцу или создателю. */
export const OWN_CONTACT_RULES: readonly ContactScopeRule[] = [OWNER_RULE, CREATED_BY_RULE]
```
- Что делает: открывает контакт, у которого владелец — пользователь (охват «свої») или участник любой его команды («команда»). Ключу API не открывает ничего: владелец — всегда человек.
- Почему здесь: пункты 3 и 5 тикета: правило одно на все места. Списки, счётчики, поиск, дубли, карточка, лента, отборы и выгрузка уже брали охват из этого файла.
- Без него: владелец получал бы «не найдено» на свой контакт.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: создатель контакта видит его и после смены владельца: это прежнее правило, тикет его не отменял. Скорость — в таблице «Результата».

## 3. Карточка говорит, что закрытые записи есть

Code: `apps/api/src/contacts/hidden.ts:30-52` · key lines: 31, 39, 44, 48
```ts
export async function hasHiddenRecords(reader: ContactReader, id: string): Promise<boolean> {
  if (seesAll(reader, 'deals') && seesAll(reader, 'tasks')) return false
  const dealVisible = dealReadPredicate(reader, sql.ref('d.owner_id'))
  const live = sql`d.deleted_at is null and d.merged_into_id is null`
  const { rows } = await sql<{ hidden: boolean }>`
    select exists (
        select 1 from deal d
        where d.primary_contact_id = ${id} and ${live} and ${dealVisible} is not true
      ) or exists (
        select 1 from deal_participant p join deal d on d.id = p.deal_id
        where p.contact_id = ${id} and ${live} and ${dealVisible} is not true
      ) or exists (
        select 1 from task_contact tc join task tk on tk.id = tc.task_id
        where tc.contact_id = ${id} and tk.deleted_at is null
          and ${taskReadPredicate(reader, sql.ref('tk.owner_id'))} is not true
      ) or exists (
        select 1 from registration r left join deal d on d.id = r.deal_id
        where r.contact_id = ${id} and (r.deal_id is null or (${live}))
          and (${registrationReadPredicate(reader)}) is not true
      ) as hidden
  `.execute(reader.db)
  return rows[0]?.hidden ?? false
}
```
- Что делает: проверяет, есть ли у контакта сделка, задача или заявка вне охвата читающего. Ответ — одно «да» или «нет».
- Почему здесь: пункт 4 тикета: сказать о недоступных записях без чисел и названий.
- Без него: владелец думал бы, что с клиентом никто не работает.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: записи в корзине и слитые сделки не считаются: их не видно никому.

## 4. Слияние не выдаёт число чужих сделок

Code: `apps/api/src/merge/hidden-records.ts:40-53` · key lines: 45, 47, 51
```ts
export async function dealCounts(
  actor: MergeActor,
  items: readonly MovedItem[],
): Promise<DealCounts> {
  const ids = movedDealIds(items)
  const visible = await visibleDealIds(actor, ids)
  const seen = (kind: string) =>
    items.filter((item) => item.kind === kind && visible.has(item.itemId ?? '')).length
  return {
    deals: seen('deal'),
    participations: seen('deal_participant'),
    dealsHidden: visible.size < ids.length,
  }
}
```
- Что делает: считает только сделки, которые пользователь видит. О прочих — признак `dealsHidden`. Раньше в ответе было их число.
- Почему здесь: пункты 4 и 5 тикета: владелец может объединять свои контакты, а на них бывают чужие сделки. Признак вместо числа — решение исполнителя, оно в «Результате».
- Без него: предпросмотр называл бы владельцу число чужих сделок.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: сами чужие сделки при слиянии по-прежнему переходят: так было и раньше, об этом сказано в окне.

## 5. Кто меняет и удаляет заметку

Code: `apps/api/src/notes/notes.ts:405-427` · key lines: 422, 424
```ts
async function ownNote(
  c: Ctx,
  type: EntityType,
): Promise<Result<{ entity: EntityRef; note: NoteRow }>> {
  // Строка записи (FOR SHARE) — до строки заметки (тикет crm-intake/12): слияние контактов и
  // сделок держит записи FOR UPDATE и потом переносит их заметки; порядок «заметка, потом
  // запись» сцепился бы с ним (40P01).
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read', { lock: true })
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value)
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  if (!note) return refuse(404, 'NOTE_NOT_FOUND')
  const allowed = changesOthers(c, type) || (ownedBy(c, note) && entityCan(c, type, 'edit'))
  if (!allowed) return refuse(403, 'PERMISSION_DENIED')
  const writable = await entityFor(c, type, entity.value.id, 'write')
  if (!writable.ok) return writable
  return ok({ entity: entity.value, note })
}
```
- Что делает: любую заметку меняет человек с правом «удалять» у этой записи. Свою — и тот, кто может менять запись. Запись в обоих случаях должна быть в охвате изменения.
- Почему здесь: пункты 1 и 2 тикета. Ключу API чужая заметка по-прежнему закрыта — решение исполнителя: так обещает описание API.
- Без него: право «удалять» открывало бы заметки у записей, которых человек не видит.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: порядок блокировок прежний: сначала запись, потом заметка. Отдельного test-а на одновременную правку нет.

## 6. Правка оставляет автора и прежний текст

Code: `apps/api/src/notes/notes.ts:438-465` · key lines: 449, 456, 460
```ts
async function updateNote(c: Ctx, type: EntityType): Promise<Result<NoteView>> {
  if (!entityCan(c, type, 'edit') && !changesOthers(c, type)) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const text = await readText(c)
  if (!text.ok) return text
  const found = await ownNote(c, type)
  if (!found.ok) return found
  const { entity, note } = found.value
  // Тот же текст — не правка: ни отметки, ни нового времени. Иначе правка из Pipedrive, сделанная до
  // такого сохранения, сочлась бы устаревшей и пропала (pipedrive-sync/notes.ts).
  if (note.text !== text.value) {
    await c
      .get('db')
      .updateTable('note')
      .set({
        text: text.value,
        updated_at: new Date(),
        ...editedBy(requestAuthor(c.get('actor'))),
      })
      .where('id', '=', note.id)
      .execute()
    await recordNoteChange(c, note.id, { field: 'text', before: note.text, after: text.value })
  }
  return ok(
    view(await selectNotes(c, entity).where('note.id', '=', note.id).executeTakeFirstOrThrow()),
  )
}
```
- Что делает: ставит отметку, кто и когда изменил, и пишет прежний текст в историю. Тот же текст правкой не считается: ни отметки, ни нового времени.
- Почему здесь: пункт 1 тикета: автор прежний, рядом — кто изменил, прежний текст в истории.
- Без него: чужие слова стояли бы под именем автора, а исходный текст пропал бы. А пустое сохранение отбрасывало бы правку, которую раньше сделали в Pipedrive.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: две правки подряд с одним временем стоят в истории по id.

## 7. Стёртая заметка помнит свою версию

Code: `packages/db/migrations/0087_note_edited.ts:36-48` · key lines: 42, 44
```ts
    create function note_removed_version() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      update public.external_link l
        set removed_version = old.updated_at
        where l.project_id = old.project_id
          and l.entity_type = 'note'
          and l.entity_id = old.id::text;
      return null;
    end
    $$
```
- Что делает: когда из корзины окончательно уходит заметка, которую удалил человек или ключ, её версия остаётся в ссылке на Pipedrive.
- Почему здесь: пункт 7 тикета. Триггер, а не код API: заметку стирают и очистка через 30 дней, и человек, и удаление самой записи.
- Без него: через 30 дней следующая загрузка создала бы удалённую заметку заново.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: заметки, которые убрала сама синхронизация, отметку не получают. Откат миграции отметки стирает.

## 8. Загрузка из Pipedrive читает эту версию

Code: `apps/api/src/pipedrive-sync/notes.ts:285-298` · key lines: 288, 297
```ts
async function removedNote(trx: Transaction<Database>, pipedriveId: number) {
  const link = await trx
    .selectFrom('external_link')
    .select('removed_version')
    .where('entity_type', '=', 'note')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', String(pipedriveId))
    .executeTakeFirst()
  const version = link?.removed_version ?? null
  // Кто удалил, отметка не хранит: deletedByUser важно только, что не синхронизация.
  return version === null
    ? null
    : { updated_at: version, deleted_at: version, deleted_by: '', deleted_by_api_key_id: null }
}
```
- Что делает: показывает стёртую заметку как лежащую в корзине. Дальше работает прежнее правило: возвращает её только более новая версия.
- Почему здесь: пункт 7 тикета; правило «новее» уже было, второе рядом не заводилось.
- Без него: отметка из шага 7 лежала бы в базе без дела.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: более новая версия Pipedrive ложится поверх правки человека. Его текст остаётся в истории заметки, но отметка «Змінив» снимается, и экран прежних версий тогда не предлагает. Когда новая версия меняет организацию или автора, строка заметки создаётся заново, и прежние тексты переходят к ней (`moveTextHistory`).

## 9. Экран: одно правило для «Змінити» и «Видалити»

Code: `apps/web/src/components/timeline/timeline.tsx:113-114` · key lines: 114
```tsx
export const canChange = (own: boolean, { canWrite, canDeleteOthers }: TimelineRights): boolean =>
  canDeleteOthers || (own && canWrite)
```
- Что делает: решает, показывать ли кнопки у заметки: любую — по праву «видаляти», свою — и по праву менять запись.
- Почему здесь: пункт 1 тикета; «Історія» и «Фокус» берут правило из одного места.
- Без него: в «Фокусі» и в «Історії» кнопки могли бы разойтись.
- Требование: [Что сделать](../issues/30-foreign-note-contact-owner.md#что-сделать)
- Риски и пробелы test-ов: решает всё равно сервер, экран только прячет кнопки.

## 10. Что сознательно не меняли

- Права ролей, разделение проектов и row-level security.
- Файлы: удаление файла человеком по-прежнему стирает его сразу, тикет говорил только о заметках.
- Индекс по владельцу контакта уже был (миграция 0053), второго нет.
- Доступ к воронке по роли — отдельный тикет.

## 11. Как проверено

- Намеренные поломки на GitHub, запуск 51638428209: test-ы заметили каждую из десяти. О заметках: чужую правит любой; её правит ключ API; её правят без доступа к записи; прежняя версия Pipedrive возвращает стёртую; картинки переписывают правку человека; текст человека теряется под новой версией. О владельце: он не видит контакта; виден контакт владельца из чужой команды; карточка молчит о закрытых записях; слияние считает чужие сделки.
- Поломка «правка без доступа к записи» сначала прошла незамеченной, для неё добавлен отдельный test.
- Находки полной проверки: сначала test-ы, потом правка. На прежнем коде новые test-ы красные по делу: девять, запуск 51640588687. Проверка «ключ API не читает историю заметки» зелёная и там: это правило уже работало.
- Снимки экранов — в `.scratch/crm-deals/evidence/`, 390 и 1440 px, обе темы.
- Скорость — таблица в «Результате» тикета. Поиск в шапке у тимлида с одной командой — 503 мс при цели 500, ускорение в crm-build/26.
- Локально ничего не запускалось: так велено в поручении.

## Проверить себя

1. Владелец открыл свой контакт, на котором две чужие сделки. Что он узнает о них из карточки и из окна слияния?
   - Ответ: только что недоступные записи есть. Ни числа, ни названий, ни сумм.
   - Строки: `apps/api/src/contacts/hidden.ts:30-52`
2. Заметку Pipedrive удалили в CRM, через 30 дней корзина её стёрла. Почему следующая загрузка не создаст её снова?
   - Ответ: триггер сохранил её версию в ссылке, и та же версия считается удалённой. Более новая версия из Pipedrive заметку вернёт.
   - Строки: `packages/db/migrations/0087_note_edited.ts:36-48`
3. Руководитель с правом «видаляти» правит заметку у сделки, которую видит, но менять не может. Что ответит сервер?
   - Ответ: откажет. Права «видаляти» мало, запись должна быть и в охвате изменения.
   - Строки: `apps/api/src/notes/notes.ts:405-427`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка 6e10cb44: сверка повторной загрузки не считает стёртую человеком заметку потерянной, прежние тексты переходят на новую строку, владелец контакта не получает чужих сделок, задач и заявок.
> Act on: none
> CI: прогон 51643315711 на fd2288f2 — зелёный.
>
> Could not verify: одновременная правка заметки человеком и загрузкой — отдельного теста нет, строка блокируется
> Consider: `apps/api/src/pipedrive-sync/load-check.ts:391` — отметка об удалении не сравнивается с версией архива
> Noted: `pipedrive-sync/notes.ts:958` — заметка, исправленная в CRM, не переезжает со сделкой в другой проект (было раньше, отдельный тикет); прежние тексты при переезде стираются через 30 дней с копией в корзине; `files/files.ts:425` — свой файл с правом «удалять» без «изменять» удалить нельзя
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 490213

Code: `apps/api/src/pipedrive-sync/load-check.ts:391-391` · key lines: 391

```ts
            t.id is null and l.removed_version is not null as purged
```
