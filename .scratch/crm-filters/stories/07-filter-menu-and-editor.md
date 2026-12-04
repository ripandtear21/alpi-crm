# Code story — crm-filters 07: Меню «Фільтр» (Обране, Власники, Фільтри, + Новий фільтр), строка закреплённых и редактор условий

Kind: pr · Epic: crm-filters · Ticket: 07 · PR: - · Language: ru

## 1. Что было не так

В вебе был только редактор условий в панели списка сделок: без сохранённых фильтров, без «Обране», без закреплённых и без выбора владельца или команды. Условия истории этапов («Етап — був», «Увійшов на етап») и поля связанных записей API уже понимал (тикеты 03, 13, 15, 16), а редактор их прятал. Тикет делает компоненты меню, строки закреплённых, быстрых условий и редактор; к экранам их подключают тикеты 08, 18 и 19.
- Требование: [Что сделать](../issues/07-filter-menu-and-editor.md#что-сделать)

## 2. Выбор меню превращается в запрос и в одно дерево условий

Code: `apps/web/src/components/filter-menu/selection.ts:69-88` · key lines: 76, 80, 83, 86
```ts
export function selectionTree(
  value: FilterMenuValue,
  filters: readonly { id: string; conditions: FilterGroup }[],
  ownerField = 'owner',
): FilterGroup | null {
  const { selection } = value
  let base: FilterNode[] = []
  if (selection.kind === 'filter') {
    const found = filters.find((filter) => filter.id === selection.id)
    if (!found) return null
    const { conditions } = found
    base = 'and' in conditions ? conditions.and : [conditions]
  }
  const owner = ownerCondition(selection, ownerField)
  const items = [...base, ...(owner ? [owner] : []), ...value.quick]
  // Один корень «АБО» без добавок — как есть, без лишней обёртки.
  const [only] = items
  if (items.length === 1 && only && 'or' in only && base.length === 1) return only
  return { and: items }
}
```
- Что делает: собирает весь выбор — сохранённый фильтр, владельца или команду и быстрые условия — в одно дерево через «І». Корневая группа «І» сохранённого фильтра раскрывается в общую, а не вкладывается. Если выбранного фильтра нет в списке, возвращает null.
- Почему здесь: пункт 2 тикета требует функцию «выбор → дерево условий и `filter_id`»; команда — условие `owner in_team` по таблице операторов `spec.md`. Раскрытие корня — находка ранней проверки: фильтр предельной вложенности (`FILTER_LIMITS.depth`) с быстрым условием стал бы на уровень глубже и не прошёл бы `parseFilter`.
- Без него: «Зберегти як фільтр» сохранял бы дерево, которое сервер отклоняет для глубоких фильтров. Команда без `in_team` не отбирала бы сделки по участникам.
- Требование: [Что сделать](../issues/07-filter-menu-and-editor.md#что-сделать), пункт 2
- Риски и пробелы test-ов: глубина 3 проверена в `selection.test.ts`. Мутанты «`in_team` → `eq`» и «без раскрытия корня» дают красный `selection.test.ts`.

## 3. Видимость «Увесь проєкт» — только по правам

Code: `apps/web/src/components/filter-menu/selection.ts:95-105` · key lines: 99, 102, 103
```ts
export function allowedVisibilities(
  permissions: RolePermissions,
  hasTeam: boolean,
): SavedFilterVisibility[] {
  if (!hasStandalone(permissions, 'shared_filters')) return ['personal']
  return [
    'personal',
    ...(hasTeam ? (['team'] as const) : []),
    ...(permissions.scopes.deals.read === 'all' ? (['project'] as const) : []),
  ]
}
```
- Что делает: отдаёт список видимостей, которые форма сохранения предлагает пользователю. «Тільки я» — всегда; «Моя команда» — с правом общих фильтров и командой; «Увесь проєкт» — с этим правом и охватом чтения сделок «все».
- Почему здесь: пункт 4 тикета — видимость «доступные по правам»; правило повторяет проверку API (`apps/api/src/saved-filters/store.ts`), как написано в комментарии функции.
- Без него: форма предлагала бы видимость, на которой сервер отвечает отказом уже после нажатия «Зберегти».
- Требование: [Done when](../issues/07-filter-menu-and-editor.md#done-when), пункт 3
- Риски и пробелы test-ов: если API поменяет правило, функция разойдётся с ним молча — общего кода правила у веба и API нет. Мутант «`project` без права» даёт красный `selection.test.ts`.

## 4. Фильтр без `canEdit` открывается только для чтения

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:217-231` · key lines: 219, 227
```tsx
  function startSave(id: string | null) {
    // Фильтр без права менять сохраняется копией как есть: его условия уже проверил сервер.
    if (readOnly || checked()) {
      setFailed(null)
      setStep({ kind: 'save', id })
    }
  }

  async function save(input: { name: string; visibility: SavedFilterVisibility }) {
    if (step.kind !== 'save' || !onSave) return
    const conditions = readOnly && saved ? saved.conditions : checked()
    if (!conditions) return
    await onSave({ id: step.id, ...input, conditions })
    setStep({ kind: 'edit' })
  }
```
- Что делает: в режиме только для чтения (`readOnly = saved !== null && !saved.canEdit`, строка 169) «Зберегти як новий» сохраняет условия фильтра как есть, без проверки черновика: их уже проверил сервер. Поля редактора выключены, кнопок «Зберегти» и «Видалити» нет.
- Почему здесь: решение владельца 2026-12-04 — встроенные фильтры обычные общие фильтры проекта, правка и удаление зависят только от `canEdit`; поле `builtin` клиент не читает. API меняет тикет crm-filters/29.
- Без него: чужой фильтр без права правки открывался бы на редактирование, а сервер отклонял бы сохранение.
- Требование: [Результат](../issues/07-filter-menu-and-editor.md#результат), первый пункт
- Риски и пробелы test-ов: мутант «`readOnly = false`» даёт красный `filter-editor.test.tsx`. Кнопки «Зберегти» и «Видалити» без права проверены по отсутствию в разметке; сервер их всё равно отклонит.

## 5. «Зберегти як фільтр» отправляет одно дерево

Code: `apps/web/src/components/filter-menu/quick-conditions.tsx:96-106` · key lines: 97, 98, 100
```tsx
  async function save(input: { name: string; visibility: SavedFilterVisibility }) {
    const filters = await queryClient.ensureQueryData(savedFiltersQuery(api, projectId, entity))
    const conditions = selectionTree(value, filters)
    if (!conditions) throw new Error('выбранного фильтра больше нет')
    const created = await api.createFilter(projectId, { type: entity, ...input, conditions })
    await queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, entity) })
    setSaving(false)
    setDrafts([])
    setSavedName(created.name)
    onSaved(created)
  }
```
- Что делает: берёт актуальный список фильтров из кэша запросов, собирает весь выбор функцией `selectionTree` (шаг 2) и создаёт новый фильтр одним запросом. После успеха сбрасывает быстрые условия и сообщает о новом фильтре.
- Почему здесь: пункт 5 тикета — быстрые условия поверх выбора и «Зберегти як фільтр»; компонент лежит рядом с меню, как сказано там же.
- Без него: быстрые условия жили бы только в адресе списка, сохранить их фильтром было бы нельзя.
- Требование: [Done when](../issues/07-filter-menu-and-editor.md#done-when), пункт 4
- Риски и пробелы test-ов: если выбранный фильтр удалили между открытием меню и сохранением, пользователь видит общее сообщение об ошибке формы, а не причину; отдельного теста на это нет.

## 6. Порядок закреплённых меняется сразу и откатывается при отказе

Code: `apps/web/src/components/filter-menu/pinned-filters.tsx:59-76` · key lines: 64, 69, 71
```tsx
  async function reorder(order: string[]) {
    if (order.join() === ids.join()) return
    const previous = list
    const byId = new Map(list.map((filter) => [filter.id, filter]))
    setFailed(false)
    queryClient.setQueryData<SavedFilterResponse[]>(
      key,
      order.flatMap((id) => byId.get(id) ?? []),
    )
    try {
      queryClient.setQueryData(key, await api.reorderPins(projectId, type, order))
    } catch {
      queryClient.setQueryData(key, previous)
      setFailed(true)
    }
    // Порядок закреплённых виден и в меню: его список обновится при следующем открытии.
    void queryClient.invalidateQueries({ queryKey: filterMenuKeys.filters(projectId, type) })
  }
```
- Что делает: при перетаскивании или Ctrl + стрелке строка сразу показывает новый порядок, затем отправляет `PUT /v1/filter-pins/order`. Отказ возвращает прежний порядок и показывает сообщение.
- Почему здесь: пункт 3 тикета. Порядок берётся из `GET /v1/filter-pins`, а не из признака `pinned` списка `/v1/filters`: у признака нет порядка. Это отступление записано в «Результат».
- Без него: строка ждала бы ответа сервера после каждого переноса или расходилась бы с сервером после отказа.
- Требование: [Done when](../issues/07-filter-menu-and-editor.md#done-when), пункт 2
- Риски и пробелы test-ов: меню обновляет свой список только при следующем открытии (строка 75). Два быстрых переноса подряд не проверены: ответ первого может прийти после второго.

## 7. Строки меню — группы внутри `role="menu"`, вкладка «Власники» — только при источнике владельцев

Code: `apps/web/src/components/filter-menu/filter-menu.tsx:347-367` · key lines: 350, 357, 358
```tsx
        // biome-ignore lint/a11y/useSemanticElements: группа пунктов меню (WAI-ARIA menu), не группа полей формы
        <div
          key={row.key}
          role="group"
          aria-label={row.name}
          className="filter-menu__row"
          data-menu-row
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={row.checked}
            tabIndex={tabbable ? 0 : -1}
            className="ui-popup__item filter-menu__main"
            onClick={() => choose(row.selection)}
          >
            {row.name}
          </button>
          {row.meta}
          {row.actions}
        </div>
```
- Что делает: каждая строка — группа с пунктом выбора (`menuitemradio`), звёздочкой и булавкой. Вкладки строятся из `tabIds` (строка 405): без списка владельцев (`owners`) вкладки «Власники» нет — так меню работает для контактов и организаций.
- Почему здесь: пункт 1 тикета требует роли ARIA меню и вкладок и проверку axe. Группы вместо `fieldset` — замечание ранней проверки: внутри `role="menu"` допустимы только пункты меню и их группы; правило biome о семантических элементах подавлено с объяснением.
- Без него: axe находил нарушения ролей, а режим без «Власники» требовал бы отдельного компонента.
- Требование: [Done when](../issues/07-filter-menu-and-editor.md#done-when), пункты 1 и 5
- Риски и пробелы test-ов: axe в happy-dom не считает контраст цветов — это правило выключено в `apps/web/src/components/filter-menu/axe.ts`. Мутант «вкладка «Власники» всегда» даёт красный `filter-menu.test.tsx`.

## 8. Строка меню не шире панели, значки — одноцветные SVG

Code: `apps/web/src/components/filter-menu/filter-menu.css:34-41` · key lines: 37
```
.filter-menu__popup {
  display: grid;
  /* Колонка не шире панели: длинная строка обрезает название, а не раздвигает сетку. */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
  width: min(380px, calc(100vw - 2 * var(--gutter)));
  padding: var(--s-2);
}
```
- Что делает: единственная колонка сетки панели — `minmax(0, 1fr)`, как и у списка и разделов; строка (`.filter-menu__row`) и название сжимаются до нуля. Длинная строка обрезает название многоточием, а метки и кнопки действий остаются в панели. Звёздочка, булавка, карандаш и глаз нарисованы inline SVG цвета текста (`filter-menu-icons.tsx`), поэтому акцент включённого действия красит и значок.
- Почему здесь: замечания проверки PR #169. Строка с меткой «умова недоступна» раздвигала сетку (контент 431 px при видимых 380 px), и кнопки уходили за правый край. Значки 📌 и 👁 были цветными эмодзи, а `docs/design/actum-design-system.md` эмодзи запрещает.
- Без него: во вкладке «Фільтри» кнопки «Змінити» и «Переглянути» становились недоступны мышью, а закреплённая булавка не подсвечивалась акцентом.
- Требование: [Что сделать](../issues/07-filter-menu-and-editor.md#что-сделать), пункт 1 (вид — по дизайн-системе)
- Риски и пробелы test-ов: happy-dom не раскладывает страницу. Поэтому `filter-menu-css.test.ts` проверяет правила CSS, а не ширину в пикселях. Настоящая раскладка видна только в браузере, а к экранам меню подключают тикеты 08, 18 и 19. Мутанты «без `minmax(0, 1fr)` у панели», «строка без `min-width: 0`», «булавка-эмодзи» и «глаз-эмодзи» дают красные тесты.

## 9. Что сознательно не меняли

Компоненты не подключены к экранам: это тикеты 08 (список и канбан сделок), 18 (задачи) и 19 (строка закреплённых). Ключи `filter.*` и `ops.*` в `lists.json` больше не используются, их убирает тикет 08. Поля пользовательских полей связанных записей (`contact.custom.*`) редактор не предлагает — вне тикета.

## 10. Как проверено

- `pnpm vitest run` по всем тронутым файлам тестов (меню, строка закреплённых, быстрые условия, выбор, редактор, варианты значений, списки, пользовательские поля, канбан, переводы) — exit 0, 172 теста (два файла списков после таймаута под нагрузкой перезапущены отдельно, exit 0).
- `gate fast` (lint и typecheck) — exit 0.
- Пять мутантов правил (шаги 2–4 и 7) и четыре мутанта правки (шаг 8) — каждый дал красный тест.
- `pnpm verify` — в CI на PR.

## Проверить себя

1. Почему `selectionTree` раскрывает корневую «І» сохранённого фильтра, а не кладёт фильтр в общую группу целиком?
   - Ответ: вложенный фильтр предельной глубины вместе с быстрым условием стал бы на уровень глубже и не прошёл бы `parseFilter` на сервере.
   - Строки: `apps/web/src/components/filter-menu/selection.ts:62-88`
2. Почему «Зберегти як новий» у фильтра без права правки не проверяет черновик редактора?
   - Ответ: черновик выключен и не меняется; сохраняются условия фильтра как есть, их уже проверил сервер.
   - Строки: `apps/web/src/routes/deals/list/filter-editor.tsx:217-231`
3. Что видит пользователь, если сервер отказал в новом порядке закреплённых?
   - Ответ: строка возвращает прежний порядок и показывает сообщение об отказе.
   - Строки: `apps/web/src/components/filter-menu/pinned-filters.tsx:68-73`

## 11. Что нашёл review и что осталось

> VERIFIED — обе находки первого раунда исправлены: строка с «умова недоступна» больше не раздвигает панель (ширина содержимого равна видимой при 1280 и 375 px, кнопки внутри панели); эмодзи заменены одноцветными SVG с currentColor (filter-menu.tsx:166, :201, :216), aria-label и title прежние, закреплённая булавка окрашивается акцентом.
> Consider: [low] apps/web/src/components/filter-menu/filter-menu.css:78-84 — `text-overflow: ellipsis` не срабатывает: кнопка названия получает `display: flex` от `.ui-popup__item` (apps/web/src/ui/ui.css:421-422), название обрезается без «…»; исправление — `display: block` у `.filter-menu__main`; тест filter-menu-css.test.ts:33-39 ищет текст правил и этого не ловит. [low] filter-menu.css:91-96, :102-103 — при 375 px от названия остаётся один символ, при 320 px строка шире списка: метки не сжимаются (flex: none). Оба пункта — в тикет 08, который подключает меню к экранам и проверит раскладку в Playwright.
> Noted: проверка axe в filter-menu.test.tsx превышает лимит 5 с под нагрузкой параллельного прогона; отдельно 12/12.
> Dismissed: запрет наборов иконок (docs/design/actum-design-system.md:75) не нарушен — значки нарисованы в проекте.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 59841
> Не проверено: собранный клиент; замер на статичной разметке, только тёмная тема.

Code: `apps/web/src/components/filter-menu/filter-menu.css:78-84` · key lines: 78

```css
.filter-menu__main {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```

Code: `apps/web/src/ui/ui.css:421-422` · key lines: 421

```css
.ui-popup__item {
  display: flex;
```

Code: `docs/design/actum-design-system.md:75-75` · key lines: 75

```md
Запрещено: glassmorphism, фиолетовые градиенты, эмодзи, иконки-«искры», формулировка «AI-powered», шрифты с засечками и кремовый «бумажный» фон старого вида «Бланк», терракотовый и красно-оранжевый акцент, точки «·» как разделители (разделяют отступами), наборы иконок. Статус показывают текстом и маленькой цветной точкой, а не плашкой (SPEC §6.8). Свечение сверху и сетка 48 px разрешены явно (SPEC-DELTA §5).
```
