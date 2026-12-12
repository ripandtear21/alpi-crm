# Code story — crm-pipedrive-look 67: Выбор чипов типов задач — общий для списка и календаря задач

Kind: pr · Epic: crm-pipedrive-look · Ticket: 67 · PR: - · Language: ru

## 1. Что было не так

Список задач и календарь задач хранили выбранные чипы типов каждый в своём состоянии страницы (`useState<string[]>([])`). Менеджер выбирал «Дзвінок» и «Зустріч» в списке, переходил в календарь, и там выбор был сброшен. Пункт 12 приёмки владельцем требует: «в календаре — те же чипы». Приёмочный тест 12а нашёл дефект и стоял в `test.fixme`.
- Требование: [Что сделать](../issues/67-task-type-chips-shared.md#что-сделать)

## 2. Где хранится выбор: память браузера за пользователем и проектом

Code: `apps/web/src/components/task-type-chips/task-type-choice.ts:37-56` · key lines: 40, 42, 43, 52, 53
```ts
/** Выбор из памяти браузера; нет, испорчен или память недоступна — пусто («Усі»). */
export function storedTaskTypes(userId: string, projectId: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(stored)) return []
    return stored.filter((id): id is string => typeof id === 'string')
  } catch {
    return []
  }
}

/** Запомнить выбор; память недоступна — выбор действует до перезагрузки. */
export function storeTaskTypes(userId: string, projectId: string, types: readonly string[]) {
  try {
    window.localStorage.setItem(storageKey(userId, projectId), JSON.stringify(types))
  } catch {
    // Не запомнили — выбор остаётся на экране до перехода или перезагрузки.
  }
}
```
- Что делает: читает и пишет выбранные типы в `localStorage` под ключом `alpi.tasks.typeChips.<userId>.<projectId>`. Нет записи, испорченный JSON, не массив — «Усі» (пусто). Не строки в массиве отбрасываются. Запись в недоступную память (квота, приватный режим) молча пропускается.
- Почему здесь: тикет оставил выбор места хранения исполнителю: адрес, общее состояние клиента или настройка вида на сервере. Выбрана память браузера, как у выбора меню «Фільтр» экрана задач (`apps/web/src/routes/tasks/tasks-selection.ts`). Только адрес не годится: переход через пункт меню «Задачі» идёт без параметров, и выбор терялся бы. Настройка вида на сервере (`/v1/view-settings/columns/<список>`, тикет crm-pipedrive-look/14) сделана только для колонок; для чипов пришлось бы менять `apps/api`, а бриф просит обойтись клиентом, если можно. Ранняя проверка тикета приняла хранение в `localStorage`. Файл лежит рядом с компонентом чипов: тикет называет `apps/web/src/components/task-type-chips/**`.
- Без него: выбор живёт только в состоянии одного экрана и пропадает при переходе и перезагрузке.
- Требование: [Что сделать, п. 1](../issues/67-task-type-chips-shared.md#что-сделать)
- Риски и пробелы test-ов: выбор не уходит на другой компьютер и в другой браузер. Две открытые вкладки не синхронизируются: подписки на событие `storage` нет, выбор одной вкладки виден в другой после перехода или перезагрузки. Тикет этого не требует, решение записано в комментарии файла. Мутант «не массив принимается» выживает: у не-массива нет `.filter`, исключение ловит тот же `catch`, и результат — тоже пусто.

## 3. Хук: один выбор, смена проекта, типы не из справочника

Code: `apps/web/src/components/task-type-chips/task-type-choice.ts:63-87` · key lines: 72, 73, 74, 77, 78, 82, 83
```ts
export function useTaskTypeChoice(
  userId: string,
  projectId: string,
  known?: readonly KnownTaskType[],
): TaskTypeChoice {
  const key = storageKey(userId, projectId)
  const [state, setState] = useState(() => ({ key, types: storedTaskTypes(userId, projectId) }))
  // Другой пользователь или проект без нового экрана — выбор из памяти для них.
  let current = state
  if (state.key !== key) {
    current = { key, types: storedTaskTypes(userId, projectId) }
    setState(current)
  }

  const types = known
    ? current.types.filter((id) => known.some((type) => type.id === id))
    : current.types

  const choose = (next: string[]) => {
    setState({ key, types: next })
    storeTaskTypes(userId, projectId, next)
  }

  return { types, choose }
}
```
- Что делает: при открытии экрана берёт выбор из памяти. `choose` меняет выбор на экране и сразу пишет его в память, так что следующий экран (или перезагрузка) видит тот же выбор. Сменились пользователь или проект без нового экрана — выбор перечитывается для них. Когда справочник типов загружен (`known`), из выбора выпадают типы, которых в нём нет (удалённые).
- Почему здесь: архивные типы из выбора не отбрасываются. Экраны берут справочник с архивными (`/task-types?archived=true`) и показывают архивный тип чипом, поэтому его выбор виден, а не скрыт. Если бы `known` содержал только активные типы, щелчок по архивному чипу ничего бы не менял: выбор тут же отбрасывался бы.
- Без него: каждый экран снова держит свой выбор. Без фильтра по `known` удалённый тип оставался бы в запросе: список пуст, ни один чип не нажат, «Усі» тоже не нажата.
- Требование: [Что сделать, п. 1](../issues/67-task-type-chips-shared.md#что-сделать)
- Риски и пробелы test-ов: пока справочник не загружен, первый запрос экрана может уйти с удалённым типом. После загрузки запрос повторяется без него.

## 4. Оба экрана — на хук

Code: `apps/web/src/routes/tasks/tasks-page.tsx:296-302` · key lines: 301
```tsx
  const taskTypes = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
  })
  // Чипы типов — один выбор на список и календарь (тикет crm-pipedrive-look/67).
  const { types, choose: chooseTypes } = useTaskTypeChoice(userId, projectId, taskTypes.data)
  const query: TasksScreenQuery = {
```
- Что делает: вместо `useState` список задач берёт `types` и `chooseTypes` из хука. Запрос справочника типов поднят выше запроса списка: хуку нужен справочник, а запросу — выбор. Календарь (`tasks-calendar-page.tsx:159-164`) сделан так же.
- Почему здесь: оба файла названы в тикете, их строки с `useState<string[]>([])` — источник дефекта.
- Без него: хук есть, но экраны его не используют.
- Требование: [Что сделать, п. 1](../issues/67-task-type-chips-shared.md#что-сделать)
- Риски и пробелы test-ов: экранный тест `apps/web/src/routes/tasks/task-type-chips-shared.test.tsx` рисует экраны по очереди, каждый с новым кэшем запросов. Это модель перехода и перезагрузки, а не настоящий роутер; настоящий переход и перезагрузку проверяет тест 12а.

## 5. Тест 12а приёмки без `test.fixme`

Code: `e2e/crm-pipedrive-look-acceptance.spec.ts:666-690` · key lines: 671, 672, 673, 674, 675, 687, 688, 689
```ts
    // Выбор чипов — один на список и календарь и запоминается (тикет crm-pipedrive-look/67): тест 12
    // в этой же вкладке оставил два чипа выбранными, поэтому сначала «Усі».
    test('12а. Выбор чипов в списке — тот же в календаре и после перезагрузки', async () => {
      await manager.goto('/p/alpi/tasks')
      await expect(chipsOf(manager).first()).toBeVisible()
      const all = manager
        .getByRole('group', { name: 'Типи задач' })
        .getByRole('button', { name: 'Усі', exact: true })
      await all.click()
      await expect(all).toHaveAttribute('aria-pressed', 'true')
      expect(await chipNames(manager, true)).toEqual([])
      const picked = (await chipNames(manager)).slice(0, 2)
      await pressChips(manager, picked)
      await manager
        .getByRole('navigation', { name: 'Вигляд' })
        .getByRole('link', { name: 'Календар' })
        .click()
      await expect(manager).toHaveURL(/\/tasks\/calendar/)
      await expect(chipsOf(manager).first()).toBeVisible()
      await expect.poll(() => chipNames(manager, true)).toEqual(picked)

      await manager.reload()
      await expect(chipsOf(manager).first()).toBeVisible()
      await expect.poll(() => chipNames(manager, true)).toEqual(picked)
    })
```
- Что делает: сбрасывает выбор кнопкой «Усі», выбирает два первых чипа в списке, переходит в календарь ссылкой «Календар» и проверяет те же нажатые чипы. Потом перезагружает календарь и проверяет ещё раз.
- Почему здесь: тесты 12 и 12а идут в одной вкладке (`describe.serial`). Тест 12 нажимает те же два чипа, и теперь выбор запоминается. Без сброса `pressChips` снял бы их снова: чип — переключатель. Правку сверх снятия `test.fixme` разрешила ранняя проверка, она дописана в «Where in code» тикета.
- Без него: тест 12а остаётся в `test.fixme` или падает на повторном нажатии.
- Требование: [Что сделать, п. 2](../issues/67-task-type-chips-shared.md#что-сделать)
- Риски и пробелы test-ов: проверка после перезагрузки добавлена к исходному тесту: пункт 1 тикета требует, чтобы выбор держался и при перезагрузке.

## 6. Что сознательно не меняли

- Сервер (`apps/api`) не трогали: новой настройки вида нет.
- Синхронизацию между открытыми вкладками не делали: тикет её не требует.
- Выбор меню «Фільтр» и ответственных календаря остались как были: тикет только о чипах типов.

## 7. Как проверено

- `pnpm vitest run apps/web/src/components/task-type-chips apps/web/src/routes/tasks` — exit 0, 125 тестов. До реализации новые тесты были красными (коммит ранней проверки).
- `pnpm lint` — exit 0, `pnpm typecheck` — exit 0, `gate fast` — exit 0.
- `pnpm --filter @alpi/web build` и `pnpm exec playwright test --project crm-pipedrive-look` — exit 0, 13 тестов, 12а среди них.
- Девять мутантов на хуке и экранах; восемь ломают тесты, выжил один эквивалентный («не массив принимается», шаг 2).

## Проверить себя

1. Почему выбор не хранится только в адресе страницы?
   - Ответ: переход через пункт меню «Задачі» идёт без параметров адреса, выбор бы терялся. Память браузера за пользователем и проектом видна обоим экранам при любом переходе и после перезагрузки.
   - Строки: `apps/web/src/components/task-type-chips/task-type-choice.ts:37-56`
2. Почему архивный тип не отбрасывается из выбора, а удалённый — отбрасывается?
   - Ответ: архивный тип есть в справочнике экранов и показан чипом, его выбор виден. Удалённого нет в справочнике — его выбор был бы скрыт и давал бы пустой список.
   - Строки: `apps/web/src/components/task-type-chips/task-type-choice.ts:77-79`
3. Зачем тест 12а начинается с «Усі»?
   - Ответ: тест 12 в той же вкладке уже выбрал те же два чипа, и выбор теперь запоминается. Чип — переключатель: повторное нажатие сняло бы выбор.
   - Строки: `e2e/crm-pipedrive-look-acceptance.spec.ts:666-676`

## 8. Что нашёл review и что осталось

> VERIFIED
> Все утверждения отчёта исполнителя подтвердились: выбор чипов типов задач хранится в памяти браузера отдельно для пользователя и проекта (apps/web/src/components/task-type-chips/task-type-choice.ts:20,35), оба экрана на хуке (apps/web/src/routes/tasks/tasks-page.tsx:301, apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:164); довод про архивные типы верен (apps/web/src/components/task-form/tasks-api.ts:266); тест 12а прошёл в CI (e2e 3/3).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 46832
> Could not verify: полные pnpm test и pnpm e2e локально не запускались (правило владельца) — их покрывает зелёный CI; 9 мутантов исполнителя не пересчитаны, повторены два.

Code: `apps/web/src/components/task-type-chips/task-type-choice.ts:20-20` · key lines: 20

```ts
const STORAGE_KEY = 'alpi.tasks.typeChips'
```

Code: `apps/web/src/routes/tasks/tasks-page.tsx:301-301` · key lines: 301

```tsx
  const { types, choose: chooseTypes } = useTaskTypeChoice(userId, projectId, taskTypes.data)
```

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:164-164` · key lines: 164

```tsx
  const { types, choose: chooseTypes } = useTaskTypeChoice(userId, projectId, taskTypes.data)
```

Code: `apps/web/src/components/task-form/tasks-api.ts:266-266` · key lines: 266

```ts
    types: (projectId) => send(projectId, 'GET', '/task-types?archived=true'),
```
