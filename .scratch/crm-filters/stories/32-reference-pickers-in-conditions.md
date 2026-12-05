# Code story — crm-filters 32: Выбор из справочника вместо поля для ID в условиях «Тип задачі», «Організація», «Товар» и других полях-ссылках

Kind: pr · Epic: crm-filters · Ticket: 32 · PR: - · Language: ru

## 1. Что было не так

Владелец на ручной приёмке не смог собрать условие «Задача: тип = Передзвонити»: в редакторах фильтров сделок и контактов поля «Тип задачі», «Організація», «Товар» были пустым текстовым полем для id, а сохранённый фильтр показывал голый id. Строка условия показывает список, только если для поля есть варианты; экраны сделок, канбана, контактов и организаций не передавали товары и типы задач, а для записей (организация, контакт, сделка) справочника не было вовсе.
- Требование: [Что сделать](../issues/32-reference-pickers-in-conditions.md#что-сделать)

## 2. Поле-ссылка — список или поиск, но не текст

Code: `apps/web/src/components/filter-menu/condition-row.tsx:671-687` · key lines: 672, 673, 686
```tsx
    if (spec.type === 'id') {
      const kind = options[field] ? null : recordKindOf(field)
      if (kind) {
        return (
          <RecordPicker
            key={field}
            kind={kind}
            value={condition.value}
            multiple={isList(op)}
            disabled={readOnly}
            onChange={set}
          />
        )
      }
      // Справочник ещё не пришёл или недоступен по правам — пустой список, но не ввод id.
      return choiceControl(withUnknown(options[field] ?? []), isList(op))
    }
```
- Что делает: у поля `type: 'id'` есть справочник — список. Справочника нет, а поле ссылается на запись (последняя часть имени — `organization`, `contact`, `deal`) — поиск записи. Остальные поля-справочники без вариантов (товар без права на каталог, справочник ещё грузится) — пустой список. До текстового ввода поле `id` больше не доходит. `withUnknown` добавляет в список выбранные id, которых нет в справочнике, с подписью «запис недоступний».
- Почему здесь: тикет называет `condition-row.tsx` («выбор элемента значения для полей `id`»). Требование «без текстового ввода ID» — п. 3 тикета.
- Без него: любое поле `id` без вариантов снова падает в текстовое поле.
- Требование: [Что сделать](../issues/32-reference-pickers-in-conditions.md#что-сделать), п. 2, 3; [Done when](../issues/32-reference-pickers-in-conditions.md#done-when), п. 2
- Риски и пробелы test-ов: пока справочник грузится, сохранённое значение на миг показано как «запис недоступний». Перебор всех полей `id` четырёх сущностей с каждым оператором — `record-picker.test.tsx`, со справочниками и без.

## 3. Названия выбранных записей и «запис недоступний»

Code: `apps/web/src/components/filter-menu/record-picker.tsx:70-92` · key lines: 70, 78, 85
```tsx
  const unknownKey = ids.filter((id) => !labels.has(id)).join(',')
  useEffect(() => {
    if (unknownKey === '') return
    const wanted = unknownKey.split(',')
    let stale = false
    void Promise.all(
      wanted.map((id) =>
        lookup
          ? lookup.api.recordLabel(lookup.projectId, kind, id).catch(() => null)
          : Promise.resolve(null),
      ),
    ).then((names) => {
      if (stale) return
      setLabels((current) => {
        const next = new Map(current)
        for (const [index, id] of wanted.entries()) next.set(id, names[index] ?? null)
        return next
      })
    })
    return () => {
      stale = true
    }
  }, [lookup, kind, unknownKey])
```
- Что делает: для каждого выбранного id, чьё название ещё неизвестно, запрашивает запись по id. Ответ null или отказ — записи нет, и чип показывает «запис недоступний». Записи, выбранные из подсказок, получают название сразу, без запроса.
- Почему здесь: тикет просит новый `record-picker.tsx` (поиск записи) и показ сохранённого id названием записи.
- Без него: при просмотре сохранённого фильтра в поле был бы виден id, как на приёмке.
- Требование: [Что сделать](../issues/32-reference-pickers-in-conditions.md#что-сделать), п. 2; [Done when](../issues/32-reference-pickers-in-conditions.md#done-when), п. 3
- Риски и пробелы test-ов: сетевой сбой (не 404 и не 403) тоже показан как «запис недоступний», повторного запроса нет. Тест с отказом API — в `record-picker.test.tsx`.

## 4. Запись по id: 404 и 403 — «записи нет»

Code: `apps/web/src/components/filter-menu/filter-menu-api.ts:216-233` · key lines: 221, 226, 228
```ts
    recordLabel: async (projectId, kind, id) => {
      try {
        const record = await json<{ name?: string; title?: string; firstName?: string }>(
          projectId,
          'GET',
          `/${RECORD_PATH[kind]}/${encodeURIComponent(id)}`,
        )
        if (kind === 'contact') {
          return fullName(record as { firstName: string; lastName: string | null })
        }
        return (kind === 'deal' ? record.title : record.name) ?? null
      } catch (error) {
        if (error instanceof FilterMenuApiError && (error.status === 404 || error.status === 403)) {
          return null
        }
        throw error
      }
    },
```
- Что делает: читает организацию, контакт или сделку через существующие `GET /v1/organizations|contacts|deals/{id}` и возвращает название; удалённая, слитая или чужая по охвату запись — null. Рядом в том же клиенте — `products` (`GET /v1/products`), `taskTypes` (`GET /v1/task-types?archived=true`), `lostReasons` (`GET /v1/lost-reasons`) и `searchRecords` (`GET /v1/search?q=`, группа нужного вида).
- Почему здесь: тикет называет `filter-menu-api.ts` («товары, типы задач, поиск, запись по id»).
- Без него: пикеру не по чему показать название сохранённой записи.
- Требование: [Что сделать](../issues/32-reference-pickers-in-conditions.md#что-сделать), п. 1, 2
- Риски и пробелы test-ов: настоящий HTTP этих запросов тестами не покрыт — тесты идут через `fakeFilterMenuApi`. Новых маршрутов API тикет не добавляет.

## 5. Экраны передают товары, типы задач и причины проигрыша

Code: `apps/web/src/routes/deals/list/filter-options.ts:47-72` · key lines: 48, 54, 59, 64, 70
```ts
export function useConditionDirectories(
  menu: Pick<FilterMenuApi, 'products' | 'taskTypes' | 'lostReasons'>,
  projectId: string,
): Required<Pick<DealFilterDirectories, 'products' | 'taskTypes' | 'lostReasons'>> {
  const key = (name: string) => projectQueryKey(projectId, 'filter-directories', name)
  const products = useQuery({
    queryKey: key('products'),
    queryFn: () => menu.products(projectId),
    retry: false,
  })
  const taskTypes = useQuery({
    queryKey: key('task-types'),
    queryFn: () => menu.taskTypes(projectId),
    retry: false,
  })
  const lostReasons = useQuery({
    queryKey: key('lost-reasons'),
    queryFn: () => menu.lostReasons(projectId),
    retry: false,
  })
  return {
    products: products.data ?? [],
    taskTypes: taskTypes.data ?? [],
    lostReasons: lostReasonItems(lostReasons.data ?? []),
  }
}
```
- Что делает: один хук грузит три справочника через клиент меню «Фільтр» — на списке сделок, канбане, контактах, организациях и (товары и причины проигрыша) на экране задач; у экрана задач свои типы задач. `dealFilterOptions` кладёт причины в `lostReason`, `relatedFilterOptions` — в `deal.lostReason`, `taskFilterOptions` — ещё и товар сделки задачи в `deal.product`.
- Почему здесь: тикет называет `filter-options.ts` (справочники, причины проигрыша) и строки `dealFilterOptions` экранов. Причины проигрыша на канбане, у контактов и организаций — п. 3 тикета.
- Без него: «Тип задачі» и «Товар» у контактов и организаций — пустой список; причина проигрыша на канбане и «Угода: Товар», «Угода: Причина програшу» в фильтре задач — тоже (это нашла проверка первого раунда).
- Требование: [Что сделать](../issues/32-reference-pickers-in-conditions.md#что-сделать), п. 1, 3
- Риски и пробелы test-ов: архивные товары и типы задач тоже в списке: по ним ищут старые записи, и так уже работает фильтр задач. Отдельной пометки «в архиве» у варианта нет.

## 6. Экран отдаёт поиск записей строке условия

Code: `apps/web/src/routes/deals/list/deals-list-page.tsx:381-392` · key lines: 381, 385, 392
```tsx
  const directories = useConditionDirectories(api.menu, projectId)
  const options = {
    ...dealFilterOptions(pipelines.data ?? [], owners.data ?? [], {
      teams: teams.data ?? [],
      ...directories,
    }),
    ...nextTask.options,
  }

  return (
    // Поиск записи у условий-ссылок «Організація», «Контакт» (тикет crm-filters/32).
    <RecordLookupProvider api={api.menu} projectId={projectId}>
```
- Что делает: экран кладёт клиент меню «Фільтр» и проект в контекст `RecordLookupProvider`; строка условия глубоко в меню, быстрых условиях и редакторе берёт поиск оттуда. Так же обёрнуты канбан, контакты, организации и — одной обёрткой у быстрых условий и редактора — экран задач.
- Почему здесь: тикет называет экраны сделок, канбана, контактов и организаций. Экран задач `tasks-page.tsx` добавлен в список файлов тикета с разрешения оркестратора после слияния crm-pipedrive-look/35. Почему контекст, а не новый проп через `filter-editor.tsx`, `quick-conditions.tsx` и `list-view.tsx`: эти файлы не в списке тикета, а `list-view.tsx` правит соседний тикет crm-filters/36.
- Без него: поиск без провайдера ничего не находит — подсказок нет, выбрать запись нельзя.
- Требование: [Where in code](../issues/32-reference-pickers-in-conditions.md#where-in-code)
- Риски и пробелы test-ов: новый экран со строкой условия должен сам обернуть её в провайдер; без него поиск молча пуст. Страничные тесты всех пяти экранов — `reference-conditions.test.tsx` и `tasks-record-conditions.test.tsx`.

## 7. Что сознательно не меняли

- API: поиск и чтение записи по id уже есть (`/v1/search`, `/v1/organizations|contacts|deals/{id}`); новых маршрутов нет.
- `filter-editor.tsx`, `quick-conditions.tsx`, `list-view.tsx` и `filter-menu.css` не тронуты: поиск приходит контекстом, чипы выбранных записей — существующие `Badge` и `Combobox`.

## 8. Как проверено

- `pnpm vitest run apps/web/src/components/filter-menu/record-picker.test.tsx` — exit 0 (16 тестов, перебор полей `id` четырёх сущностей).
- `pnpm vitest run apps/web/src/routes/deals/list/reference-conditions.test.tsx apps/web/src/routes/tasks/tasks-record-conditions.test.tsx` — exit 0.
- `pnpm vitest run apps/web/src/routes/deals/list/filter-options.test.ts` — exit 0.
- Тесты затронутых модулей: `filter-editor.test.tsx`, `quick-conditions.test.tsx`, `filter-menu.test.tsx`, `lists.test.tsx`, `kanban-page.test.tsx`, `contacts-list-page.test.tsx`, `organizations-list-page.test.tsx`, `tasks-page.test.tsx`, `tasks-route.test.tsx` — exit 0.
- `gate fast` — exit 0, `[gate] green`. Шесть мутантов правил тикета красные.
- Доработка после проверки: `pnpm vitest run apps/web/src/routes/tasks/tasks-record-conditions.test.tsx apps/web/src/components/filter-menu/record-picker.test.tsx apps/web/src/routes/deals/list/filter-options.test.ts` — exit 0; мутанты «без products», «без lostReasons» на экране задач и «выбранные записи над полем поиска» — красные.

## Проверить себя

1. Почему «Організація» у контактов — поиск, а «Угода: Воронка» у тех же контактов — список, хотя обе — поля `type: 'id'`?
   - Ответ: у `deal.pipeline` есть варианты в `options`, и строка берёт список; у `organization` вариантов нет, а последняя часть имени — вид записи, поэтому строка рисует поиск.
   - Строки: `apps/web/src/components/filter-menu/condition-row.tsx:671-673`
2. Что увидит пользователь, если товар из сохранённого фильтра удалили из каталога?
   - Ответ: в списке «Товар» этот id останется выбранным, с подписью «запис недоступний»: `withUnknown` добавляет его к справочнику.
   - Строки: `apps/web/src/components/filter-menu/condition-row.tsx:686`
3. Почему 403 при чтении записи — не ошибка, а «записи нет»?
   - Ответ: запись вне охвата роли пользователь видеть не вправе; для фильтра это то же, что удалённая запись — показать «запис недоступний», а не падать.
   - Строки: `apps/web/src/components/filter-menu/filter-menu-api.ts:228-230`

## 9. Что нашёл review и что осталось

> REJECTED (671b42b)
>
> - `apps/web/src/routes/tasks/tasks-page.tsx:291-294` [med]: экран задач передаёт в `taskFilterOptions` только команды и типы задач. Товаров и причин проигрыша нет, поэтому «Угода: Товар» и «Угода: Причина програшу» в фильтре задач — пустой список (раньше можно было вписать id, теперь условие не собрать), а сохранённый фильтр с таким условием показывает «запис недоступний». Юнит-тесты передают товары сами и дыру не ловят. Исправление: `useConditionDirectories(api, projectId)` в tasks-page, `products` и `lostReasons` в `taskFilterOptions`; тест экрана задач.
> - `apps/web/src/components/filter-menu/record-picker.tsx:142-176` [low]: чипы выбранных записей стоят над подписью «Значення», будто относятся к оператору (deals-saved-names-*.png). Вывести после поля поиска.
> - `condition-row.tsx:686` [low, вопрос]: мигание «запис недоступний» при холодной загрузке с условием в адресе — на стенде не воспроизведено.
>
> Блокер владельца на стенде снят: в фильтре сделок «Тип задачі» — список из 22 типов, «Передзвонити» сохраняет id; текстовых полей в строке условия 0; «Контакт: Організація» по «Виг» находит «ТОВ Вигадана»; сохранённый фильтр показывает названия. API сверен: task-types archived=true, products с правом, /v1/search с охватом роли. Скриншоты — /tmp/claude-502/verify-f32/screens/. gate fast EXIT=0; vitest 26/26; мутант condition-row.tsx:671 красный.

Code: `apps/web/src/routes/tasks/tasks-page.tsx:291-294` · key lines: 291

```tsx
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const access = useQuery({
```

Code: `apps/web/src/components/filter-menu/record-picker.tsx:142-176` · key lines: 142

```tsx
      {/* Сначала поле поиска с подписью «Значення», под ним — выбранные записи. */}
      {!disabled && (
        <Combobox
          label={t('editor.value')}
          value={query}
          onValueChange={setQuery}
          options={hits}
          onSelect={(option) => choose({ id: option.id, label: option.label })}
          placeholder={t(multiple || ids.length === 0 ? 'record.search' : 'record.replace')}
          emptyText={emptyText}
        />
      )}
      {ids.length > 0 && (
        // biome-ignore lint/a11y/useSemanticElements: группа выбранных записей, не поле формы
        <div className="condition-values" role="group" aria-label={t('record.chosen')}>
          {ids.map((id) => {
            const name = nameOf(id)
            return (
              <Badge key={id}>
                {name}
                {!disabled && (
                  <Button
                    size="sm"
                    variant="quiet"
                    icon
                    aria-label={t('record.remove', { name })}
                    onClick={() => remove(id)}
                  >
                    ×
                  </Button>
                )}
              </Badge>
            )
          })}
        </div>
```
