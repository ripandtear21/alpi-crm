# Code story — crm-history 02: Корзина заметок и файлов

Kind: pr · Epic: crm-history · Ticket: 02 · PR: - · Language: ru

## 1. Что было не так

Пункт 13 решения владельца требует, чтобы откат ключа API отправлял созданные им заметки и файлы в корзину. Корзины у них не было: удаление стирало строку сразу, а `GET /v1/trash` знал только сделки, контакты и организации. Тикет даёт заметкам и файлам корзину на 30 дней и функцию «в корзину» для движка отката. Сам откат, который ей пользуется, — тикет 05. Обычное удаление руками и ключом по-прежнему стирает сразу.
- Требование: [Что сделать](../issues/02-notes-files-trash.md#что-сделать)

## 2. Миграция: два столбца корзины и право менять только их

Code: `packages/db/migrations/0033_note_file_trash.ts:17-32` · key lines: 21, 22, 24, 30
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of tables) {
    await sql`
      alter table ${sql.table(table)}
        add column deleted_at timestamptz,
        add column deleted_by text references "user" (id),
        add constraint ${sql.raw(`${table}_deleted_by_in_trash`)}
          check (deleted_by is null or deleted_at is not null)
    `.execute(db)
    await sql`
      create index ${sql.raw(`${table}_trash_idx`)} on ${sql.table(table)}
        (project_id, deleted_at desc, id desc) where deleted_at is not null
    `.execute(db)
    await sql`grant update (deleted_at, deleted_by) on ${sql.table(table)} to alpi_app`.execute(db)
  }
}
```
- Что делает: добавляет `note` и `file` столбцы `deleted_at` и `deleted_by`. Проверка не даёт указать автора удаления без времени. Частичный индекс обслуживает выдачу корзины. Роли приложения выдаётся `UPDATE` только на эти два столбца.
- Почему здесь: тикет называет миграцию и её содержимое («`deleted_at`, `deleted_by` у `note` и `file`; право роли приложения менять эти столбцы»). Веток `note` и `file` в `purge_from_trash` нет: `DELETE` у роли приложения уже есть с `0012`, а истории «было → стало», которую стирает эта функция, у заметок и файлов нет. Трейл тикета поправлен так же.
- Без него: положить заметку в корзину роли приложения было бы нечем — `UPDATE` у неё был только на текст заметки.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункт 1
- Риски и пробелы test-ов: `apps/api/src/trash/migration.test.ts` проверяет столбцы, индексы и право `UPDATE` до и после отката. Списки миграций в двух старых тестах дополнены строкой 0033.

## 3. Функция «в корзину» для движка отката

Code: `apps/api/src/trash/attached.ts:22-37` · key lines: 31, 33, 36
```ts
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  deletedBy: string | null,
): Promise<boolean> {
  if (!UUID.test(id)) return false
  const row = await db
    .updateTable(type)
    .set({ deleted_at: sql`now()`, deleted_by: deletedBy })
    .where('id', '=', id.toLowerCase())
    .where('deleted_at', 'is', null)
    .returning('id')
    .executeTakeFirst()
  return row !== undefined
}
```
- Что делает: отмечает живую заметку или файл временем и автором удаления. Возвращает `false`, если такой живой строки нет: уже в корзине, стёрта или из другого проекта (RLS).
- Почему здесь: тикет требует функцию «положить заметку или файл в корзину» для движка отката (тикеты 03 и 05). Проверку прав и блокировку записи делает вызывающий — так устроены обработчики движка в `history/undo/records.ts`.
- Без него: тикету 05 нечем было бы отправить созданные ключом заметки в корзину.
- Требование: [Что сделать](../issues/02-notes-files-trash.md#что-сделать)
- Риски и пробелы test-ов: тесты вызывают функцию напрямую, как движок. Повторный вызов даёт `false`, вызов из транзакции другого проекта — тоже `false`. Обработчиков движка для заметок и файлов здесь нет — это тикет 05.

## 4. Заметка в корзине не видна нигде, кроме восстановления

Code: `apps/api/src/notes/notes.ts:90-100` · key lines: 99
```ts
  return c
    .get('db')
    .selectFrom('note')
    .leftJoin('user', 'user.id', 'note.author_id')
    .leftJoin('api_key', 'api_key.id', 'note.author_api_key_id')
    .selectAll('note')
    .select(sql<string | null>`coalesce("user".name, api_key.name)`.as('author_name'))
    .select(isoMicros('note.created_at').as('cursor_at'))
    .where(ENTITY_COLUMN[entity.type], '=', entity.id)
    .where('note.deleted_at', trashed ? 'is not' : 'is', null)
}
```
- Что делает: общий запрос заметок записи отдаёт только живые заметки. Флаг `trashed` нужен только восстановлению и окончательному удалению. Через этот запрос идут список, создание, `PATCH`, `PUT` и `DELETE`, поэтому заметка в корзине по id даёт `404` и сессии, и ключу. У файлов то же условие в `selectFiles`, и скачивание файла из корзины даёт `404`. В ленте записи (`timeline.ts`) то же условие стоит в обеих ветках.
- Почему здесь: тикет называет `apps/api/src/notes/**`, `apps/api/src/files/**` и `apps/api/src/timeline/**`.
- Без него: заметка из корзины оставалась бы в ленте и в списке ключа API, а файл — скачивался бы.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: мутанты «без условия» в `notes.ts:99`, `files.ts:91`, `timeline.ts:126` и `timeline.ts:134` дают красный `attached.test.ts`.

## 5. Восстановление и окончательное удаление — маршрутами записи

Code: `apps/api/src/notes/notes.ts:262-276` · key lines: 266, 270, 272
```ts
async function trashedNote(
  c: Ctx,
  type: EntityType,
): Promise<Result<{ entity: EntityRef; id: string }>> {
  const entity = await entityFor(c, type, c.req.param('id') ?? '', 'write')
  if (!entity.ok) return entity
  const noteId = c.req.param('noteId') ?? ''
  const note = UUID.test(noteId)
    ? await selectNotes(c, entity.value, { trashed: true })
        .where('note.id', '=', noteId)
        .forUpdate('note')
        .executeTakeFirst()
    : undefined
  return note ? ok({ entity: entity.value, id: note.id }) : refuse(404, 'NOTE_NOT_FOUND')
}
```
- Что делает: находит заметку в корзине записи, которую пользователь может менять. Сначала блокируется строка записи (`FOR SHARE` в `entityFor`), потом строка заметки (`FOR UPDATE`). На этом стоят `POST /v1/<раздел>/:id/notes/:noteId/restore` (право «корзина: изменять») и `DELETE …/permanent` («корзина: удалять»). У файлов то же самое — `trashedFile`. Окончательное удаление файла убирает и объект хранилища.
- Почему здесь: маршрут под `/v1/trash` требовал бы передать хранилище в `trashRoutes`, то есть править `app.ts` — файл соседнего тикета 04. Маршруты записи уже получают хранилище (`entityRecordsRoutes`). Ранняя проверка признала вложенные маршруты соответствующими соседнему коду. Порядок «запись, потом вложение» — тот же, что в `ownNote` (тикет crm-intake/12).
- Без него: заметку и файл из корзины нельзя было бы ни вернуть, ни стереть руками.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункты 2, 4 и 5
- Риски и пробелы test-ов: восстановить заметку проекта A из B — `404` (`NOTE_NOT_FOUND` через свою сделку, `DEAL_NOT_FOUND` через сделку A). Без права «корзина: изменять» — `403`. Запись вне охвата — `404`. Одновременное восстановление и окончательное удаление одной заметки тестом не проверены.

## 6. Корзина показывает заметки и файлы тому, кто видит их запись

Code: `apps/api/src/trash/routes.ts:111-125` · key lines: 113, 119, 122
```ts
    .where((eb) =>
      eb.or([
        can(permissions, 'deals', 'view')
          ? eb.exists(
              eb
                .selectFrom('deal')
                .select('deal.id')
                .whereRef('deal.id', '=', 'a.deal_id')
                .where('deal.deleted_at', 'is', null)
                .where('deal.merged_into_id', 'is', null)
                .where(
                  dealInScope(sql.ref('deal.owner_id'), permissions.scopes.deals.read, viewer),
                ),
            )
          : sql<boolean>`false`,
```
- Что делает: заметка или файл в корзине попадает в `GET /v1/trash?type=note|file`, только если их запись видна: есть право «смотреть» её часть системы, запись в охвате чтения, не в корзине и не слита. Ниже то же для контактов и организаций. В ответе у каждого — `record` (вид и id записи).
- Почему здесь: тикет: «видны тому, кто видит их запись». Запись в корзине «невидима», и её вложения следуют за ней — так тикет описывает существующее поведение записи.
- Без него: менеджер с охватом «свои» видел бы в корзине заметки чужих сделок. Заметку сделки из корзины можно было бы «восстановить» к записи, которой нет в списках.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункт 5
- Риски и пробелы test-ов: мутанты «без охвата сделки» (строка 122) и «без `deal.deleted_at is null`» (строка 119) дают красный тест. Охват контактов для заметок контакта отдельным тестом не проверен.

## 7. Очистка через 30 дней — с объектом хранилища

Code: `apps/api/src/trash/purgers.ts:202-209` · key lines: 207, 208
```ts
/**
 * Реестр корзины API: заметки и файлы (тикет crm-history/02), потом записи (TRASH_PURGERS).
 * Вложения — раньше записей: файл из корзины уходит вместе с объектом хранилища, а каскад от
 * окончательно удалённой записи объекты не трогает (migrations/0012).
 */
export function trashPurgers(storage: FileStorage): TrashRegistry {
  return new Map([['note', NOTE_PURGER], ['file', filePurger(storage)], ...TRASH_PURGERS])
}
```
- Что делает: собирает реестр задачи очистки. Заметки стираются обычным `DELETE`. Файлы стираются и удаляют свои объекты из хранилища, поэтому реестру нужно хранилище.
- Почему здесь: тикет: «окончательное удаление через 30 дней фоновой задачей очистки корзины; у файла — вместе с объектом в хранилище». `TRASH_PURGERS` остался прежним: на него ссылается тест `deals/list-actions.test.ts` вне трейла.
- Без него: файлы из корзины лежали бы вечно, или строка уходила бы без объекта на диске.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: объект удаляется до фиксации транзакции очистки (`shortcut:` в `filePurger`). Если фиксация сорвётся, файл останется в корзине без содержимого до следующего запуска. Тест очистки проверяет и строку, и файл на диске.

## 8. Рабочий запуск передаёт задаче то же хранилище

Code: `apps/api/src/index.ts:51-64` · key lines: 52, 63
```ts
// Содержимое файлов: одно хранилище у маршрутов файлов и у очистки корзины.
const storage = localDiskStorage(env.storageDir)
if (webhooks.secretKey === null) {
  console.warn('WEBHOOK_SECRET_KEY не задана: адреса событий не создаются, события не отправляются')
}
const jobs = await startJobs({
  connectionString: env.databaseUrl,
  db,
  bulkActions,
  webhooks,
  // Корзина через 30 дней — trash/purgers.ts: заметки и файлы с объектами хранилища (тикет
  // crm-history/02), сделки, контакты и организации (тикет 12).
  trashPurgers: trashPurgers(storage),
})
```
- Что делает: хранилище создаётся один раз. Его получают и задача очистки, и `createApp` (строка `storage,` ниже).
- Почему здесь: ранняя проверка указала, что без этой правки реестр с заметками и файлами в рабочем запуске не используется. Оркестратор разрешил `index.ts` вне трейла и просил не трогать строки тикета 04.
- Без него: `trashPurgers` существовал бы только в тестах, а в рабочем запуске задача очищала бы лишь сделки, контакты и организации.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункты 3 и 4
- Риски и пробелы test-ов: `apps/api/src/trash/wiring.test.ts` импортирует `index.ts` с подменёнными базой, входом, очередью и сервером. Тест проверяет состав реестра и то, что хранилище одно и то же у задачи и у `createApp`.

## 9. Экран корзины: вкладки заметок и файлов, пути внутри записи

Code: `apps/web/src/routes/deals/list/lists-api.ts:213-218` · key lines: 214, 217
```ts
export function trashItemPath(item: TrashItem): string {
  if (item.type !== 'note' && item.type !== 'file') return `${RECORD_PATH[item.type]}/${item.id}`
  if (!item.record) throw new Error(`у ${item.type} ${item.id} в корзине нет записи`)
  const kind = item.type === 'note' ? 'notes' : 'files'
  return `${RECORD_PATH[item.record.type]}/${item.record.id}/${kind}/${item.id}`
}
```
- Что делает: строит путь API для восстановления и удаления: у записи — как раньше, у заметки и файла — внутри их записи. `restore` и `purge` клиента теперь принимают запись корзины целиком. Экран `trash-page.tsx` добавляет вкладки «Нотатки» и «Файли» со столбцом «До запису» — ссылкой на карточку сделки, контакта или организации.
- Почему здесь: тикет называет `trash-page.tsx` и `lists.json`. Клиент `lists-api.ts`, заглушку `fake-lists-api.ts` и тест `lists.test.tsx` разрешил оркестратор: старая подпись `restore(projectId, type, id)` не знала записи.
- Без него: экран не смог бы ни показать заметки и файлы, ни вернуть их.
- Требование: [Done when](../issues/02-notes-files-trash.md#done-when), пункт 7
- Риски и пробелы test-ов: `lists.test.tsx` проверяет вкладки, ссылку на запись, восстановление, окончательное удаление и пути клиента. Ширину 375 px никто не проверял: таблица лежит в общем `ui-table-wrap`, как вкладки сделок.

## 10. Что сознательно не меняли

Обычное удаление заметки и файла руками и ключом стирает сразу, как раньше (тест «обычное удаление»). Обработчики движка отката для заметок и файлов — тикет 05. Предпросмотр слияния (`merge/deals.ts`, `merge/contacts.ts`) считает и заметки в корзине: слияние переносит их вместе с записью; этот файл вне трейла. Объекты хранилища файлов записи, окончательно удалённой из корзины, по-прежнему остаются на диске (каскад из `0012`).

## 11. Как проверено

`pnpm vitest run apps/api/src/trash` — exit 0, 11 тестов на настоящем PostgreSQL и каталоге хранилища. `pnpm vitest run apps/web/src/routes/deals/list apps/web/src/routes/settings` — exit 0. `gate fast` (lint, typecheck) — exit 0. `pnpm verify` — exit 0, 1469 тестов; в предыдущем полном прогоне на том же коде упали два теста `cli/seed.test.ts` (`--reset`), отдельно и при повторе они зелёные. Мутанты: условия корзины в `selectNotes`, `selectFiles` и в двух ветках ленты, «запись не в корзине» и охват сделки в выдаче корзины, удаление объекта при очистке, срок очистки — все 8 дают красный тест. Тест названия заметки нашёл ошибку: в шаблоне `sql` выражение `\s` без второй обратной черты превращалось в `s`.

## Проверить себя

1. Почему восстановление заметки — маршрут внутри записи, а не `/v1/trash/...`?
   - Ответ: окончательное удаление файла должно убрать объект хранилища. Маршрутам записи хранилище уже передаётся, а `trashRoutes` его не получает; передать — значит править `app.ts` соседнего тикета.
   - Строки: `apps/api/src/notes/notes.ts:262-276`
2. Что случится с заметкой в корзине, если её сделку тоже удалят в корзину?
   - Ответ: заметка пропадёт из выдачи корзины: условие требует живую сделку в охвате. Восстановление даст `404` записи. Через 30 дней задача очистки сотрёт заметку сама.
   - Строки: `apps/api/src/trash/routes.ts:111-125`
3. Почему `trashPurgers` стал функцией, а не константой, как `TRASH_PURGERS`?
   - Ответ: очистке файлов нужно хранилище, чтобы удалить объект. Его создаёт рабочий запуск и передаёт одно и то же задаче и маршрутам.
   - Строки: `apps/api/src/trash/purgers.ts:202-209`

## 12. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] 0033_note_file_trash.ts:30 — право UPDATE только на deleted_at/deleted_by не закреплено тестом (migration.test.ts:65-70 смотрит только эти два столбца); [low] пункт «375 px» без evidence (по скриншотам проверяющего работает); [low] в описании PR «9 мутантов» вместо 8.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 112797
>
> - .scratch/crm-history/issues/02-notes-files-trash.md (пункт «Экран корзины… 375 px»): [low] нет ни evidence:, ни not verified:; по скриншотам проверяющего экран на 375 px работает.
> - could not verify: одновременные восстановление и окончательное удаление одной заметки; скриншоты в русской локали не снимались.
