# Code story — crm-pipedrive-look 14: Колонки списков сделок, контактов, организаций и задач — за пользователем на сервере

Kind: pr · Epic: crm-pipedrive-look · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

Выбор колонок списков сделок, контактов и организаций (`list-view.tsx`, `readColumns`/`storeColumns`) и экрана «Задачі» (`task-columns.ts`, `readTaskColumns`/`storeTaskColumns`) жил в `localStorage`. На другом компьютере или в другом браузере пользователь видел колонки по умолчанию. Экран задач при чтении ещё и сбрасывал порядок к порядку `TASK_COLUMNS`. Спека эпика называет колонки списков «настройкой вида», которая хранится на сервере; канбан туда уже перенёс тикет 13, в ту же таблицу `view_setting`.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать)

## 2. Столбец `list_columns` в `view_setting` с проверкой формы

Code: `packages/db/migrations/0058_view_setting_list_columns.ts:15-28` · key lines: 18, 21, 22, 23
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table view_setting
      add column list_columns jsonb not null default '{}'::jsonb,
      add constraint view_setting_list_columns_shape check (
        jsonb_typeof(list_columns) = 'object'
        and (list_columns - array['deals', 'contacts', 'organizations', 'tasks']) = '{}'::jsonb
        and not jsonb_path_exists(list_columns, 'strict $.* ? (@.type() != "array")')
        and not jsonb_path_exists(list_columns, 'strict $.*[*] ? (@.type() != "string")')
      )
  `.execute(db)
  await sql`grant insert (list_columns) on view_setting to alpi_app`.execute(db)
  await sql`grant update (list_columns) on view_setting to alpi_app`.execute(db)
}
```
- Что делает: один столбец jsonb на строку пользователя в проекте: объект `{ deals?, contacts?, organizations?, tasks? }`, у каждого списка — массив ключей колонок по порядку. Ключа нет — у списка колонки по умолчанию. База проверяет только форму: известные списки, массивы, строки. Ключи колонок, их число и повторы проверяет API. Роль приложения получает право вставлять и менять только этот столбец.
- Почему здесь: тикет разрешает новую миграцию, «если в таблице настроек вида `crm-filters/24` нет места для наборов колонок»; места не было. Номер 0058 — следующий после 0057 на main (бриф). Почему одним объектом, а не четырьмя столбцами — not recorded.
- Без него: колонкам негде лежать на сервере; без проверки формы прямой записью можно было бы положить объект, который API потом не разберёт.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать), п. 1
- Риски и пробелы test-ов: `packages/db/src/project-isolation.test.ts` («колонки списков») проверяет запись ролью приложения, что строку другого проекта не видно и не изменить, и отказ проверки для шести неверных форм. Откат и повторный накат 0058 проверяет общий тест миграций того же файла. RLS новая не нужна: таблица та же, политика `project_isolation` из 0045.

## 3. Ключ колонки — по правилам столбцов фильтра

Code: `apps/api/src/view-settings/routes.ts:282-285` · key lines: 283, 284
```ts
function columnKey(list: ColumnList, column: unknown, custom: readonly CatalogField[]) {
  const parsed = parseFilterColumns(list, [column], custom)
  return parsed.ok ? (parsed.columns?.[0] ?? null) : null
}
```
- Что делает: проверяет один ключ тем же `parseFilterColumns` (`@alpi/shared`), что и столбцы сохранённого фильтра (`crm-filters/23`): системная колонка списка, у сделок, контактов и организаций — ещё `custom.<id|код>` поля из каталога роли. Ответ — ключ в виде, который хранит сервер (`custom.<код>` становится `custom.<id>`), или null. Ключи по одному, потому что у фильтра предел 50 колонок, а у настройки вида — 100.
- Почему здесь: тикет, п. 1: «Ключи проверяет общий список колонок (`LIST_COLUMNS`, `TASK_COLUMNS`, `custom.<id>`)».
- Без него: пришлось бы повторить правила ключей второй раз, и они разошлись бы с правилами фильтра.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать), п. 1
- Риски и пробелы test-ов: поле не из каталога здесь даёт 400 с путём, а в `/v1/filters` — 422 `CUSTOM_FIELD_UNKNOWN`. Расхождение принято на раннем просмотре (тикет требует 400) и описано комментарием в начале `routes.ts`.

## 4. Запись: проверка всего набора, потом замена только своего списка

Code: `apps/api/src/view-settings/routes.ts:304-320` · key lines: 308, 309, 316
```ts
async function parseColumns(c: Ctx, list: ColumnList): Promise<Result<string[] | null>> {
  const body = await readBody(c)
  if (body === null) return invalid('')
  const raw = body.columns
  if (raw === null) return ok(null)
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LIST_COLUMNS) {
    return invalid('columns')
  }
  const custom = await columnCatalog(c, list)
  const columns: string[] = []
  for (const [index, column] of raw.entries()) {
    const key = columnKey(list, column, custom)
    if (key === null || columns.includes(key)) return invalid(`columns.${index}`)
    columns.push(key)
  }
  return ok(columns)
}
```
- Что делает: тело `{ columns }`: null сбрасывает набор, иначе от 1 до 100 ключей. Неизвестный ключ или повтор — 400 `INVALID_VIEW_SETTING` с путём `columns.<номер>`, неверная форма — путь `columns`, тело не объект — путь пустой. Отказ ничего не пишет.
- Почему здесь: тикет, п. 1: «упорядоченный список ключей (до 100)… неизвестный — `400`».
- Без него: набор с чужим или опечатанным ключом сохранился бы и потом молча пропадал при чтении.
- Требование: [Done when](../issues/14-list-columns-per-user.md#done-when), п. 1
- Риски и пробелы test-ов: `view-settings.test.ts` проверяет 15 неверных тел, в том числе колонку сделок у контактов, поле другой сущности, пользовательскую колонку у задач, 101 ключ. Мутанты «без проверки повторов» и «без предела 100» красные.

## 5. Запись меняет только свой список

Code: `apps/api/src/view-settings/routes.ts:337-346` · key lines: 342, 343
```ts
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet({
        // Меняется только этот список: остальные наборы и настройки канбана — как были.
        list_columns:
          columns === null
            ? sql`view_setting.list_columns - ${list}::text`
            : sql`view_setting.list_columns || excluded.list_columns`,
        updated_at: sql`now()`,
      }),
    )
```
- Что делает: при существующей строке меняет только ключ своего списка: `||` заменяет его набор, `-` удаляет ключ при сбросе. Сортировка, воронка и выбор канбана не трогаются.
- Почему здесь: маршрут — отдельный `PUT /v1/view-settings/columns/:list`, его принял оркестратор на раннем просмотре; запись одного списка не должна стирать остальные.
- Без него: сохранение колонок сделок стёрло бы колонки задач того же пользователя.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать), п. 1
- Риски и пробелы test-ов: тест «запись одного списка не трогает другие» и мутант «`excluded.list_columns` вместо `||`» (красный).

## 6. Чтение: своя строка, недоступные поля пропускаются

Code: `apps/api/src/view-settings/routes.ts:287-301` · key lines: 293, 298, 299, 300
```ts
async function readColumns(c: Ctx, list: ColumnList): Promise<ListColumnsSetting> {
  const row = await c
    .get('db')
    .selectFrom('view_setting')
    .select('list_columns')
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', userOf(c))
    .executeTakeFirst()
  const saved = row?.list_columns[list]
  if (!Array.isArray(saved)) return { columns: null }
  // Поле удалено, в архиве или скрыто от роли — его колонка пропускается.
  const custom = await columnCatalog(c, list)
  const columns = saved.filter((column) => columnKey(list, column, custom) === column)
  return { columns: columns.length > 0 ? columns : null }
}
```
- Что делает: читает набор только своей строки (`user_id = текущий`, проект — RLS и условие). Каждая колонка проходит ту же проверку, что при записи, с каталогом роли на момент чтения: колонка поля, которое ушло в архив, удалено или скрыто от роли, пропускается. Не осталось ни одной — null.
- Почему здесь: тикет, п. 1: «Удалённое или скрытое от роли поле при чтении пропускается».
- Без него: другой участник проекта читал бы чужие колонки; роль, которой скрыли группу полей, получила бы ключ скрытого поля.
- Требование: [Done when](../issues/14-list-columns-per-user.md#done-when), п. 1
- Риски и пробелы test-ов: тесты «другой участник и другой проект их не видят» и «колонка поля в архиве или скрытого от роли при чтении пропускается»; мутанты «без условия user_id» и «без фильтра при чтении» красные. Каталог грузится только когда набор есть.

## 7. Клиент: выбор на экране → сервер → по умолчанию, перенос из браузера один раз

Code: `apps/web/src/routes/deals/list/stored-columns.ts:133-159` · key lines: 134, 138, 140, 149, 153
```ts
  useEffect(() => {
    if (!server.isSuccess || settled.current) return
    // На сервере пусто, на экране ещё не выбирали — старый выбор браузера уходит на сервер.
    if (server.data === null && legacy !== null && chosen === undefined) {
      // Неизвестно, какие колонки сервер примет (поля не загрузились), — перенос ждёт.
      if (writable === null) return
      settled.current = true
      const columns = legacy.filter(writable)
      if (columns.length === 0) {
        forgetLegacy(legacyKey)
        return
      }
      write({
        save: () => save(columns),
        done: (saved) => {
          forgetLegacy(legacyKey)
          if (!touched.current) queryClient.setQueryData(queryKey, saved)
        },
        failed: (error) => {
          // Отказ — переносить нечего; 5xx и сеть — перенос при следующем открытии.
          if (refused(error)) forgetLegacy(legacyKey)
        },
      })
      return
    }
    settled.current = true
    forgetLegacy(legacyKey)
```
- Что делает: общий хук для списков и задач. Показ (строка 173): выбор на экране (окно «Колонки» или колонки выбранного фильтра) → набор с сервера → старый выбор браузера, пока сервер не ответил → по умолчанию. После первого успешного ответа: на сервере пусто и на экране не выбирали — старый выбор `localStorage` уходит на сервер. Уходят только колонки, которые сервер примет (`writable`): поле в архиве, удалено или скрыто от роли — его колонка отбрасывается; повторы отбрасывает `readLegacyColumns`. Пока поля списка не загрузились, `writable` — null, и перенос ждёт. Ответ на запись: успех или отказ 400 — старый выбор удаляется из браузера; 5xx и сеть — остаётся до следующего открытия. На сервере уже есть набор — старый выбор просто удаляется. Ошибка чтения ничего не переносит.
- Почему здесь: тикет, п. 3: «колонки выбранного фильтра → настройка на сервере → по умолчанию. `localStorage` больше не пишется; прочитанный старый выбор один раз переносится». Новый файл и правку `tasks-page.tsx` оркестратор добавил в «Where in code» после раннего просмотра. Что ошибка чтения не переносит старый выбор — замечание раннего просмотра. Отбор колонок по каталогу роли и удаление после 400 — замечание проверки PR (раунд доработки 1): сервер отвечает 400 на весь набор, если в нём есть хоть одна колонка недоступного поля, и без этого старый выбор оставался в браузере навсегда, а каждое открытие списка слало запись с отказом.
- Без него: колонки остались бы в браузере; со старой колонкой удалённого поля перенос никогда бы не удался.
- Требование: [Done when](../issues/14-list-columns-per-user.md#done-when), п. 2
- Риски и пробелы test-ов: `lists.test.tsx` («колонки — за пользователем на сервере», 12 тестов) и `tasks-page.test.tsx` проверяют новый браузерный контекст, порядок с сервера, перенос один раз, перенос без полей в архиве, удалённых и скрытых от роли (поля отвечают позже настройки), удаление после 400, сохранение после 5xx с переносом при следующем открытии, повторы в старом выборе задач, ошибку чтения и поздний ответ сервера после выбора на экране. Подставные клиенты проверяют ключи, как сервер. Если поля списка не загрузились совсем, перенос не идёт до следующего открытия.

## 8. Записи на сервер — по одной, из ждущих последняя

Code: `apps/web/src/routes/deals/list/stored-columns.ts:90-110` · key lines: 94, 95, 103, 106
```ts
function serialWriter(): (write: ColumnsWrite) => void {
  let busy = false
  let next: ColumnsWrite | null = null
  const run = (write: ColumnsWrite): void => {
    if (busy) {
      next = write
      return
    }
    busy = true
    write
      .save()
      .then(write.done, write.failed)
      .finally(() => {
        busy = false
        const queued = next
        next = null
        if (queued) run(queued)
      })
  }
  return run
}
```
- Что делает: перенос и выборы на экране пишут через одну очередь хука: следующая запись уходит после ответа на предыдущую, ждущую заменяет более новая. Ответ переноса не трогает кэш настройки, если на экране уже выбирали (`touched`, строка 149).
- Почему здесь: замечание проверки PR (раунд доработки 1, «рассмотреть»): два быстрых выбора или перенос и выбор шли параллельно, и более старый набор мог победить на сервере.
- Без него: при двух записях подряд на сервере мог остаться не последний выбор; после ухода с экрана и возврата кэш показал бы перенесённый старый набор вместо выбора.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать), п. 3
- Риски и пробелы test-ов: тесты «записи колонок идут по одной…» и «выбор во время переноса уходит после него…» (`lists.test.tsx`) держат ответы сервера вручную. Очередь своя у каждого открытия экрана: запись, начатая перед уходом с экрана, и запись нового открытия не упорядочены — тестом не покрыто.

## 9. Экраны берут колонки из хука

Code: `apps/web/src/routes/deals/list/list-view.tsx:290-303` · key lines: 296, 297, 298
```tsx
  const stored = useStoredColumns(
    {
      queryKey: projectQueryKey(projectId, 'view-columns', entity),
      read: () => api.columns(projectId, entity),
      save: (columns) => api.saveColumns(projectId, entity, columns),
      legacyKey: `${COLUMNS_KEY}.${userId}.${entity}`,
      writable: fields.isSuccess
        ? (key) => builtInColumns.includes(key) || customFields.some((f) => customColumn(f) === key)
        : null,
    },
    (key) => builtInColumns.includes(key) || key.startsWith(CUSTOM_FIELD_PREFIX),
    DEFAULT_LIST_COLUMNS[entity],
  )
  const visible = stored.columns
```
- Что делает: список берёт колонки из хука; клиент `lists-api.ts` ходит в `/v1/view-settings/columns/<entity>`. `writable` — колонки списка и живые поля из `fields` (тот уже без полей скрытых от роли групп), как каталог роли на сервере. Окно «Колонки», «Як було» и выбор фильтра со столбцами зовут `stored.choose`. Экран задач делает то же через `useTaskColumns` (`task-columns.ts`, `writable` — `TASK_COLUMNS`), где колонки ещё сужаются до `TaskColumn`, но в порядке с сервера.
- Почему здесь: тикет называет `list-view.tsx`, `lists-api.ts`, `task-columns.ts`, `tasks-screen-api.ts`.
- Без него: хук был бы, а экраны по-прежнему читали бы `localStorage`.
- Требование: [Что сделать](../issues/14-list-columns-per-user.md#что-сделать), п. 2–3
- Риски и пробелы test-ов: выбор фильтра со столбцами записывается как ручной выбор — так было и с `localStorage`; принято оркестратором. Перестановки колонок в окне нет — это тикет 15.

## 10. Что сознательно не меняли

- Общий `GET /v1/view-settings` и его ответ: колонки — отдельные маршруты, чтобы канбан не грузил каталог полей на каждое открытие. Тестовая сеть `apps/web/src/test/setup.ts` не менялась.
- Вид экранов: разметка та же, меняется только откуда берутся колонки.
- Окно «Колонки» по-прежнему ставит выбранные колонки в порядке списка; порядок перетаскиванием — тикет 15.

## 11. Как проверено

- `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts` — 16 тестов, exit 0.
- `pnpm vitest run packages/db/src/project-isolation.test.ts` — 67 тестов, exit 0 (первый раунд).
- `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` — 64 теста, exit 0; `filter-columns.test.tsx`, `custom-fields.test.tsx`, `tasks-page.test.tsx` (44 теста) — exit 0 по одному файлу.
- Остальные тесты, что берут подставные клиенты списков и задач (`list-menu`, `label-conditions`, `reference-conditions`, `tasks-route`, `tasks-record-conditions`, `contacts-list-page`, `organizations-list-page`, `project-links`, `router`), — exit 0 по одному файлу.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты раунда доработки (9): без отбора по `writable`, без ожидания полей, без удаления после 400 (списки и задачи), удаление при любой ошибке (списки и задачи), без очереди, без `touched`, без удаления повторов — все красные.

## Проверить себя

1. Почему отказ 400 на перенос удаляет старый выбор из браузера, а ответ 503 — нет?
   - Ответ: 400 — сервер отклонил сам набор, повтор получил бы тот же отказ. 503 — сервер не ответил по существу; при следующем открытии перенос повторится.
   - Строки: `apps/web/src/routes/deals/list/stored-columns.ts:151-154`
2. Что станет с колонками задач пользователя, если он сохранит колонки сделок?
   - Ответ: ничего. При конфликте `||` заменяет в объекте только ключ `deals`, остальные ключи и настройки канбана остаются.
   - Строки: `apps/api/src/view-settings/routes.ts:340-343`
3. Почему перенос не начинается, пока не загрузились поля списка?
   - Ответ: до них неизвестно, какие колонки полей сервер примет; одна колонка удалённого или скрытого поля — и сервер отклонит весь набор.
   - Строки: `apps/web/src/routes/deals/list/stored-columns.ts:137-140`

## 12. Что нашёл review и что осталось

> VERIFIED; debt: [low] очередь записей колонок хранится в состоянии компонента (`apps/web/src/routes/deals/list/stored-columns.ts:123`, `useState(serialWriter)`): если уйти с экрана, пока запись в пути, и сразу выбрать колонки после повторного открытия, старая запись может прийти позже новой и перезаписать её — держать очередь на уровне модуля с ключом по `queryKey`
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 52858

Code: `apps/web/src/routes/deals/list/stored-columns.ts:123-123` · key lines: 123

```ts
  const [write] = useState(serialWriter)
```
