# Code story — crm-pipedrive-look 13: Воронка и фильтр канбана запоминаются за пользователем на сервере

Kind: pr · Epic: crm-pipedrive-look · Ticket: 13 · PR: - · Language: ru

## 1. Что было не так

Канбан помнил воронку и выбор меню «Фільтр» только в адресе и в `localStorage` браузера. На другом компьютере или в другом браузере менеджер видел первую воронку и «Усі угоди». Pipedrive помнит воронку и фильтр за пользователем везде. Владелец выбрал вариант «А»: хранить на сервере за пользователем, адрес главнее, `localStorage` — запасной вариант. Это заменяет решение 2026-12-03 из `crm-filters`. Сервер уже хранил сортировку канбана (`crm-filters/24`, таблица `view_setting`); здесь к ней добавлены воронка и выбор.
- Требование: [Что сделать](../issues/13-kanban-pipeline-per-user.md#что-сделать); [решение владельца по вопросу 7](../spec.md#решения-владельца-2026-12-04-по-вопросам)

## 2. Два столбца в `view_setting`: воронка своего проекта и выбор объектом

Code: `packages/db/migrations/0056_view_setting_kanban_view.ts:17-27` · key lines: 20, 21, 23, 24, 26
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table view_setting
      add column deal_kanban_pipeline_id uuid,
      add column deal_kanban_selection jsonb,
      add constraint view_setting_kanban_pipeline_fkey
        foreign key (project_id, deal_kanban_pipeline_id)
        references pipeline (project_id, id) on delete set null (deal_kanban_pipeline_id),
      add constraint view_setting_kanban_selection_object
        check (deal_kanban_selection is null or jsonb_typeof(deal_kanban_selection) = 'object')
  `.execute(db)
```
- Что делает: добавляет столбец воронки и столбец выбора канбана. Выбор хранится в тех же параметрах, что в адресе: `filter_id`, `owner`, `team`, `q`, `filter`, `closed`. Составной ключ `(project_id, deal_kanban_pipeline_id)` пускает только воронку своего проекта. При удалении воронки `on delete set null (столбец)` обнуляет только воронку, а `project_id` и сама строка остаются. База проверяет только, что выбор — объект; форму параметров проверяет API.
- Почему здесь: тикет, пункт 1: «таблица `crm-filters/24`; новая миграция, если нужны столбцы». Номер 0056 дал бриф: 0055 занят открытым PR #237.
- Без него: прямой записью можно было бы сохранить воронку чужого проекта, а удаление воронки упало бы на ссылке из настроек.
- Требование: [Done when](../issues/13-kanban-pipeline-per-user.md#done-when), п. 1
- Риски и пробелы test-ов: `packages/db/src/project-isolation.test.ts` проверяет отказ ключа для чужой воронки, отказ проверки для не-объекта, обнуление при удалении воронки, а также откат и повторный накат 0056. Сортировка осталась обязательной: если строка создана ради воронки, в ней сортировка по умолчанию — для клиента это то же, что строки нет.

## 3. Чтение: архивная воронка — как отсутствие значения

Code: `apps/api/src/view-settings/routes.ts:114-135` · key lines: 119, 120, 121, 122, 123, 128
```ts
async function readSettings(c: Ctx): Promise<ViewSettings> {
  const row = await c
    .get('db')
    .selectFrom('view_setting as v')
    // Только действующая воронка проекта: архивная читается как отсутствие значения.
    .leftJoin('pipeline as p', (join) =>
      join
        .onRef('p.project_id', '=', 'v.project_id')
        .onRef('p.id', '=', 'v.deal_kanban_pipeline_id')
        .on('p.archived_at', 'is', null),
    )
    .select([
      'v.deal_kanban_sort_column',
      'v.deal_kanban_sort_direction',
      'p.id as pipeline_id',
      'v.deal_kanban_selection',
    ])
    .where('v.project_id', '=', c.get('projectId'))
    .where('v.user_id', '=', userOf(c))
    .executeTakeFirst()
  return settingsOf(row)
}
```
- Что делает: отдаёт воронку только если она не в архиве; иначе `kanbanPipelineId: null`. Выбор проходит ту же проверку формы, что и запись (`parseSelection` в `settingsOf`): запись неизвестной формы читается как `null`. Условие `user_id = текущий` осталось, как в `crm-filters/24`.
- Почему здесь: тикет, пункт 1: «Неизвестная или удалённая воронка — как отсутствие значения».
- Без него: клиент получил бы id воронки, которой нет в списке действующих.
- Требование: [Done when](../issues/13-kanban-pipeline-per-user.md#done-when), п. 1
- Риски и пробелы test-ов: `view-settings.test.ts`, «воронка, ставшая архивной…». Мутант без условия `archived_at` красный.

## 4. Запись — частичная: меняется только пришедшее

Code: `apps/api/src/view-settings/routes.ts:182-227` · key lines: 186, 187, 199, 203, 204, 205, 211, 214
```ts
async function saveSettings(c: Ctx): Promise<Result<ViewSettings>> {
  const parsed = parseChange(await readBody(c))
  if (!parsed.ok) return parsed
  const change = parsed.value
  if (typeof change.pipelineId === 'string' && !(await activePipeline(c, change.pipelineId))) {
    return invalid('kanbanPipelineId')
  }
  const selection =
    change.selection === undefined
      ? undefined
      : change.selection === null
        ? null
        : JSON.stringify(change.selection)
  // Новая строка без сортировки получает сортировку по умолчанию — то же, что строки нет.
  const sort = change.sort ?? DEFAULT_KANBAN_SORT
  await c
    .get('db')
    .insertInto('view_setting')
    .values({
      project_id: c.get('projectId'),
      user_id: userOf(c),
      deal_kanban_sort_column: sort.column,
      deal_kanban_sort_direction: sort.direction,
      ...(change.pipelineId !== undefined ? { deal_kanban_pipeline_id: change.pipelineId } : {}),
      ...(selection !== undefined ? { deal_kanban_selection: selection } : {}),
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet((eb) => ({
        ...(change.sort
          ? {
              deal_kanban_sort_column: eb.ref('excluded.deal_kanban_sort_column'),
              deal_kanban_sort_direction: eb.ref('excluded.deal_kanban_sort_direction'),
            }
          : {}),
        ...(change.pipelineId !== undefined
          ? { deal_kanban_pipeline_id: eb.ref('excluded.deal_kanban_pipeline_id') }
          : {}),
        ...(selection !== undefined
          ? { deal_kanban_selection: eb.ref('excluded.deal_kanban_selection') }
          : {}),
        updated_at: sql`now()`,
      })),
    )
    .execute()
  return ok(await readSettings(c))
}
```
- Что делает: PUT меняет только пришедшие поля из `dealKanbanSort`, `kanbanPipelineId` и `kanbanSelection`; `null` снимает значение. Сначала проверяется всё тело (`parseChange`), затем воронка: она должна быть действующей воронкой проекта. Любая неверная часть — 400 `INVALID_VIEW_SETTING` с путём, и ничего не записывается. Тело без единой настройки — путь `''`. Ответ — все настройки после записи.
- Почему здесь: тикет, пункт 2: «Смена воронки и выбора пишет на сервер (без лишних запросов: не чаще раза на изменение)». Чтобы клиент мог слать одно изменённое поле, запись сделана частичной. Прежний клиент сортировки шлёт только `dealKanbanSort`, и это работает как раньше.
- Без него: смена воронки затирала бы сортировку, или клиенту пришлось бы каждый раз слать все настройки.
- Требование: [Done when](../issues/13-kanban-pipeline-per-user.md#done-when), п. 1
- Риски и пробелы test-ов: `view-settings.test.ts` — «сохранение одной настройки не трогает остальные» и «неизвестная, чужая или архивная воронка и неверный выбор — 400». Мутант «воронка обновляется всегда» сначала выжил. Тест дополнен: после записи сортировки воронка должна остаться. Предел длины выбора — 64 000 символов JSON; почему именно столько, не записано.

## 5. Канбан ждёт ответа сервера о настройках

Code: `apps/web/src/routes/deals/kanban-page.tsx:445-462` · key lines: 447, 448, 453, 461
```tsx
function Board(props: BoardProps) {
  const { t } = useTranslation('deals')
  const viewSettings = useViewSettingsApi()
  const settings = useQuery({
    queryKey: settingsKey(props.projectId),
    queryFn: () => viewSettings.get(props.projectId),
    retry: false,
  })
  if (settings.isPending) {
    return (
      <section>
        <h1>{t('kanban.title')}</h1>
        <Skeleton label={t('kanban.loading')} />
      </section>
    )
  }
  return <BoardView {...props} settings={settings.data ?? null} />
}
```
- Что делает: доска открывается после ответа о настройках. Ответ — сразу начальные значения сортировки, воронки и выбора; отказ — `settings: null` и запасной путь по памяти браузера. Пока ответа нет, показана та же заглушка, что и при загрузке воронок. Клиент берётся из контекста `useViewSettingsApi` (`view-settings-api.ts`), а не из `DealsApi`.
- Почему здесь: тикет называет `kanban-page.tsx` и `view-settings-api.ts`; `deals-api.ts` правит тикет 22 этой волны (бриф). Ждать ответа доска начала ещё в `crm-filters/24` — для сортировки, «иначе порядок мигнёт».
- Без него: доска сначала показала бы воронку из памяти браузера, потом с сервера, и колонки загрузились бы дважды.
- Требование: [Что сделать](../issues/13-kanban-pipeline-per-user.md#что-сделать), п. 2, 3
- Риски и пробелы test-ов: если сервер не отвечает и не отказывает, доска ждёт. В тестах без провайдера (`router.test.tsx`, `deal-panel.test.tsx`, `lists.test.tsx`, `deal-card-page.test.tsx`) так и было бы, поэтому `apps/web/src/test/setup.ts` отвечает на `/api/v1/view-settings`. Этого файла нет в трассе тикета.

## 6. Порядок: адрес → сервер → память браузера → первая воронка

Code: `apps/web/src/routes/deals/kanban-page.tsx:550-555` · key lines: 552, 553, 554, 555
```tsx
  const active = (pipelines.data ?? []).filter((p) => p.archivedAt === null)
  const pipeline =
    active.find((p) => p.id === search.pipeline) ??
    active.find((p) => p.id === chosenPipeline) ??
    active.find((p) => p.id === storedPipeline) ??
    active[0]
```
- Что делает: воронка берётся из адреса, если там действующая. Иначе — из настройки на сервере (`chosenPipeline` начинается с неё, смена воронки на экране меняет его). Затем — из `localStorage`, иначе первая. Выбор меню следует тому же порядку: `initialView(search, settings?.kanbanSelection ?? stored)` берёт адрес, если в нём есть параметры выбора, иначе сервер, иначе память.
- Почему здесь: тикет, пункт 2 — порядок записан словами.
- Без него: одна строка порядка решает, что увидит менеджер на другом компьютере.
- Требование: [Done when](../issues/13-kanban-pipeline-per-user.md#done-when), п. 2
- Риски и пробелы test-ов: `kanban-page.test.tsx`, describe «…за пользователем на сервере» — адрес главнее, сервер главнее памяти, отказ сервера и неизвестная воронка. Мутант с переставленными сервером и памятью красный.

## 7. Запись — раз на изменение, открытие не пишет

Code: `apps/web/src/routes/deals/kanban-page.tsx:571-596` · key lines: 576, 577, 578, 585, 589, 590, 595
```tsx
  // Воронка и выбор — за пользователем на сервере (тикет crm-pipedrive-look/13): запись — только
  // когда показанное отличается от уже сохранённого, одним запросом на изменение. Без настройки
  // на сервере (или без ответа) точка отсчёта — показанное при открытии: открытие не пишет.
  const selection = selectionOf(view)
  const selectionNow = selectionKey(selection)
  const synced = useRef({
    pipeline: settings?.kanbanPipelineId ?? null,
    selection: selectionKey(settings?.kanbanSelection ?? selectionOf(opened)),
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: запись — по смене воронки или выбора
  useEffect(() => {
    if (shownPipelineId === undefined) return
    const last = synced.current
    const change: ViewSettingsChange = {}
    if (last.pipeline !== null && last.pipeline !== shownPipelineId) {
      change.kanbanPipelineId = shownPipelineId
    }
    if (last.selection !== selectionNow) change.kanbanSelection = selection
    synced.current = { pipeline: shownPipelineId, selection: selectionNow }
    if (Object.keys(change).length === 0) return
    queryClient.setQueryData<ViewSettings>(settingsKey(projectId), (prev) =>
      prev ? { ...prev, ...change } : prev,
    )
    // Не записалось — выбор остаётся на экране, в адресе и в памяти браузера: сообщения нет.
    viewSettings.save(projectId, change).catch(() => undefined)
  }, [shownPipelineId, selectionNow])
```
- Что делает: хранит то, что последним записано на сервер. Запись уходит, только когда показанная воронка или выбор отличаются от сохранённого, одним запросом с изменёнными полями. Если на сервере ничего нет, точка отсчёта — показанное при открытии, поэтому открытие ничего не пишет. Выбор сравнивается по ключу с постоянным порядком параметров: jsonb в базе порядок ключей не хранит. Если показанное по ссылке отличается от сохранённого, оно записывается один раз. Если фильтр стал невидим и выбор сбросился на «Усі угоди», это тоже запишется.
- Почему здесь: тикет, пункт 2: «не чаще раза на изменение». Как поступать с выбором из адреса, тикет не говорит; принято при ранней проверке тестов 2026-12-06.
- Без него: каждое открытие канбана писало бы на сервер, а порядок ключей из базы давал бы лишнюю запись при каждом открытии.
- Требование: [Done when](../issues/13-kanban-pipeline-per-user.md#done-when), п. 2
- Риски и пробелы test-ов: тест «воронка и фильтр — те же после перезагрузки…» считает записи: ноль при открытии, по одной на каждое изменение, ноль при повторном открытии. Мутанты без `last.pipeline !== null` и без проверки пустого изменения красные. Ошибку записи канбан молча пропускает: выбор остаётся в адресе и памяти браузера. Тестом это не проверено.

## 8. Что сознательно не меняли

- `DealsApi.viewSettings`, `saveViewSettings` и тип `ViewSettings` в `deals-api.ts` и подстановки в `fake-deals-api.ts` больше не вызываются, но остались: эти файлы правит тикет 22. Удалить — после его слияния (записано в «Результат» тикета).
- Сортировка: поведение `crm-filters/24` прежнее, только клиент другой. Отказ записи сортировки по-прежнему показывает сообщение.
- Вид экрана не менялся.

## 9. Как проверено

- `pnpm vitest run apps/api/src/view-settings/view-settings.test.ts` — 9 тестов, exit 0.
- `pnpm vitest run --no-file-parallelism packages/db/src/project-isolation.test.ts` — 65 тестов, exit 0.
- `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` — 57 тестов, exit 0.
- Тесты, где канбан открывается через `createAppRouter`: `router.test.tsx`, `deal-panel.test.tsx`, `lists.test.tsx`, `deal-card-page.test.tsx` — 137 тестов, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): все красные, один — после дополнения теста.

## Проверить себя

1. Почему открытие канбана без настройки на сервере ничего туда не пишет, хотя показана первая воронка?
   - Ответ: точка отсчёта для воронки — `null`, если на сервере её нет. Первый проход эффекта запоминает показанную воронку, но не пишет её. Запись пойдёт только после смены.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:585-590`
2. Что случится с воронкой пользователя, если он сменит только сортировку?
   - Ответ: ничего. При конфликте обновляется только пришедшая настройка: `deal_kanban_pipeline_id` попадает в `doUpdateSet`, только когда в теле есть `kanbanPipelineId`.
   - Строки: `apps/api/src/view-settings/routes.ts:216-218`
3. Почему воронку другого проекта не получится сохранить даже прямой записью в базу?
   - Ответ: ключ `(project_id, deal_kanban_pipeline_id)` ссылается на `pipeline (project_id, id)`, а пара с чужим проектом в таблице воронок не найдётся.
   - Строки: `packages/db/migrations/0056_view_setting_kanban_view.ts:22-24`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: apps/web/src/routes/deals/kanban-page.tsx:585 [low] — открытие по ссылке ?pipeline=B не записывает воронку, если на сервере её ещё нет, но перезаписывает, если она там есть (несимметрично) — согласовано с проверяющим
> Noted: apps/web/src/routes/deals/kanban-page.tsx:576-595 [low] — открытие канбана по ссылке перезаписывает сохранённые на сервере воронку и фильтр («адрес главнее настройки»); Code story и «Результат» тикета этого не говорят — проверяющий снял блокировку; kanban-page.tsx:548 [low] — запасная сортировка из памяти браузера на месте, формулировка «removed» отчёта неточна; deals-api.ts:114-116,179-180,273-274 и fake-deals-api.ts:57-60,307-317 [low] — мёртвый код старого клиента настроек вида (долг); e2e — сценарий в новом контексте без явного выбора воронки унаследует её через сервер (сейчас таких нет) [low]
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 156267 + 68013 + 254586 + 86561 + 87419 = 652846
>
> could not verify: пропуск ошибки записи на сервер без сообщения и вечная заглушка при зависшем запросе — без тестов

Code: `apps/web/src/routes/deals/kanban-page.tsx:585-585` · key lines: 585

```tsx
    if (last.pipeline !== null && last.pipeline !== shownPipelineId) {
```

Code: `apps/web/src/routes/deals/kanban-page.tsx:576-595` · key lines: 576

```tsx
  const synced = useRef({
    pipeline: settings?.kanbanPipelineId ?? null,
    selection: selectionKey(settings?.kanbanSelection ?? selectionOf(opened)),
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: запись — по смене воронки или выбора
  useEffect(() => {
    if (shownPipelineId === undefined) return
    const last = synced.current
    const change: ViewSettingsChange = {}
    if (last.pipeline !== null && last.pipeline !== shownPipelineId) {
      change.kanbanPipelineId = shownPipelineId
    }
    if (last.selection !== selectionNow) change.kanbanSelection = selection
    synced.current = { pipeline: shownPipelineId, selection: selectionNow }
    if (Object.keys(change).length === 0) return
    queryClient.setQueryData<ViewSettings>(settingsKey(projectId), (prev) =>
      prev ? { ...prev, ...change } : prev,
    )
    // Не записалось — выбор остаётся на экране, в адресе и в памяти браузера: сообщения нет.
    viewSettings.save(projectId, change).catch(() => undefined)
```
