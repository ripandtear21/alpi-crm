# Code story — crm-tasks 19: Списки результатов задач и языков контакта — в настройках

Kind: pr · Epic: crm-tasks · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Семь результатов задачи и два языка контакта были записаны в коде и в проверках базы. Чтобы добавить свой результат или язык, нужны были программист, миграция и выпуск новой версии.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)

## 2. Код записи проверяет справочник проекта

Code: `packages/db/migrations/0088_value_lists.ts:132-160` · key lines: 132, 142, 148, 152, 155
```ts
    await sql`alter table ${used} drop constraint ${sql.id(list.check)}`.execute(db)
    await sql`
      update ${table} t set first_used_at = now()
        from (
          select distinct project_id, ${column} as code from ${used} where ${column} is not null
        ) used
        where used.project_id = t.project_id and used.code = t.code and t.first_used_at is null
    `.execute(db)
    await sql`
      alter table ${used} add constraint ${sql.id(`${list.table}_fkey`)}
        foreign key (project_id, ${column}) references ${table} (project_id, code)
    `.execute(db)
    const mark = `${list.table}_used`
    await sql`
      create function ${sql.id(mark)}() returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        update public.${table} v set first_used_at = now()
          where v.project_id = new.project_id
            and v.code = new.${column}
            and v.first_used_at is null;
        return null;
      end
      $$
    `.execute(db)
    await sql`revoke all on function ${sql.id(mark)}() from public`.execute(db)
```
- Что делает: вместо проверки «один из семи кодов» ставит внешний ключ на справочник того же проекта. Триггер отмечает значение, когда его впервые записали в задачу или контакт.
- Почему здесь: коды в записях остаются прежними, меняется только то, с чем база их сверяет. Отметку ставит база, потому что язык и результат пишут несколько мест: формы, API, приём заявок, загрузка, отмена.
- Без него: любой новый код база отклонила бы, а значение из истории можно было бы удалить, и отмена не смогла бы вернуть его в запись.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: функция работает с правами владельца таблиц, поэтому меняет только отметку у строки проекта самой записи. Время миграции измерено на GitHub: 600 тыс. задач и 150 тыс. контактов, чтение и запись задач ждали не дольше 0,28 с. На настоящей базе не измеряли.

## 3. Откат не теряет новые значения

Code: `packages/db/migrations/0088_value_lists.ts:193-207` · key lines: 196, 199, 200
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  for (const list of LISTS) {
    const { rows } = await sql<{ code: string }>`
      select distinct code from ${sql.table(list.table)} where code not in (${codes(list)})
      order by code
    `.execute(db)
    if (rows.length > 0) {
      throw new Error(
        `откат 0088_value_lists: в ${list.table} есть новые значения (${rows
          .map((row) => row.code)
          .join(', ')}), прежняя схема их не хранит`,
      )
    }
  }
  await sql`drop trigger project_starter_lists on project`.execute(db)
```
- Что делает: до любых изменений ищет значения с новыми кодами. Нашёл хотя бы одно — откат останавливается и называет их.
- Почему здесь: прежняя схема знает только прежние коды.
- Без него: откат упал бы посередине на проверке базы или потребовал бы стереть новые значения у записей.
- Требование: [Done when](../issues/19-editable-lists.md#done-when)
- Риски и пробелы test-ов: новые названия, порядок и архив начальных значений при откате пропадают: хранить их прежней схеме негде.

## 4. Что можно записать

Code: `apps/api/src/value-lists/value-lists.ts:115-131` · key lines: 122, 128, 130, 131
```ts
export async function checkListValue(
  db: Kysely<Database>,
  projectId: string,
  list: ValueListKey,
  code: string | null | undefined,
  current: string | null = null,
): Promise<'unknown' | 'archived' | null> {
  if (code === undefined || code === null || code === current) return null
  const row = await db
    .selectFrom(VALUE_LISTS[list].table as 'task_result')
    .select('archived_at')
    .where('project_id', '=', projectId)
    .where('code', '=', code)
    .forKeyShare()
    .executeTakeFirst()
  if (!row) return 'unknown'
  return row.archived_at === null ? null : 'archived'
```
- Что делает: отвечает, можно ли поставить код: незнакомый и архивный — нет, прежнее значение записи — всегда. Строка справочника занята до конца запроса: удаление и архив ждут её.
- Почему здесь: одно правило на оба справочника; им пользуются задачи, контакты и приём заявок.
- Без него: архивное ставилось бы новым записям, а сохранение контакта с архивным языком отказывало бы при правке телефона.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: test на двух соединениях покрывает удаление и архив, пока значение ставят, и обратный порядок с архивом; удаление раньше записи отдельно не проверено, от висячего кода там защищает внешний ключ.

## 5. Удаляется только ни разу не использованное

Code: `apps/api/src/value-lists/value-lists.ts:351-369` · key lines: 354, 356
```ts
async function deleteValue(c: Ctx, table: ListTable) {
  // FOR UPDATE ждёт запись, которая прямо сейчас ставит это значение (checkListValue), и читает
  // отметку уже после неё.
  const row = await lockValue(c, table, c.req.param('id') ?? '')
  if (!row) return fail(c, notFound())
  if (row.first_used_at !== null) return fail(c, refuse(409, 'VALUE_IN_USE'))
  const author = authorOf(c)
  await author.db
    .deleteFrom(table as 'task_result')
    .where('id', '=', row.id)
    .execute()
  await note(
    author,
    table,
    'deleted',
    { name: row.name_uk, code: row.code, before: { nameUk: row.name_uk, nameRu: row.name_ru } },
    row,
  )
  return c.body(null, 204)
```
- Что делает: удаляет значение, у которого нет отметки об использовании; иначе — 409 `VALUE_IN_USE`.
- Почему здесь: пункт 3 тикета. «Использованное» — и то, что из записей уже убрали: его название нужно истории.
- Без него: в истории вместо названия остался бы код, а отмена слияния упала бы на внешнем ключе.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: ошибочно выбранное один раз значение уже не удалить, только убрать в архив.

## 6. Незнакомый язык заявку не останавливает

Code: `apps/api/src/intake/process.ts:497-504` · key lines: 500, 501, 503
```ts
  const language =
    reg.language === null
      ? null
      : await findListValue(trx, source.projectId, 'contactLanguages', reg.language)
  const contact = await resolveContact(author, reg, language)
  const warnings = [...reg.warnings]
  if (reg.language !== null && language === null) warnings.push('LANGUAGE_UNKNOWN')
  if (contact.shared) warnings.push('PHONE_SHARED')
```
- Что делает: ищет присланный язык по коду или названию среди действующих значений. Не нашёл — контакт создаётся без языка, а в журнале появляется предупреждение.
- Почему здесь: пункт 5 тикета. Раньше приём заявок язык не читал вовсе, и поле `language` попадало в «остальное».
- Без него: выбора было бы два — потерять язык молча или создавать значения справочника из чужих данных.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: источник, который уже слал `language`, начнёт заполнять язык или получать предупреждения. Заполненный язык заявка не меняет.

## 7. Что предлагает форма

Code: `apps/web/src/components/value-lists/value-lists-api.tsx:156-162` · key lines: 157, 158, 162
```tsx
    options(current) {
      const offered = (data ?? [])
        .filter((value) => value.archivedAt === null || value.code === current)
        .map(option)
      return current === null || offered.some(({ value }) => value === current)
        ? offered
        : [...offered, { value: current, label: name(current) }]
```
- Что делает: в выборе — действующие значения и нынешнее значение записи, даже архивное. Пока справочник не пришёл, в выборе только нынешнее.
- Почему здесь: одна функция на форму задачи, форму контакта, карточку и ячейку списка; отборы берут все значения вместе с архивными.
- Без него: форма старой задачи показала бы «не вказано» вместо архивного результата, и сохранение стёрло бы его.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: значение, добавленное в настройках другим человеком, в уже открытой вкладке появится не сразу: справочник хранится там до 5 минут.

## 8. Список ещё не загрузился

Code: `apps/web/src/components/value-lists/value-lists-api.tsx:201-223` · key lines: 201, 206, 218, 219
```tsx
      {!loaded && !isError && (
        <span id={noteId} className="ui-field__hint" role="status">
          {t('ui.loading')}
        </span>
      )}
      {!loaded && isError && (
        <span>
          <span id={noteId} className="ui-field__error" role="alert">
            {t('valueList.loadFailed')}
          </span>{' '}
          <Button
            variant="quiet"
            size="sm"
            // Кнопка исчезает после нажатия. Фокус остаётся у поля: уйди он из ячейки списка, она
            // сохранилась бы и закрылась (inline-cell.tsx).
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              select.current?.focus()
              void refetch()
            }}
          >
            {t('valueList.retry')}
          </Button>
```
- Что делает: под полем пишет, что список загружается, а при отказе сервера — ошибку и кнопку повтора. Повтор оставляет фокус в поле.
- Почему здесь: общий компонент для четырёх форм. Кнопка исчезает после нажатия, а ячейка списка сохраняется, когда фокус из неё ушёл.
- Без него: короткий список при загрузке или отказе приняли бы за полный, а повтор в ячейке закрыл бы её.
- Требование: [Что сделать](../issues/19-editable-lists.md#что-сделать)
- Риски и пробелы test-ов: в отборах пока справочник не пришёл видны начальные значения без пометки, как и у прочих справочников отбора.

## 9. Что сознательно не меняли

- Коды и значения записей, права ролей, разделение проектов, применённые миграции.
- Язык интерфейса: он к справочнику языков контакта не относится.
- Загрузку из Pipedrive: ни языка контакта, ни результата задачи она не переносит.
- Правил CRM на конкретный результат в коде нет, переносить было нечего.

## 10. Как проверено

- Локально ничего не запускали: так сказано в поручении. Tests, lint, typecheck и сборка — в CI этого PR.
- `apps/api/src/value-lists/value-lists.test.ts` — права, архив, удаление, порядок, изоляция проектов, ключ API, прежние коды в фильтрах и выгрузке, две одновременные транзакции.
- `packages/db/src/value-lists.test.ts` — миграция вперёд и назад на записях, отказ отката с новыми значениями.
- `apps/api/src/history/key-undo/directories.test.ts` — отмена правок ключа; `intake/registrations.test.ts` и `pipedrive-sync/contacts.test.ts` — незнакомый язык.
- `apps/web/src/routes/settings/value-lists-page.test.tsx` — экран настроек; `task-form.test.tsx`, `record-fields.test.tsx` и `contacts-list-page.test.tsx` — выбор, загрузка, отказ и повтор.
- Намеренные поломки и время миграции — запуски 51659327751, 51659971259, 51662671475 и 51662974417 ветки `bench/crm-tasks-19`; её в main не вливают. Снятое ожидание блокировки при удалении и при записи tests заметили.
- Снимки экрана на выдуманных данных, 390 и 1440 px, обе темы: `.scratch/crm-tasks/evidence/19-*`.

## Проверить себя

1. Менеджер выбрал результат «Думає», потом поменял его на «Завершено». Почему «Думає» нельзя удалить?
   - Ответ: отметку поставила первая запись, и она не снимается. Название нужно истории задачи, а отмена может вернуть этот код.
   - Строки: `apps/api/src/value-lists/value-lists.ts:356`
2. Язык контакта убрали в архив, а у контакта меняют телефон. Почему сохранение проходит?
   - Ответ: прежнее значение записи не проверяется. Архив закрывает только новый выбор.
   - Строки: `apps/api/src/value-lists/value-lists.ts:122`
3. Сервис прислал заявку с языком `pl`, которого в справочнике нет. Что увидит менеджер?
   - Ответ: контакт и сделку без языка и предупреждение в журнале заявок. Значение `pl` в справочнике не появится.
   - Строки: `apps/api/src/intake/process.ts:497-503`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Полная проверка d4a10f5b, узкая 2db34741: загрузка, ошибка и повтор видны во всех четырёх формах, текущее и архивное значение не теряются; удаление и архив одновременно с записью проверены на двух соединениях; миграция 0088 на 600 тыс. задач — 2,75 с, запись ждёт до 0,28 с.
> Act on: none
> CI: прогон 51663560645 на 2db34741 — зелёный.
>
> Could not verify: время миграции на настоящей базе
> Consider: none
> Noted: `0088_value_lists.ts:130` — значение, поставленное и тут же сменённое в те 2,5 с, пока идёт миграция, не получит отметку «использовано»; записи при этом ничего не теряют
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, затем узкая перепроверка, scale 2026-12
> Review tokens: 479355
