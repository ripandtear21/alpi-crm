# Code story — crm-filters 24: Сортировка сделок как в Pipedrive: поля «Сортувати за» канбана, любая колонка списка, выбор канбана — за пользователем

Kind: pr · Epic: crm-filters · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

Сделки сортировались только по `title`, `amount`, `createdAt`, `stageChangedAt`, `nextTask` и пользовательским полям. Владелец хочет как в нашем Pipedrive: на канбане «Сортувати за» двенадцать полей (контакт, организация, ответственный, ожидаемая дата закрытия, «Час оновлення», число задач и товаров и др.), в списке — сортировка по любой колонке, в том числе «Виграно» и «Програно». Выбор канбана запоминается за пользователем на сервере, по умолчанию «Створено», новые сверху. У многих таких полей значение бывает пустым (нет организации, сделка не выиграна), а курсор страниц до тикета умел только непустые колонки.
- Требование: [Что сделать](../issues/24-deal-sorting.md#что-сделать)

## 2. Поле сортировки, которое не выдаёт скрытое

Code: `apps/api/src/deals/board.ts:428-444` · key lines: 433, 439, 440
```ts
  // Имя основного контакта — только в охвате контактов смотрящего: иначе порядок выдал бы имя,
  // которого нет в ответе (contactName: null). Такие сделки — как пустые.
  contact: {
    cast: 'text',
    nullable: true,
    key: (ctx) => {
      const name = ctx.db
        .selectFrom('contact')
        .select(
          sql<string>`concat_ws(' ', contact.first_name, nullif(contact.last_name, ''))`.as('name'),
        )
        .where(sql<SqlBool>`contact.id = deal.primary_contact_id`)
        .where((eb) => contactScopePredicate(eb, ctx.permissions.scopes.contacts.read, ctx.viewer))
      const order = sql`(${name})`
      return { order, text: sql<string>`${order}` }
    },
  },
```
- Что делает: ключ «контакт» — имя основного контакта, но только если смотрящий видит этот контакт по своему охвату. Иначе ключ пустой, и сделка уходит в конец. Остальные поля описаны в той же таблице `DEAL_SORT_SPECS`: имя ответственного, организации (в корзине — пусто), воронки, причины проигрыша, порядок этапа, статус, число задач и строк товаров.
- Почему здесь: тикет называет `apps/api/src/deals/board.ts` среди своих файлов. Выдача списка и канбана уже строит `ORDER BY` здесь (`listDealsPage`).
- Без него: менеджер с охватом контактов «свои» по порядку строк узнал бы алфавитное место имени контакта, которого ему не показывают (`contactName: null`).
- Требование: [Что сделать](../issues/24-deal-sorting.md#что-сделать), п. 1
- Риски и пробелы test-ов: число задач считается по всем задачам сделки, а не только по видимым. Так же устроена метка следующей задачи (решение эпика задач). Тест — `apps/api/src/deals/sort.test.ts`, «ключ по имени контакта не раскрывает контакт вне охвата». Мутант без условия охвата — красный.

## 3. Пустые в конце, равные — по id

Code: `apps/api/src/deals/board.ts:655-666` · key lines: 658, 659, 660, 662, 665
```ts
    .where((eb) => dealsWhere(eb, ctx, filters, extra))
    // Пустые — в конце при обоих направлениях. У непустых колонок — без NULLS LAST: порядок
    // канбана (stage_changed_at desc, id desc) идёт по индексу.
    .orderBy(
      key.nullable ? sql`${key.order} ${sql.raw(sort.direction)} nulls last` : key.order,
      key.nullable ? undefined : sort.direction,
    )
    .orderBy('deal.id', sort.direction)
    // Одна лишняя строка — узнать, есть ли следующая страница.
    .limit(limit + 1)
  if (cursor) query = query.where(afterCursor(key, sort.direction, cursor))
  const rows = await query.execute()
```
- Что делает: у колонки, где значение бывает пустым, порядок — `NULLS LAST` в обе стороны. Затем `deal.id` в том же направлении: пара «значение, id» однозначна, и курсор продолжает страницу строго после последней строки.
- Почему здесь: тикет, п. 1, требует пустые в конце при обоих направлениях и равные по `id`, «чтобы страницы курсора не теряли строк». `sql.raw` получает только `asc` или `desc`: направление уже проверил `parseSort`.
- Без него: без `deal.id` страницы по 2 при равных значениях теряют строки. Это проверил мутант: тест «равные и пустые значения на многих страницах» получил 4 сделки из 9.
- Требование: [Done when](../issues/24-deal-sorting.md#done-when), п. 1, 4
- Риски и пробелы test-ов: сортировка по связанным строкам (имя ответственного, число задач) идёт без индекса. На больших выборках она медленнее порядка по умолчанию. Нагрузочного теста нет.

## 4. Курсор на пустом значении

Code: `apps/api/src/deals/board.ts:587-598` · key lines: 592, 594, 597
```ts
/**
 * «Строка после позиции» в порядке (ключ, пустые в конце; id) по `direction`: после непустого
 * значения — дальше по ключу или любое пустое; после пустого — только пустые с id дальше.
 */
function afterCursor(key: DealSortKey, direction: SortDirection, cursor: Cursor) {
  if (cursor.v === null) {
    const cmp = direction === 'desc' ? sql`<` : sql`>`
    return sql<SqlBool>`(${key.order} is null and deal.id ${cmp} cast(${cursor.id} as uuid))`
  }
  const after = afterPosition(key, direction, 'deal.id', { v: cursor.v, id: cursor.id })
  return key.nullable ? sql<SqlBool>`(${key.order} is null or ${after})` : after
}
```
- Что делает: если последняя строка страницы пустая, дальше идут только пустые с id после неё. Если непустая — строки дальше по ключу и все пустые. Курсор пустой строки — `{ s, v: null, id }`. `decodeCursor` принимает его только у колонок, где пустые бывают.
- Почему здесь: общий `apps/api/src/filters/page.ts` не входит в файлы тикета, и его `PagePosition.v` — строка. На раннем обзоре решили держать правило пустых в `board.ts`.
- Без него: сравнение строк в SQL с `NULL` даёт `NULL`, и пустые строки после первой страницы пропадали бы.
- Требование: [Done when](../issues/24-deal-sorting.md#done-when), п. 1
- Риски и пробелы test-ов: мутант «без `is null or`» — красный в `apps/api/src/deals/sort.test.ts`.

## 5. Пользовательские поля сделок — тоже пустые в конце

Code: `apps/api/src/deals/board.ts:478-488` · key lines: 484, 485, 487
```ts
/**
 * Пользовательское поле сделки: пустое значение — в конце при обоих направлениях. Общий ключ
 * (filters/custom.ts) ставит на место пустого -Infinity или '' — здесь они снова пустые.
 * Контакты и организации сортируются по общему ключу, как прежде.
 */
function customEmptyLast(key: SortKey): DealSortKey {
  const empty = key.cast === 'float8' ? sql`cast('-Infinity' as double precision)` : sql`''`
  const order = sql`nullif(${key.order}, ${empty})`
  const text = key.cast === 'float8' ? sql<string>`${order}::text` : sql<string>`${order}`
  return { order, text, cast: key.cast, nullable: true }
}
```
- Что делает: оборачивает общий ключ пользовательского поля так, что его подставное «пусто» (`-Infinity` для чисел и вариантов, `''` для текста) снова становится `NULL`. Дальше такое поле сортируется по правилу из шага 3.
- Почему здесь: общий ключ `listSortKey` в `apps/api/src/filters/custom.ts` используют и списки контактов и организаций. Ранний обзор попросил не менять их сортировку.
- Без него: у сделок по возрастанию пустые пользовательские поля шли бы первыми, вопреки п. 1 тикета.
- Требование: [Что сделать](../issues/24-deal-sorting.md#что-сделать), п. 1
- Риски и пробелы test-ов: прежнее ожидание «пустые — в начале при возрастании» в `apps/api/src/filters/custom-fields.test.ts` заменено новым (правку разрешил ранний обзор). Текстовое значение, равное пустой строке, тоже считается пустым.

## 6. Выбор канбана за пользователем в проекте

Code: `apps/api/src/view-settings/routes.ts:68-90` · key lines: 69, 70, 76, 80, 81
```ts
async function saveSettings(c: Ctx): Promise<Result<ViewSettings>> {
  const sort = parseKanbanSort((await readBody(c))?.dealKanbanSort)
  if (!sort) return invalid('dealKanbanSort')
  const row = await c
    .get('db')
    .insertInto('view_setting')
    .values({
      project_id: c.get('projectId'),
      user_id: userOf(c),
      deal_kanban_sort_column: sort.column,
      deal_kanban_sort_direction: sort.direction,
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet((eb) => ({
        deal_kanban_sort_column: eb.ref('excluded.deal_kanban_sort_column'),
        deal_kanban_sort_direction: eb.ref('excluded.deal_kanban_sort_direction'),
        updated_at: sql`now()`,
      })),
    )
    .returning(['deal_kanban_sort_column', 'deal_kanban_sort_direction'])
    .executeTakeFirstOrThrow()
  return ok(settingsOf(row))
}
```
- Что делает: `PUT /v1/view-settings` принимает `{ dealKanbanSort: { column, direction } }`. Поле должно быть из `KANBAN_SORT_COLUMNS`, иначе ответ `400 INVALID_VIEW_SETTING`. Сохраняется одна строка на пользователя в проекте. `GET` читает её с условием `user_id = текущий`. Без строки ответ — `createdAt:desc`.
- Почему здесь: тикет, п. 3, оставляет выбор хранения исполнителю «по образцу `notification_setting`». Таблица `view_setting` (`packages/db/migrations/0045_view_settings.ts`) повторяет его: RLS проекта, составной ключ на участника проекта, проверки поля и направления в базе. Маршрут без отметки `apiKeyRoute`: ключу API — `403`.
- Без него: выбор «Сортувати за» жил бы только в браузере, а тикет требует хранить его на сервере.
- Требование: [Done when](../issues/24-deal-sorting.md#done-when), п. 3
- Риски и пробелы test-ов: умолчание самого `GET /v1/deals` без `sort` не менялось (`stageChangedAt:desc`, контракт `/v1`). «Створено» подставит канбан тикета 19 из этих настроек. Изоляция проектов проверена в `packages/db/src/project-isolation.test.ts`. «Только свой» внутри проекта проверен в `apps/api/src/view-settings/view-settings.test.ts`: мутант без условия `user_id` красный.

## 7. Что сознательно не меняли

- Общие `apps/api/src/filters/page.ts` и `apps/api/src/filters/custom.ts`: сортировка контактов и организаций прежняя.
- Подписи колонок «Виграно» и «Програно» (`apps/web/src/locales/*/lists.json`): файлы вне тикета.
- Интерфейс «Сортувати за» на канбане — тикет 19.

## 8. Как проверено

- `pnpm vitest run apps/api/src/deals/sort.test.ts apps/api/src/filters/lists.test.ts apps/api/src/filters/custom-fields.test.ts` — exit 0.
- `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts packages/shared/src/filters/sort.test.ts` — exit 0. `packages/db/src/project-isolation.test.ts` — exit 0.
- `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` — exit 0. `custom-fields.test.tsx` — exit 0.
- gate fast — exit 0, `[gate] green (fast)`.

## Проверить себя

1. Почему у колонок без пустых значений в `ORDER BY` нет `NULLS LAST`?
   - Ответ: порядок канбана по умолчанию (`stage_changed_at desc, id desc`) должен идти по индексу. Обычный индекс по убыванию хранит NULL первыми, и с `NULLS LAST` планировщик бы его не взял.
   - Строки: `apps/api/src/deals/board.ts:656-661`
2. Что вернёт следующая страница, если последняя строка текущей — пустая?
   - Ответ: только строки с пустым ключом и id дальше по направлению: непустые все уже прошли.
   - Строки: `apps/api/src/deals/board.ts:592-595`
3. Как сделка с контактом вне охвата смотрящего встанет при сортировке по контакту?
   - Ответ: как пустая — в конце при обоих направлениях: подзапрос имени с условием охвата вернёт NULL.
   - Строки: `apps/api/src/deals/board.ts:439-441`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/notes/migration.test.ts:93, trash/migration.test.ts:40, history/undo/migration.test.ts:38, task-types/task-types.test.ts:373, deals/updated-at-touch.test.ts:434 — после migrationsAfter нет явной проверки expect(fromMigration[0]).toBe(MIGRATION)
> Noted: [low] вне диффа — сортировка текста побайтная (нет collation), «Ірина» выше «Анна»; фейк fake-lists-api.ts сортирует localeCompare по-украински и расходится с сервером на «І», «Є», «Ї»
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 125363
> Не проверено: скорость сортировки по связанным именам и числам без индекса; спецификация дизайна не найдена; полные pnpm verify и pnpm e2e — только CI (зелёный).

Code: `apps/api/src/notes/migration.test.ts:93-93` · key lines: 93

```ts
      (await migrationsAfter(db, '0033_note_file_trash')).map((name) => [name, 'Success']),
```
