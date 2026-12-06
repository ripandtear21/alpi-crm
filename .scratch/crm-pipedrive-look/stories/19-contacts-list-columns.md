# Code story — crm-pipedrive-look 19: Колонки списка контактов: открытые и закрытые сделки, дата следующей задачи, «Власник»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Список контактов показывал Ім'я, Телефон, Email, Організація и Створено. В Pipedrive у того же списка другие колонки: закрытые и открытые сделки, дата следующей задачи и владелец. Без них менеджер не видит, с кем уже идёт работа. Сверка с Pipedrive (строка 11.3) отметила это как блокирующее запуск. Владелец контакта (`owner_id`) уже есть в базе после тикета 46, но в строку списка не попадал.
- Требование: [Что сделать](../issues/19-contacts-list-columns.md#что-сделать)

## 2. Колонки и набор по умолчанию в общем пакете

Code: `packages/shared/src/filters/index.ts:832-842` · key lines: 833, 838, 841
```ts
  // Набор и порядок Pipedrive (тикет crm-pipedrive-look/19, ответ владельца D).
  contacts: [
    'name',
    'organization',
    'email',
    'phone',
    'closedDeals',
    'openDeals',
    'nextTaskDate',
    'owner',
  ],
```
- Что делает: четыре новых ключа колонок контактов (`closedDeals`, `openDeals`, `nextTaskDate`, `owner`) стоят в `LIST_COLUMNS.contacts`. Набор по умолчанию теперь в порядке Pipedrive. Из колонок сортируется только `owner`: он добавлен в `SORTABLE_COLUMNS.contacts`.
- Почему здесь: тикет, пункты 1 и 3, называет `LIST_COLUMNS.contacts` и порядок колонок по умолчанию; порядок — ответ владельца D в спецификации.
- Без него: экран и выгрузка не знали бы этих колонок. `readColumns` отказал бы в них с 400, а `ListView` не показал бы их по умолчанию.
- Требование: [Что сделать](../issues/19-contacts-list-columns.md#что-сделать), п. 1 и 3
- Риски и пробелы test-ов: `packages/shared/src/filters/contact-columns.test.ts` проверяет набор, порядок и сортировку. Пользователь, который уже выбрал свои колонки, нового набора не увидит: выбор хранится у него.

## 3. Какие колонки считать: параметр `columns`

Code: `apps/api/src/contacts/list.ts:282-295` · key lines: 286, 287, 294
```ts
function readCounted(
  raw: string | undefined,
  custom: readonly CatalogField[],
): Result<readonly ContactCountedColumn[]> {
  if (raw === undefined) return ok(CONTACT_COUNTED_COLUMNS)
  const chosen = readColumns('contacts', raw, custom)
  if (!chosen.ok) {
    return chosen.unknownCustomField === undefined
      ? invalid('columns')
      : unknownField(chosen.unknownCustomField)
  }
  const columns: readonly string[] = chosen.columns
  return ok(CONTACT_COUNTED_COLUMNS.filter((column) => columns.includes(column)))
}
```
- Что делает: `columns` — те же колонки через запятую, что у выгрузки CSV. Без параметра считаются все три колонки. С параметром — только названные. Неизвестная колонка даёт 400 `columns`. Выгрузка разбирает тот же параметр, поэтому считает только колонки файла.
- Почему здесь: тикет, пункт 2: «Только запрошенные колонки, без N+1».
- Без него: каждая страница списка и каждая порция выгрузки делали бы запросы к сделкам и задачам, даже когда эти колонки не нужны.
- Требование: [Что сделать](../issues/19-contacts-list-columns.md#что-сделать), п. 2
- Риски и пробелы test-ов: экран `columns` пока не передаёт: `ListView` вызывает `api.page` без колонок, а `list-view.tsx` нет в файлах тикета. Поэтому веб получает все три колонки. Параметр колонок списка в `ListView` добавит тикет 16. Тест «считаются только запрошенные колонки» проверяет API.

## 4. Считаемые колонки страницы: по запросу на группу, не на строку

Code: `apps/api/src/contacts/list.ts:404-424` · key lines: 410, 413, 419, 420, 421
```ts
export async function loadCounted(
  ctx: ContactListContext,
  ids: readonly string[],
  columns: readonly ContactCountedColumn[],
): Promise<Map<string, ContactCounted>> {
  const result = new Map<string, ContactCounted>()
  if (ids.length === 0 || columns.length === 0) return result
  const wantDeals = columns.includes('openDeals') || columns.includes('closedDeals')
  const wantTask = columns.includes('nextTaskDate')
  const [deals, tasks] = await Promise.all([
    wantDeals ? countDeals(ctx, ids) : new Map<string, { open: number; closed: number }>(),
    wantTask ? nextTaskDates(ctx, ids) : new Map<string, string>(),
  ])
  for (const id of ids) {
    const counted: ContactCounted = {}
    if (columns.includes('closedDeals')) counted.closedDeals = deals.get(id)?.closed ?? 0
    if (columns.includes('openDeals')) counted.openDeals = deals.get(id)?.open ?? 0
    if (wantTask) counted.nextTaskDate = tasks.get(id) ?? null
    result.set(id, counted)
  }
  return result
```
- Что делает: для id контактов страницы делает не больше двух запросов, параллельно: сделки (обе колонки сразу) и задачи. Каждому контакту ставит только запрошенные поля. Если сделок или задач нет, ставит `0` и `null`.
- Почему здесь: тикет называет `apps/api/src/contacts/list.ts`; так же строка уже собирает телефоны, email и организации — отдельным запросом на всю страницу.
- Без него: запрос на каждую строку — число запросов росло бы с размером страницы.
- Требование: [Done when](../issues/19-contacts-list-columns.md#done-when), п. 1
- Риски и пробелы test-ов: тест «страница на 50 строк — столько же запросов к базе, сколько на 5» считает запросы плагином Kysely. Мутант «колонка не запрошена, но посчитана» (строка 419) тест ловит.

## 5. Сделки: где контакт основной, без архива, корзины и слитых, в охвате

Code: `apps/api/src/contacts/list.ts:433-453` · key lines: 437, 446, 447, 448, 449
```ts
async function countDeals(
  ctx: ContactListContext,
  ids: readonly string[],
): Promise<Map<string, { open: number; closed: number }>> {
  if (!can(ctx.permissions, 'deals', 'view')) return new Map()
  const rows = await ctx.db
    .selectFrom('deal')
    .select('deal.primary_contact_id as contact_id')
    .select(sql<number>`cast(count(*) filter (where deal.status = 'open') as int)`.as('open'))
    .select(
      sql<number>`cast(count(*) filter (where deal.status in ('won', 'lost')) as int)`.as('closed'),
    )
    .where('deal.primary_contact_id', 'in', ids)
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where('deal.archived_at', 'is', null)
    .where(dealInScope(sql.ref('deal.owner_id'), ctx.permissions.scopes.deals.read, ctx.viewer))
    .groupBy('deal.primary_contact_id')
    .execute()
  return new Map(rows.map((row) => [row.contact_id, { open: row.open, closed: row.closed }]))
}
```
- Что делает: один запрос с `group by` по основному контакту. Открытые — `status = 'open'`, закрытые — выигранные и проигранные. Не считаются сделки в корзине, слитые с другой и в архиве. Считаются только сделки в охвате чтения сделок того, кто смотрит, и только если роль может смотреть сделки.
- Почему здесь: тикет, пункт 2: «считаются только сделки и задачи в охвате смотрящего». Архив исключён решением оркестратора на ранней проверке. Список сделок по умолчанию архив не показывает, и колонка не должна показывать больше сделок, чем пользователь найдёт в списке. Решено без владельца — подтвердить; записано в «Результат» тикета.
- Без него: менеджер с охватом «свои» увидел бы число чужих сделок, то есть узнал бы о сделках, которые ему не видны.
- Требование: [Done when](../issues/19-contacts-list-columns.md#done-when), п. 1
- Риски и пробелы test-ов: каждое условие (строки 437, 446–449) снимал мутант, и каждый раз `list-columns.test.ts` краснел. Контакт-участник (не основной) не считается — проверено сделкой `shared`.

## 6. Следующая задача: самая ранняя невыполненная задача человека в охвате задач

Code: `apps/api/src/contacts/list.ts:460-479` · key lines: 471, 473, 474, 475
```ts
async function nextTaskDates(
  ctx: ContactListContext,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const rows = await ctx.db
    .selectFrom('task_contact as tc')
    .innerJoin('task as t', (join) =>
      join.onRef('t.project_id', '=', 'tc.project_id').onRef('t.id', '=', 'tc.task_id'),
    )
    .select('tc.contact_id')
    // date — текстом: иначе драйвер сдвинет её часовым поясом.
    .select(sql<string>`to_char(min(t.start_date), 'YYYY-MM-DD')`.as('start_date'))
    .where('tc.contact_id', 'in', ids)
    .where('t.done_at', 'is', null)
    .where('t.deleted_at', 'is', null)
    .where(taskReadPredicate(ctx, sql.ref('t.owner_id')))
    .groupBy('tc.contact_id')
    .execute()
  return new Map(rows.map((row) => [row.contact_id, row.start_date]))
}
```
- Что делает: для каждого контакта берёт самую раннюю дату начала невыполненной задачи не в корзине, где он — человек задачи (`task_contact`). Задача должна быть в охвате чтения задач того, кто смотрит. Дата возвращается текстом `YYYY-MM-DD`. Просроченная задача тоже считается ближайшей.
- Почему здесь: тикет, пункт 2: «дата ближайшей невыполненной задачи контакта». Задачи контакта — `task_contact`, так же их берут условия фильтра контактов по задачам (`filters/compile.ts`, тикет crm-filters/22). Почему просроченная задача входит в дату — не записано: так ведёт себя Pipedrive.
- Без него: колонка показала бы дату задачи коллеги, которую менеджер не видит, или задачи, уже выполненной.
- Требование: [Done when](../issues/19-contacts-list-columns.md#done-when), п. 1
- Риски и пробелы test-ов: мутанты «без `done_at`» и «без охвата задач» красные. Время задачи в дату не входит: две задачи одного дня дают ту же дату.

## 7. Ячейки на экране

Code: `apps/web/src/routes/contacts/contacts-list-page.tsx:144-158` · key lines: 146, 147, 152, 158
```tsx
    // Как в Pipedrive (тикет crm-pipedrive-look/19): сделки и задачи в охвате пользователя
    // считает сервер; колонки, которых он не считал, — пустые.
    closedDeals: { key: 'closedDeals', cell: (row) => count(row.closedDeals) },
    openDeals: { key: 'openDeals', cell: (row) => count(row.openDeals) },
    nextTaskDate: {
      key: 'nextTaskDate',
      cell: (row) =>
        row.nextTaskDate ? (
          <time dateTime={row.nextTaskDate}>{format.formatDate(row.nextTaskDate)}</time>
        ) : (
          ''
        ),
    },
    // «Власник»: имя владельца контакта; без владельца — пустая ячейка.
    owner: { key: 'owner', cell: (row) => row.ownerName ?? '' },
```
- Что делает: числа сделок проходят через `formatNumber`. Дата задачи показывается через `formatDate` в `<time>`. «Власник» — имя владельца. Если сервер значения не прислал или владельца нет, ячейка пустая. Подписи колонок — в `lists.json`, `column.contacts.*`, на uk и ru.
- Почему здесь: тикет называет `contacts-list-page.tsx` и переводы `lists`; даты и числа идут через модуль `format` (спецификация, раздел «Личные настройки»).
- Без него: `ListView` пропускает колонку без определения, и новых колонок на экране не было бы.
- Требование: [Done when](../issues/19-contacts-list-columns.md#done-when), п. 2, 3, 5
- Риски и пробелы test-ов: `contacts-list-page.test.tsx` проверяет порядок заголовков, ячейки, пустую ячейку без владельца и axe. Скриншоты обеих тем на 1440 px снимает не этот PR.

## 8. Что сознательно не меняли

- `apps/api/src/contacts/openapi.ts`: `/v1/contacts/list` — маршрут только для сессии, в `/api/v1/openapi.json` его нет. `ownerId` в `ContactSchema` уже добавил тикет 46.
- `list-view.tsx`: экран не передаёт `columns`. Это тикет 16, его файл.
- Сортировки по числам сделок и дате задачи нет: тикет просит сортировку только по «Власник».

## 9. Как проверено

- `pnpm vitest run apps/api/src/contacts/list-columns.test.ts` — 8 тестов, exit 0.
- `pnpm vitest run apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/i18n/i18n.test.ts` — 26 тестов, exit 0.
- Соседние файлы: `apps/api/src/contacts/`, `http.test.ts`, `filters/lists.test.ts`, `filters/custom-fields.test.ts`, `filters/contact-organization.test.ts`, `deals/list-actions.test.ts`, `fields/*.test.ts`, веб `routes/deals/list`, `routes/organizations`, `routes/contacts`, `packages/shared/src/filters` — exit 0. Тяжёлые файлы гонялись по одному: при параллельном прогоне на этой машине хуки базы падали по тайм-ауту.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): все красные.

## Проверить себя

1. Почему открытая сделка в архиве не входит в «Відкриті угоди», хотя архив — не статус?
   - Ответ: так решил оркестратор: список сделок по умолчанию архив скрывает, и колонка не должна показывать больше сделок, чем пользователь найдёт в списке.
   - Строки: `apps/api/src/contacts/list.ts:448-448`
2. Что увидит в колонках менеджер с охватом «свои», у контакта которого есть сделка коллеги и задача коллеги?
   - Ответ: ни сделки, ни задачи коллеги не посчитаются: сделки отбирает `dealInScope` по охвату чтения сделок, задачи — `taskReadPredicate`.
   - Строки: `apps/api/src/contacts/list.ts:449-449`, `apps/api/src/contacts/list.ts:475-475`
3. Сколько запросов к базе добавляют три колонки, и почему это число не зависит от размера страницы?
   - Ответ: не больше двух — сделки и задачи, каждый с `group by` по всем id страницы; без запрошенных колонок — ни одного.
   - Строки: `apps/api/src/contacts/list.ts:413-416`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/contacts/list.ts:332 — неизвестная колонка в columns теперь даёт 400 и на публичном GET /v1/contacts?filter_id= (contacts.ts:970), где параметр раньше игнорировался; под риском только клиент по ключу API с лишним columns. Возможная правка — разбирать columns только в /list и в выгрузке.
> Noted: [low] .scratch/crm-pipedrive-look/stories/19-contacts-list-columns.md:147 — в Code story одно поле говорит «не записано» и тут же даёт причину «так ведёт себя Pipedrive»; источник есть только в «Результат» тикета.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 80710
> Could not verify: заполненную ячейку «Власник» и колонку «Організація» на стенде — seed не ставит контактам owner_id и почти не даёт организаций; имя владельца проверяют только тесты API и экрана.

Code: `apps/api/src/contacts/list.ts:332-332` · key lines: 332

```ts
  const counted = readCounted(c.req.query('columns'), custom)
```

Code: `.scratch/crm-pipedrive-look/stories/19-contacts-list-columns.md:147-147` · key lines: 147

```md
- Почему здесь: тикет, пункт 2: «дата ближайшей невыполненной задачи контакта». Задачи контакта — `task_contact`, так же их берут условия фильтра контактов по задачам (`filters/compile.ts`, тикет crm-filters/22). Почему просроченная задача входит в дату — не записано: так ведёт себя Pipedrive.
```
