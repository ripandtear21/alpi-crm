# Code story — crm-filters 18: Меню «Фільтр» на экране «Задачі»: владельцы и сохранённые фильтры задач

Kind: pr · Epic: crm-filters · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

На экране «Задачі» (список) ответственного выбирал отдельный список с галочками «Відповідальний». Сохранённые фильтры задач API уже умел (`GET /v1/tasks?filter_id=`, `filter=`, `/v1/filters?type=tasks` — тикет 17), но экран их не показывал: ни меню «Фільтр», ни редактора условий по задаче, сделке, контакту и организации. Выбор не попадал ни в адрес, ни в память браузера.
- Требование: [Что сделать](../issues/18-tasks-list-filter-menu.md#что-сделать), [Меню «Фільтр» — список задач](../spec.md#меню-фільтр-тикеты-07-08-19-18-23)

## 2. Выбор меню — в том же запросе списка, через «І» с быстрыми фильтрами

Code: `apps/web/src/routes/tasks/tasks-page.tsx:241-254` · key lines: 241, 246, 247, 253
```tsx
  const scope = listScope(menu)
  const query: TasksScreenQuery = {
    types,
    withDone,
    ...quickQuery(quick, range),
    ...(scope.filterId === undefined ? {} : { filterId: scope.filterId }),
    ...(conditionCount(scope.filter) === 0 ? {} : { filter: scope.filter }),
  }
  const list = useQuery({
    queryKey: tasksQueryKey(projectId, 'screen', query),
    queryFn: () => api.list(projectId, query),
    placeholderData: keepPreviousData,
    enabled: chosenId === null || (!saved.isPending && !gone),
  })
```
- Что делает: выбор меню («Я», человек, команда, сохранённый фильтр, быстрые условия «Додати умову», незбережений фильтр из редактора) переводится тем же `listScope`, что у списков сделок, в `filter_id` и дерево `filter=`. Они уходят в тот же `GET /v1/tasks`, что и период, тип и «Показати виконані». API складывает все параметры через «І». Прежний параметр `owner` экран больше не шлёт: владелец — условие `owner eq` или `owner in_team` в `filter=`.
- Почему здесь: тикет требует запросы `/v1/tasks` с `filter_id` и `filter=` (пункт 3) и кнопки типов и периоды, которые складываются с меню через «І» (пункт 1). Переиспользовать `listScope` — решение этого PR; у API задач нет параметра `team`, команда передаётся только условием `in_team`.
- Без него: выбор команды или сохранённого фильтра не менял бы список; команду пришлось бы раскрывать в список людей на клиенте.
- Требование: [Что сделать, пункты 1 и 3](../issues/18-tasks-list-filter-menu.md#что-сделать)
- Риски и пробелы test-ов: как «Показати виконані» складывается с сохранённым фильтром — шаг 3. Подставной клиент считает только поля `owner`, `type`, `done` и `deal.stage`: остальные поля в тестах экрана не проверяются, их проверяет API (тикет 17).

## 3. «Показати виконані» и сохранённый фильтр

Code: `apps/web/src/routes/tasks/tasks-screen-api.ts:104-109` · key lines: 107, 108
```ts
  // «Показати виконані» — `done=all`. Без галочки: без сохранённого фильтра — только открытые
  // (`done=false`); с `filter_id` — `done` не шлётся: сохранённый фильтр работает как сохранён,
  // фильтр по выполненным задачам находит их (решение владельца 2026-12-04, spec.md, «API»).
  if (query.withDone) params.set('done', 'all')
  else if (!query.filterId) params.set('done', 'false')
  if (query.filterId) params.set('filter_id', query.filterId)
```
- Что делает: с галочкой «Показати виконані» экран шлёт `done=all` всегда. Без галочки и без сохранённого фильтра — `done=false`, только открытые, как до меню. Без галочки с сохранённым фильтром `done` не шлётся: у API с `filter_id` умолчания нет, и фильтр «Задача виконана = так» находит выполненные задачи. Период, тип и условия меню от этого не зависят.
- Почему здесь: решение владельца 2026-12-04 в `spec.md` («API», «Выполненные задачи»): с `filter_id` умолчания нет, явный `done` применяется. Первый раунд PR слал `done=false` всегда — находка проверки, исправлено.
- Без него: сохранённый фильтр по выполненным задачам без галочки давал бы пустой список.
- Требование: [API — выполненные задачи](../spec.md#api-тикеты-04-05-17), [Что сделать, пункт 3](../issues/18-tasks-list-filter-menu.md#что-сделать)
- Риски и пробелы test-ов: сохранённый фильтр без условия по выполнению без галочки показывает и выполненные задачи — это следствие того же решения. Подставной клиент берёт `done` из этой же функции, поэтому тест экрана проверяет настоящую строку запроса, а не копию правила.

## 4. Умолчание «Я» и «Усі» в адресе

Code: `apps/web/src/routes/tasks/tasks-selection.ts:92-113` · key lines: 93, 97, 102, 112
```ts
  const person = owner !== null && owner !== ALL_OWNERS ? owner : null
  let selection: FilterSelection = DEFAULT_TASKS_MENU.selection
  if (filterId !== null) selection = { kind: 'filter', id: filterId }
  else if (!isEmpty(tree)) selection = { kind: 'all' }
  else if (team !== null) selection = { kind: 'team', teamId: team }
  else if (owner === ALL_OWNERS) selection = { kind: 'all' }
  else if (person !== null) selection = { kind: 'owner', userId: person }

  const taken = filterId !== null || !isEmpty(tree)
  const demoted: FilterCondition[] = []
  if (team !== null && taken) demoted.push({ field: OWNER_FIELD, op: 'in_team', value: team })
  if (person !== null && (taken || team !== null)) {
    demoted.push({ field: OWNER_FIELD, op: 'eq', value: person })
  }
  return { selection, quick: [...demoted, ...quick], tree, pipeline: null }
}

/** Выбор → параметры адреса; «Усі» — `owner=all`. */
export function tasksSearchOf(menu: ListMenuState): TasksSearch {
  const search = menuSearchOf({ ...menu, pipeline: null })
  return menu.selection.kind === 'all' ? { owner: ALL_OWNERS, ...search } : search
}
```
- Что делает: адрес без параметров выбора даёт «Власники → Я». «Усі задачі» пишется в адрес явно как `owner=all`. В меню выбран один пункт: сохранённый фильтр, затем незбережений, затем команда, затем владелец. Команда и владелец, уступившие место, становятся быстрыми условиями — как у списков сделок (`list-selection.ts`). Параметры адреса — `filter_id`, `owner`, `team`, `q` и `filter`.
- Почему здесь: тикет требует умолчание «Власники → Я» (пункт 1) и выбор в адресе и `localStorage`, как у сделок (пункт 4). У сделок адрес без параметров значит «Усі». У задач умолчание другое, поэтому «Усі» нужен свой знак в адресе. Значение `all` — решение этого PR. Параметр `filter` (условия редактора без сохранения) тикет не перечисляет; он добавлен по образцу сделок (тикет 12), иначе «Застосувати» в редакторе не пережил бы возврат на экран.
- Без него: у пользователя, выбравшего «Усі», адрес без параметров после возврата открыл бы снова «Я», а память браузера и адрес спорили бы.
- Требование: [Что сделать, пункты 1 и 4](../issues/18-tasks-list-filter-menu.md#что-сделать), [Выбор сохраняется](../spec.md#меню-фільтр-тикеты-07-08-19-18-23)
- Риски и пробелы test-ов: функции разбора адреса и памяти браузера скопированы с `list-selection.ts` (там они привязаны к `FilterEntity` без задач, а файл в этой волне правит соседний тикет). Если правила разбора у сделок поменяются, здесь их надо поменять так же.

## 5. Адрес и экран: кто кого меняет

Code: `apps/web/src/routes/tasks/tasks-page.tsx:296-322` · key lines: 302, 305, 313, 314, 321
```tsx
  // biome-ignore lint/correctness/useExhaustiveDependencies: реакция только на смену адреса
  useEffect(() => {
    if (!onSearchChange) return
    if (written.current === null) {
      written.current = searchKey
      // Выбор из памяти браузера — в адрес, чтобы «назад» и закладка вернули его же.
      if (!hasTasksSearch(search)) writeSearch(menu)
      return
    }
    if (searchKey === written.current) return
    if (!hasTasksSearch(search)) {
      writeSearch(menu)
      return
    }
    written.current = searchKey
    const next = tasksMenuFromSearch(search)
    if (JSON.stringify(tasksSearchOf(next)) === JSON.stringify(tasksSearchOf(menu))) return
    setMenu(next)
    setQuickKey((n) => n + 1)
    setSelected(new Set())
  }, [searchKey])

  function writeSearch(next: ListMenuState) {
    const params = tasksSearchOf(next)
    written.current = JSON.stringify(params)
    onSearchChange?.(params)
  }
```
- Что делает: экран помнит адрес, который записал сам. При открытии без параметров выбор из памяти браузера сразу пишется в адрес. Если адрес сменился снаружи (пункт «Задачі» меню без параметров) — экран пишет туда текущий выбор. Ссылка с другим выбором открывает его. Запись идёт через `navigate({ replace: true })` маршрута (`router.tsx`), без новой записи истории. Окно задачи открывается поверх экрана и выбор не трогает.
- Почему здесь: тикет требует выбор в адресе и восстановление после открытия задачи и возврата (пункт 4, Done when 3). Схема — та же, что у списка сделок (`deals-list-page.tsx`, тикет 08).
- Без него: «назад» с другого экрана и закладка открывали бы умолчание «Я», а не последний выбор.
- Требование: [Done when, пункт 3](../issues/18-tasks-list-filter-menu.md#done-when)
- Риски и пробелы test-ов: тест `tasks-route.test.tsx` проверяет «назад» и адрес без параметров на настоящем дереве маршрутов; смену проекта он не проверяет (экран пересоздаётся по `key={current.id}`).

## 6. Режим задач в строке условия и редакторе

Code: `apps/web/src/components/filter-menu/condition-row.tsx:105-110` · key lines: 107, 108, 109
```tsx
function groupOf(entity: ConditionEntity, field: string): Group {
  const prefix = field.includes('.') ? (field.split('.')[0] ?? field) : null
  if (prefix === null) return field === 'product' ? 'product' : OWN_GROUP[entity]
  const people = entity === 'contacts' || entity === 'organizations'
  return prefix === 'contact' && people ? 'person' : (prefix as Group)
}
```
- Что делает: строка условия, редактор и «Додати умову» принимают сущность `tasks` (тип `ConditionEntity` вместо `FilterEntity`). Поля задачи — группа «Задача», затем «Угода», «Контакт», «Організація» (`GROUPS.tasks`). Поле `contact.*` у задач — группа «Контакт», а не «Людина», как у контактов и организаций. Подписи своих полей задачи — из `filters:fields.task`, тех же, что у условий по задачам сделки; добавлены «Зайнятість», «Угода», «Організація», «Контакт» и значения `busy`. Варианты значений — `taskFilterOptions` (`filter-options.ts`): типы задач, люди, воронки и этапы для `deal.*`.
- Почему здесь: тикет называет `components/filter-menu/**`, `filter-editor.tsx` и `filter-options.ts` и группы «Угода», «Контакт», «Організація» (пункт 2).
- Без него: редактор не собрал бы условие по сделке задачи, а `parseFilter('tasks', …)` нечего было бы проверить.
- Требование: [Что сделать, пункт 2](../issues/18-tasks-list-filter-menu.md#что-сделать), [Done when, пункт 2](../issues/18-tasks-list-filter-menu.md#done-when)
- Риски и пробелы test-ов: поля-ссылки задачи (`deal`, `organization`, `contact` — id) в редакторе вводятся текстом: справочника сделок и людей экран не загружает, как и списки контактов для своих связанных полей.

## 7. «Обране» задач — люди из «Власники» задач

Code: `apps/web/src/components/filter-menu/filter-menu-api.ts:118-125` · key lines: 123
```ts
    setFavorite: async (projectId, target, favorite, type) => {
      const path = FAVORITE_PATH[target.kind](target.id)
      await request(
        projectId,
        favorite ? 'PUT' : 'DELETE',
        target.kind === 'user' && type === 'tasks' ? `${path}${query(type)}` : path,
      )
    },
```
- Что делает: звёздочка человека в меню задач идёт с `?type=tasks`: API берёт людей «Обране» задач из «Власники» задач. У остальных меню запрос прежний.
- Почему здесь: необязательный `?type` у `PUT /v1/filter-favorites/users/:id` добавил тикет 17 (его Code story, шаг 7).
- Без него: API проверял бы человека по «Власники» сделок и мог отказать тому, кого видно только в задачах.
- Требование: [Что сделать, пункт 1](../issues/18-tasks-list-filter-menu.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет путь подставного клиента; настоящий запрос к API в тестах web не идёт.

## 8. Что сознательно не меняли

- Календарь задач (`routes/tasks/calendar/**`) — по тикету; он по-прежнему шлёт `owners`, поэтому поле `owners` в `TasksScreenQuery` осталось (необязательным), как и переводы `screen.owner*`.
- Тесты тикета 07 (`components/filter-menu/*.test.*`) и списков сделок не менялись. Изменён только подставной клиент меню: путь звёздочки человека для `tasks`.
- `list-selection.ts` не правился: файл — в зоне соседнего тикета волны.

## 9. Как проверено

- `pnpm vitest run --maxWorkers=1 apps/web/src/routes/tasks` — exit 0, 42 passed (доработка 1); `pnpm vitest run apps/web/src/routes/tasks apps/web/src/routes/contacts apps/web/src/routes/organizations` — exit 0, 79 passed (первый раунд).
- `pnpm vitest run --maxWorkers=1 apps/web/src/components/filter-menu apps/web/src/routes/deals/list apps/web/src/i18n/i18n.test.ts` — exit 0, 179 passed. Параллельный прогон тех же файлов при нагрузке машины (load average 17–22) дал 9 падений по таймауту 5 и 15 с; по одному воркеру — зелёный.
- gate fast — exit 0, `[gate] green (fast)` (lint и typecheck).
- Восемь мутантов — все красные: умолчание «Я» → «Усі»; `filterId` не уходит в запрос; `filter=` не уходит; адрес не пишется; память браузера не пишется; звёздочка без `type`; `contact.*` у задач — «Людина»; «Усі» без `owner=all`. Доработка 1 — ещё три, все красные: `done` всегда явно; `done=false` не шлётся никогда; `done=all` не шлётся с `filter_id`.

## Проверить себя

1. Почему у экрана задач «Усі» пишется в адрес как `owner=all`, а у списка сделок — нет?
   - Ответ: у задач умолчание — «Я», а адрес без параметров значит «последний выбор из памяти, иначе умолчание». Без явного знака «Усі» не отличить от «ничего не выбрано».
   - Строки: `apps/web/src/routes/tasks/tasks-selection.ts:93`, `apps/web/src/routes/tasks/tasks-selection.ts:112`
2. Как команда из меню доходит до API, если у `GET /v1/tasks` нет параметра `team`?
   - Ответ: условием `owner in_team <команда>` в `filter=`: `listScope` переводит выбор команды в это условие, экран кладёт дерево в `filter`.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:241`, `apps/web/src/routes/tasks/tasks-page.tsx:247`
3. Что покажет сохранённый фильтр «Задача виконана = так» без галочки «Показати виконані» и почему?
   - Ответ: выполненные задачи: с `filter_id` и без галочки экран не шлёт `done`, а у API с `filter_id` умолчания «только открытые» нет.
   - Строки: `apps/web/src/routes/tasks/tasks-screen-api.ts:107-108`

## 10. Что нашёл review и что осталось

> VERIFIED; debt: [low] со снятой «Показати виконані» сохранённый фильтр без условия по выполнению показывает и выполненные задачи (так требует .scratch/crm-filters/spec.md:186), интерфейс этого не объясняет
> Noted: [low] .scratch/crm-filters/issues/18-tasks-list-filter-menu.md, «Done when» п. 6 — evidence ci-check допишет land
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 127285
> Не проверено: полные pnpm test и pnpm e2e — только CI (зелёный); скриншоты не переснимались, доработка вид не меняет.

Code: `.scratch/crm-filters/spec.md:186-186` · key lines: 186

```md
- **Выполненные задачи** в `/v1/tasks` (тикет 17; решение владельца 2026-12-04): без `filter_id` умолчание прежнее — `done=false`, только открытые. С `filter_id` умолчания нет: сохранённый фильтр работает как сохранён, фильтр по выполненным задачам находит их без `done`. Явный `done=…` того, кто спрашивает, применяется и с `filter_id`.
```
