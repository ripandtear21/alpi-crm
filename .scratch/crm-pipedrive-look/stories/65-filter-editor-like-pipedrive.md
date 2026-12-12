# Code story — crm-pipedrive-look 65: Редактор фильтра — окно как в Pipedrive: блоки «ВСЕ» и «ЛЮБОЕ», имя и видимость в том же окне

Kind: pr · Epic: crm-pipedrive-look · Ticket: 65 · PR: - · Language: ru

## 1. Что было не так

Редактор фильтра был правой боковой панелью. В ней были «Збіг: усі умови (І)», кнопки «Додати умову / Додати групу», строка «Поле / Умова» и ссылка «Прибрати умову». Имя и видимость задавались в отдельной форме сохранения. Владелец 2026-12-07 попросил сделать редактор как в Pipedrive. Это окно по центру с двумя постоянными блоками «ВСЕ» и «ЛЮБОЕ». Строка условия — «объект, поле, оператор, корзина». Имя, видимость и флажок столбцов — в том же окне. Модель фильтра и сервер при этом не меняются.
- Требование: [Что сделать](../issues/65-filter-editor-like-pipedrive.md#что-сделать)

## 2. Дерево фильтра ↔ два блока

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:92-125` · key lines: 99, 100, 101, 102, 113, 114, 116, 117, 124
```tsx

/**
 * Дерево фильтра → блоки окна без потерь смысла; null — дерево в два блока не укладывается
 * (группа внутри группы, несколько `or`): окно показывает его только для чтения. `or` наверху из
 * одних условий — тот же блок «ЛЮБОЕ», вложенное `and` из одних условий — часть «ВСЕ» (решение
 * оркестратора волны по тикету 65: так открываются фильтры старого редактора со связкой «АБО»).
 */
export function toBlocks(filter: FilterGroup): FilterBlocks | null {
  const { op, items } = groupParts(filter)
  if (op === 'or') {
    const any = plainConditions(items)
    return any ? { all: [], any } : null
  }
  const all: FilterCondition[] = []
  let any: FilterCondition[] | null = null
  for (const item of items) {
    if (!isFilterGroup(item)) {
      all.push(item)
      continue
    }
    const group = groupParts(item)
    const conditions = plainConditions(group.items)
    if (!conditions) return null
    if (group.op === 'and') all.push(...conditions)
    else if (any === null) any = conditions
    else return null
  }
  return { all, any: any ?? [] }
}

/** Блоки окна → дерево фильтра `{ and: [...all, { or: any }] }`; пустой «ЛЮБОЕ» — без `or`. */
export function fromBlocks({ all, any }: FilterBlocks): FilterGroup {
  return { and: any.length > 0 ? [...all, { or: any }] : [...all] }
}
```
- Что делает: `toBlocks` раскладывает сохранённое дерево по блокам. Простые условия верхнего `and` и условия вложенного `and` уходят во «ВСЕ». Первая группа `or` из простых условий становится «ЛЮБОЕ». `or` на верхнем уровне из одних условий — тоже «ЛЮБОЕ». Группа внутри группы или второй `or` дают `null`. `fromBlocks` собирает дерево обратно: `{ and: [...ВСЕ, { or: [...ЛЮБОЕ] }] }`, а пустой «ЛЮБОЕ» — без `or`.
- Почему здесь: файл назван в «Where in code». Форма дерева задана п. 6 тикета: модель не меняется, сервер и `packages/shared/src/filters` не трогаются. Что верхний `or` и вложенный `and` из одних условий открываются блоками — решение оркестратора волны (записано в «Результате» тикета): так открываются фильтры старого редактора со связкой «АБО».
- Без него: окно не смогло бы открыть сохранённый фильтр в блоках. Или записало бы дерево другой формы, чем ждёт сервер и `parseFilter`.
- Требование: [Что сделать, п. 6](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: тесты редактора проверяют дерево `{and:[c1,{or:[c2]}]}` из двух блоков и открытие фильтра с группой в группе только для чтения. Мутанты «`fromBlocks` без `or`» и «вложенная группа не даёт `null`» ломают тесты. Отдельного теста на два `or` подряд нет: этот случай идёт той же веткой `return null`.

## 3. Только чтение: чужой фильтр и фильтр с группами

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:232-236` · key lines: 233, 235, 236
```tsx
  // Права: без `canEdit` условия, «Зберегти» и «Видалити» недоступны, копия — можно.
  const locked = saved !== null && !saved.canEdit
  // Дерево не укладывается в два блока: только просмотр, сохранить нельзя ни так, ни копией.
  const grouped = blocks === null
  const readOnly = locked || grouped
```
- Что делает: `locked` — сохранённый фильтр, который пользователь менять не может. У него недоступны условия, «Зберегти» и «Видалити», а копия разрешена. `grouped` — дерево, которое `toBlocks` не разложил. Окно показывает его деревом только для чтения с пояснением `editor.grouped`, а «Зберегти» и «Зберегти як новий» недоступны.
- Почему здесь: п. 6 тикета требует открывать такой фильтр только для чтения и с недоступной «Зберегти як новий». Права — поле `canEdit` сохранённого фильтра; почему копия чужого фильтра разрешена — не записано.
- Без него: окно разложило бы чужой фильтр для правки. Сохранение сгруппированного фильтра из блоков потеряло бы его группы.
- Требование: [Что сделать, п. 6](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: мутант `grouped = false` ломает тесты. Вид дерева только для чтения проверен тестом по тексту пояснения и отсутствию кнопок, но не по стилям.

## 4. Сохранение из окна: имя, видимость, столбцы

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:309-325` · key lines: 311, 312, 314, 316, 323, 325
```tsx
  async function save(target: string | null) {
    if (grouped) return
    const trimmed = name.trim()
    setNameError(trimmed === '' ? t('save.nameRequired') : null)
    const tree = conditions()
    if (trimmed === '' || !tree) return
    // Копия фильтра проекта у неадминистратора: «Увесь проєкт» ему недоступен — копия личная.
    const allowed = target !== null || ['personal', ...visibilities].includes(visibility)
    setFailed(null)
    setBusy(true)
    try {
      await onSave({
        id: target,
        name: trimmed,
        visibility: allowed ? visibility : 'personal',
        conditions: tree,
        ...columnsOf(target),
```
- Что делает: «Зберегти» (`target` — id открытого фильтра) и «Зберегти як новий» (`target` — `null`) идут одной функцией. Пустое имя даёт подсказку `save.nameRequired`, и запроса нет. Если у копии видимость, которую пользователь выбирать не вправе, копия сохраняется личной. Столбцы уходят по флажку, как в прежней форме сохранения.
- Почему здесь: п. 4 тикета переносит имя, видимость и флажок столбцов в окно, отдельная форма сохранения больше не нужна. Почему копия чужого фильтра проекта становится личной — не записано.
- Без него: «Зберегти як новий» могла бы перезаписать исходный фильтр, а пустое имя ушло бы на сервер.
- Требование: [Что сделать, п. 4](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: тесты `filter-columns.test.tsx` проходят на окне. Тест «Зберегти як новий» проверяет, что ушёл только POST и исходный фильтр не изменён. Ошибку сохранения показывает строка «Не вдалося зберегти фільтр.»; повтор запроса не проверен.

## 5. Низ окна

Code: `apps/web/src/routes/deals/list/filter-editor.tsx:405-445` · key lines: 407, 425, 430, 435, 438
```tsx
  const footer = (
    <>
      {saved && onDelete && saved.canEdit && (
        <Button
          variant="danger"
          className="ui-dialog__foot-start"
          onClick={() => setConfirming(true)}
        >
          {t('editor.delete')}
        </Button>
      )}
      {preview && (
        <Button
          variant="secondary"
          disabled={shown.kind === 'loading'}
          onClick={() => void showPreview()}
        >
          {t('editor.preview')}
        </Button>
      )}
      {saved && (
        <Button variant="secondary" disabled={grouped || busy} onClick={() => void save(null)}>
          {t('editor.saveAsNew')}
        </Button>
      )}
      {!readOnly && (
        <Button variant="secondary" onClick={apply}>
          {t('editor.apply')}
        </Button>
      )}
      {!locked && (
        <Button
          variant="primary"
          disabled={grouped || busy}
          onClick={() => void save(saved?.id ?? null)}
        >
          {t('editor.save')}
        </Button>
      )}
    </>
  )
```
- Что делает: слева красная «Видалити» — только у сохранённого фильтра с правом изменения, с подтверждением. Справа «Попередній перегляд», «Зберегти як новий» (только у сохранённого), «Застосувати» и главная «Зберегти».
- Почему здесь: п. 5 тикета задаёт состав и порядок кнопок. «Застосувати» осталась второй кнопкой рядом с «Зберегти» — решение оркестратора: на ней стоят сценарии e2e `applyFilter`.
- Без него: у нового фильтра были бы «Видалити» и «Зберегти як новий», которых п. 5 у него не допускает.
- Требование: [Что сделать, п. 5](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: мутанты «"Зберегти як новий" у нового фильтра» и «"Видалити" у нового фильтра» ломают тесты. Цвет кнопок проверен только снимками стенда: главная кнопка — фирменный цвет приложения, а не зелёный цвет Pipedrive.

## 6. Строка условия: объект, поле, оператор, корзина

Code: `apps/web/src/components/filter-menu/condition-row.tsx:869-933` · key lines: 872, 873, 880, 882, 889, 895, 903, 916, 921, 932
```tsx
  return (
    <fieldset className="filter-condition">
      <legend className="visually-hidden">{fieldLabel(condition.field)}</legend>
      <div className="filter-condition__line">
        <Field label={t('editor.object')} className="filter-condition__object">
          <span className="filter-condition__object-icon">
            <ObjectIcon object={object} />
          </span>
          <Select
            size="sm"
            disabled={readOnly}
            value={object}
            onChange={(event) => chooseObject(event.target.value as ConditionObject)}
          >
            {objectsOf(entity).map((of) => (
              <option key={of} value={of}>
                {t(`groups.${of}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('editor.field')} className="filter-condition__field">
          <Select
            size="sm"
            disabled={readOnly}
            value={condition.field}
            onChange={(event) => edit({ field: event.target.value })}
          >
            {!known && <option value={condition.field}>{fieldLabel(condition.field, true)}</option>}
            {system.map(option)}
            {customKeys.length > 0 && (
              <optgroup label={t('groups.custom')}>{customKeys.map(option)}</optgroup>
            )}
          </Select>
        </Field>
        <Field label={t('editor.operator')} className="filter-condition__op">
          <Select
            size="sm"
            disabled={readOnly}
            value={condition.op}
            onChange={(event) => edit({ op: event.target.value as FilterOperator })}
          >
            {operatorsFor(entity, condition.field, customFields).map((op) => (
              <option key={op} value={op}>
                {opLabel(op)}
              </option>
            ))}
          </Select>
        </Field>
        {!readOnly && (
          <Button
            size="sm"
            variant="quiet"
            icon
            className="filter-condition__remove"
            aria-label={t('editor.remove')}
            title={t('editor.remove')}
            onClick={onRemove}
          >
            <TrashIcon />
          </Button>
        )}
      </div>
      {control && <div className="filter-condition__value condition-values">{control}</div>}
    </fieldset>
```
- Что делает: первая строка — выбор объекта с иконкой (только объекты сущности фильтра), поле (только поля выбранного объекта, дополнительные — группой «Додаткові поля»), оператор и кнопка-корзина с именем «Видалити умову». Значение — отдельной строкой ниже.
- Почему здесь: файл назван в «Where in code», раскладку задаёт п. 3 тикета.
- Без него: строка осталась бы прежней «Поле / Умова» со ссылкой «Прибрати умову».
- Требование: [Что сделать, п. 3](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: тест строки проверяет, что объект, поле, оператор и корзина лежат в `.filter-condition__line`, а значение — ниже. Одинаковую высоту выборов (32 px) и рамку измерил только Playwright-скрипт на стенде. Тёмная рамка на старом снимке `05b` — это `:hover` выбора из `ui.css`, а не потерянный фокус.

## 7. Несколько значений — чипы с ×

Code: `apps/web/src/components/filter-menu/record-picker.tsx:50-89` · key lines: 54, 67, 70, 75, 80, 81
```tsx
/**
 * Чипы выбранных значений условия (тикет crm-pipedrive-look/65): у каждого × «Прибрати «…»»;
 * общие у записей (RecordPicker) и списков строки условия. Только чтение — без ×.
 */
export function ValueChips({
  items,
  label,
  disabled,
  onRemove,
}: {
  items: readonly ValueChip[]
  /** Имя группы чипов для чтения с экрана. */
  label: string
  disabled: boolean
  onRemove: (value: string) => void
}): ReactNode {
  const { t } = useTranslation('filters')
  if (items.length === 0) return null
  return (
    // biome-ignore lint/a11y/useSemanticElements: группа выбранных значений, не поле формы
    <div className="value-chips" role="group" aria-label={label}>
      {items.map((item) => (
        <Badge key={item.value} className="value-chips__chip">
          {item.label}
          {!disabled && (
            <Button
              size="sm"
              variant="quiet"
              icon
              className="value-chips__remove"
              aria-label={t('record.remove', { name: item.label })}
              onClick={() => onRemove(item.value)}
            >
              ×
            </Button>
          )}
        </Badge>
      ))}
    </div>
  )
```
- Что делает: выбранные значения списка или записей показываются чипами в группе «Вибрані значення». У каждого чипа кнопка × с именем «Прибрати «…»». В режиме только для чтения кнопок нет.
- Почему здесь: п. 3 тикета называет `record-picker.tsx` и чипы значений с ×. Один компонент служит и выбору записей (`RecordPicker`), и спискам строки условия.
- Без него: несколько значений списка выбирались бы в `<select multiple>`, как раньше.
- Требование: [Что сделать, п. 3](../issues/65-filter-editor-like-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: мутант «× не убирает чип» ломает тест строки условия. Тест `record-picker.test.tsx` проверяет чипы нескольких записей.

## 8. Что сознательно не меняли

- Модель фильтра, `packages/shared/src/filters` и `apps/api` не менялись: окно пишет то же дерево.
- Подпись оператора «одне з» и выбор «Мітки» флажками остались как были — решение оркестратора.
- Тесты соседних экранов поменяли только имя окна, выбор объекта перед полем и чтение чипов вместо `<select multiple>`; их проверки не ослаблены.

## 9. Как проверено

- `pnpm vitest run` из `apps/web` по `src/components/filter-menu/`, `src/routes/deals/list/`, `src/routes/deals/kanban-page.test.tsx`, `src/routes/tasks/`, `src/router.test.tsx`, `src/i18n/i18n.test.ts` — exit 0, 31 файл, 516 тестов.
- `pnpm lint`, `pnpm typecheck` — exit 0; `gate fast` — exit 0.
- Шесть мутантов правил тикета — каждый ломает тесты.
- Playwright-скрипт на стенде `e2e/support/stack-process.ts`: окно нового фильтра и сохранённого (два условия во «ВСЕ», одно в «ЛЮБОЕ»), светлая и тёмная тема, 1440 и 390 px. axe-core в окне — 0 нарушений, фокус внутри окна, выборы строки 32 px.
- e2e `crm-filters-acceptance.spec.ts` (новый шаг 7) локально не запускался: e2e идёт в CI.

## Проверить себя

1. Почему сохранённый фильтр с группой внутри группы нельзя даже «Зберегти як новий»?
   - Ответ: окно умеет записать только дерево из двух блоков. Копия из блоков потеряла бы группы, поэтому при `blocks === null` сохранение закрыто совсем, а дерево показывается только для чтения.
   - Строки: `apps/web/src/routes/deals/list/filter-editor.tsx:232-236`
2. Что окно записывает, если блок «ЛЮБОЕ» пуст?
   - Ответ: `{ and: [...ВСЕ] }` без пустого `or`: так требует п. 6 тикета, и дерево такого фильтра то же, что у прежнего редактора без группы «АБО».
   - Строки: `apps/web/src/routes/deals/list/filter-editor.tsx:122-125`
3. Какой видимостью сохранится копия фильтра проекта у пользователя, которому «Загальний фільтр» недоступен?
   - Ответ: личной: `allowed` ложно, и вместо выбранной видимости уходит `personal`.
   - Строки: `apps/web/src/routes/deals/list/filter-editor.tsx:314-323`

## 10. Что нашёл review и что осталось

> VERIFIED
> Consider: apps/web/src/locales/uk/filters.json:100-101 [low] — «Назва фільтра» и «Видимість» без двоеточия, в п. 4 тикета с двоеточием; правка копеечная, но спорная по виду — в долг тикета.
> Noted: пункты «Done when» про e2e и pnpm verify без строки evidence ci-check pass [low] — добавляются при закрытии по зелёному ci-ok на 62d0e535; apps/web/src/locales/uk/lists.json:100-102 [low] — старые ключи addGroup/remove/removeGroup вне диффа, проверить, используются ли.
> Dismissed: «нет файла отчёта исполнителя» [high] — файл записал оркестратор после старта проверяющего; после его появления проверяющий досверил отчёт и снял находку (agreed by the verifier).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 183 thousand
> could not verify: полные pnpm test и pnpm e2e локально не запускались по правилу владельца — их покрывает CI (ci-ok зелёный на 62d0e535).

Code: `apps/web/src/locales/uk/filters.json:100-101` · key lines: 100

```json
    "name": "Назва фільтра",
    "visibility": "Видимість",
```

Code: `apps/web/src/locales/uk/lists.json:100-102` · key lines: 100

```json
    "addGroup": "Додати групу",
    "remove": "Прибрати умову",
    "removeGroup": "Прибрати групу",
```
