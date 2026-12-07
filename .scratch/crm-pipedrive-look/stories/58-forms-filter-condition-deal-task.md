# Code story — crm-pipedrive-look 58: Формы: поля «Нової угоди» и «Додати задачу» на одной сетке

Kind: pr · Epic: crm-pipedrive-look · Ticket: 58 · PR: - · Language: ru

## 1. Что было не так

Проверка вёрстки 2026-12-06 (п. 14 отчёта) нашла разнобой в двух формах. В «Новій угоді» кнопка «Новий контакт» стоит по центру отдельной строкой. Подпись «Організація» сдвинута на 2 px. Поиск меток ниже остальных полей (34 против 38 px), список меток не помещается в окно. В «Додати задачу» подписи двойные («Початок» / «Дата початку»), поля пяти разных ширин, подписи разного стиля, значки типов переносятся рядами 14 + 8. Условие фильтра (п. 1 тикета) перенесено в тикет 65 и здесь не трогается.
- Требование: [Что сделать](../issues/58-forms-filter-condition-deal-task.md#что-сделать)

## 2. Метки «Нової угоди» — закрытый выбор с чипами

Code: `apps/web/src/components/deal-labels/label-picker.tsx:211-245` · key lines: 211, 225, 226, 234
```tsx
  if (!can(permissions, 'deals', 'create') || !labels.data) return picker
  const chosen = labelsOf(value, labels.data)

  const close = () => {
    setOpen(false)
    control.current?.focus()
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape из любого поля списка закрывает его, как у меню
    <div
      ref={root}
      className="deal-label-select"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented) return
        event.preventDefault()
        close()
      }}
    >
      <button
        ref={control}
        type="button"
        className="ui-select deal-label-select__control"
        aria-labelledby={`${labelledBy} ${valueId}`}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        {/* Имя — подпись поля и видимый текст чипов (WCAG 2.5.3 «подпись в имени»): чипы
            разделены пробелом, чтобы названия в имени не слиплись. */}
        <span id={valueId} className="deal-label-select__value">
          {chosen.length === 0 ? (
            <span className="deal-label-select__empty">{t('picker.none')}</span>
```
- Что делает: новый `LabelSelect` — поле формы с классом `ui-select` (та же высота, рамка и стрелка, что у выпадающих списков окна), внутри — чипы выбранных меток. Щелчок открывает под полем панель `ui-popup` с прежним `LabelPicker` в режиме «до создания сделки» (поиск и флажки). Escape закрывает только список и отменяется, чтобы окно вокруг не закрылось: `ui/dialog.tsx` пропускает отменённый Escape. Без права «угоди: створювати» и пока справочник не загружен — прежний `LabelPicker` (чипы для чтения, индикатор, сообщение).
- Почему здесь: тикет, пункт 2: «„Мітки“ — закрытый выбор с чипами выбранных (мультиселект), список открывается выпадающим (`LabelPicker` тикета 01, режим „до создания сделки“ тикета 22)». Файл назван в разделе «Where in code». Имя кнопки — подпись поля и текст чипов: проверка axe в браузере (`label-content-name-mismatch`) требует, чтобы видимый текст входил в имя.
- Без него: поиск меток высотой 34 px и список всех меток прямо в форме, который не помещается в окно.
- Требование: [Что сделать](../issues/58-forms-filter-condition-deal-task.md#что-сделать), пункт 2; [Done when](../issues/58-forms-filter-condition-deal-task.md#done-when), п. 1
- Риски и пробелы test-ов: панель открывается вниз и удлиняет прокрутку тела окна, а не всплывает поверх (как подсказки `Combobox` в том же окне). Что поле ровно 36 px с чипами, в happy-dom не проверить: замерено Playwright-скриптом на стенде.

## 3. «Новий контакт» — справа в строке подписи «Контакт»

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:435-455` · key lines: 438, 441, 446, 453
```tsx
    // Видимая подпись — в строке с «Новий контакт»; доступное имя поля — подпись самого поиска
    // (скрытая), поэтому видимая скрыта от читалки и не звучит дважды.
    contactBlock = (
      <div className="ui-field">
        <LabelRow
          label={
            <span className="ui-field__label" aria-hidden="true">
              {t('newDeal.contactSearch')}
            </span>
          }
          action={
            <Button variant="quiet" size="sm" onClick={() => setIsNewContact(true)}>
              {t('newDeal.newContact')}
            </Button>
          }
        />
        <Combobox
          label={t('newDeal.contactSearch')}
          hideLabel
          value={search}
          onValueChange={(value) => {
```
- Что делает: поле «Контакт» — одно `ui-field`: строка подписи с кнопкой «Новий контакт» справа, под ней поиск. У `Combobox` нет параметра `id`, поэтому видимая подпись скрыта от читалки, а имя поля даёт скрытая подпись самого поиска. В режиме нового контакта кнопка «Вибрати наявний контакт» так же стоит в строке подписи «Ім'я» (там `<label htmlFor>`). В `new-deal-dialog.css` у кнопки в строке подписи нет вертикальных отступов, на сенсорном экране лишняя высота уходит в отрицательные поля — строка подписи той же высоты, что у остальных полей. Группа «Організація» осталась `fieldset` (так требует Biome), её `legend` без своих отступов; поле даты получило `height: var(--control-h)`.
- Почему здесь: тикет, пункт 2: «„Новий контакт“ — справа в строке подписи „Контакт“; все поля 38 px, шаг между полями одинаковый». Файл окна назван в разделе «Where in code»; файла стилей окна там нет — `new-deal-dialog.css` новый, рядом с окном.
- Без него: отдельная строка с кнопкой по центру ломает шаг между полями.
- Требование: [Что сделать](../issues/58-forms-filter-condition-deal-task.md#что-сделать), пункт 2; [Done when](../issues/58-forms-filter-condition-deal-task.md#done-when), пп. 1 и 3
- Риски и пробелы test-ов: тест проверяет, что кнопка в строке подписи и открывает поля нового контакта, а создание уходит с `contact`. Ровный шаг (80 px на 1440, 88 px на 390) замерен на стенде, тестом не закреплён.

## 4. Тип задачи — ряд чипов с «▾», выбор одного типа

Code: `apps/web/src/components/task-type-chips/task-type-chips.tsx:106-118` · key lines: 109, 110, 111, 116
```tsx
  const shown = visibleChipCount(types.length, size.width, size.all)
  let visible = types.slice(0, shown)
  // Выбранный тип ряда одного типа не прячется в «▾»: он встаёт на место последнего чипа.
  const chosenHidden =
    single && shown > 0 ? types.slice(shown).find((type) => value.includes(type.id)) : undefined
  if (chosenHidden) visible = [...visible.slice(0, -1), chosenHidden]
  const hidden = types.filter((type) => !visible.includes(type))
  const hiddenSelected = hidden.filter((type) => value.includes(type.id)).length

  const toggle = (id: string) => {
    if (single) onChange([id])
    else onChange(value.includes(id) ? value.filter((item) => item !== id) : [...value, id])
  }
```
- Что делает: `TaskTypeChips` (ряд тикета 35 на экране «Задачі») получает режим `single`: без «Усі», щелчок выбирает тип, а не переключает. Выбранный тип, который не поместился, встаёт последним чипом ряда. Видимая подпись ряда — `legend` с `legendClassName`. Без «Усі» нет и зазора перед первым чипом: `visibleChipCount` вычитает его только при ненулевой ширине «Усі». Escape в списке «▾» теперь отменяется — в окне задачи он закрывает только список. Форма задачи берёт этот ряд вместо своих кнопок-значков.
- Почему здесь: тикет, пункт 3: «типы одним рядом и „▾“ с остальными (как чипы тикета 35)»; раздел «Where in code» называет `task-type-chips/**` для этого случая.
- Без него: 22 значка переносятся рядами 14 + 8.
- Требование: [Что сделать](../issues/58-forms-filter-condition-deal-task.md#что-сделать), пункт 3
- Риски и пробелы test-ов: при узкой колонке формы (вкладка «Задача» карточки сделки) видно меньше 14 типов. Сценарий e2e `crm-tasks-acceptance` нажимает «Звонок 📞» (10-й тип) во вкладке: на стенде при 1280 px он виден, на 390 px в окне видно 9 типов.

## 5. Время одной строкой [дата][час] – [час][дата]

Code: `apps/web/src/components/task-form/task-form.tsx:261-299` · key lines: 262, 267, 274, 282
```tsx
        <fieldset className="task-form__group">
          <legend className="task-form__label">{t('form.time')}</legend>
          <div className="task-form__time">
            <div className="task-form__time-pair">
              <Input
                type="date"
                aria-label={t('form.startDate')}
                required
                value={draft.startDate}
                onChange={(event) => update(withStartDate(draft, event.target.value))}
              />
              <Input
                type="time"
                aria-label={t('form.startTime')}
                value={draft.startTime}
                onChange={(event) => update(withStartTime(draft, event.target.value))}
              />
            </div>
            <span className="task-form__time-dash" aria-hidden="true">
              –
            </span>
            <div className="task-form__time-pair task-form__time-pair--end">
              <Input
                type="time"
                aria-label={t('form.endTime')}
                disabled={draft.startTime === ''}
                value={draft.endTime}
                onChange={(event) => set('endTime', event.target.value)}
              />
              <Input
                type="date"
                aria-label={t('form.endDate')}
                min={draft.startDate}
                value={draft.endDate}
                onChange={(event) => set('endDate', event.target.value)}
              />
            </div>
          </div>
        </fieldset>
```
- Что делает: одна видимая подпись «Час» над строкой из четырёх полей; у полей — только доступные имена («Дата початку», «Час початку», «Час закінчення», «Дата закінчення»), прежние ключи `form.start` и `form.end` убраны. «Тривалість» переехала в ряд к «Важливість» и «Показувати як» — три поля `task-form__narrow` по 160 px. Все поля формы без `size="sm"`, подписи полей и групп — 13 px, полужирные (`task-form.css`). На экране уже 480 px пары встают друг под другом, тире скрыто.
- Почему здесь: тикет, пункт 3: «время одной строкой [дата][час] – [час][дата], как §5.3; „Важливість“ и „Зайнятість“ по 160 px; все подписи одного стиля — 13 px полужирные, без дублей». Куда девать «Тривалість», тикет не говорит: она в ряду узких полей, потому что в строку времени шириной около 550 px пятое поле не помещается.
- Без него: подписи «Початок» и «Дата початку» над одними и теми же полями, поля пяти ширин.
- Требование: [Что сделать](../issues/58-forms-filter-condition-deal-task.md#что-сделать), пункт 3; [Done when](../issues/58-forms-filter-condition-deal-task.md#done-when), п. 2
- Риски и пробелы test-ов: прежние тесты и сценарии e2e находят поля по подписи («Дата початку») — `aria-label` для них то же самое. Ширины 160 px проверены классом и замером на стенде, не раскладкой в happy-dom.

## 6. Что сознательно не меняли

- Подписи окна «Нова угода» остались общими `ui-field__label` (14 px): «13 px полужирные» тикет требует только для формы задачи.
- Колонку дня справа в форме задачи (`DayColumn`) не трогали. Её сетка часов прокручивается без фокуса — axe в браузере пишет `scrollable-region-focusable`; файла нет в разделе «Where in code».
- Подпись «Показувати як» не переименована в «Зайнятість»: тикет говорит о ширине поля, не о тексте.

## 7. Как проверено

- `pnpm vitest run src/routes/deals/new-deal-dialog.test.tsx src/components/deal-labels/label-picker.test.tsx` — exit 0, 29 тестов.
- `pnpm vitest run src/components/task-form/task-form.test.tsx src/components/task-type-chips/task-type-chips.test.tsx` — exit 0, 38 тестов.
- `pnpm vitest run src/i18n/i18n.test.ts` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: без режима `single` в `toggle`, без подмены скрытого выбранного типа, прежний расчёт зазора, без отмены Escape в «▾» и в выборе меток, перевёрнутая проверка щелчка вне, без ветки «только чтение», переставленные имена полей времени — все восемь валят тесты.
- Playwright-скрипт на стенде `e2e/support/stack.ts`: обе формы в светлой и тёмной теме на 1440 и 390 px. Поля «Нової угоди» — 36 px (44 px на сенсорном экране) с шагом 80 / 88 px, подписи на одной вертикали. Поля формы задачи — 36 px, подписи 13 px / 600. Axe окна «Нова угода» (закрытый, открытый список меток, с чипами) — без нарушений; у формы задачи — одно, `scrollable-region-focusable` колонки дня.

## Проверить себя

1. Почему Escape в списке меток не закрывает всё окно «Нова угода»?
   - Ответ: обработчик выбора отменяет событие (`preventDefault`), а окно закрывается только по неотменённому Escape.
   - Строки: `apps/web/src/components/deal-labels/label-picker.tsx:224-228`
2. Пользователь выбрал в форме задачи тип из «▾». Где он теперь виден и почему?
   - Ответ: последним чипом ряда, на месте последнего видимого: в режиме одного типа выбранный тип не прячется в «▾».
   - Строки: `apps/web/src/components/task-type-chips/task-type-chips.tsx:109-111`
3. Откуда у поля «Контакт» доступное имя, если видимая подпись скрыта от читалки?
   - Ответ: из скрытой подписи самого поиска (`Combobox` с `hideLabel`); видимая — только для глаз, чтобы имя не звучало дважды.
   - Строки: `apps/web/src/routes/deals/new-deal-dialog.tsx:438-455`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/web/src/components/deal-labels/label-picker.tsx:258 — открытый список меток уходит под нижнюю панель окна «Нова угода» на 1440×900, пятая метка видна только после прокрутки; исправление — scrollIntoView({block:'nearest'}) у панели; [low] apps/web/src/components/task-form/task-form.css:26 — подписи формы задачи 13px/600 по тикету, подписи «Нової угоди» 14px/500 по дизайн-системе (ui.css:143): стиль подписей двух форм разный — решает владелец
> Noted: [low] apps/web/src/components/task-form/task-form.css:104 — на 390 px «Важливість» и «Показувати як» по 169 px, время в две строки — адаптация узкого экрана; высота полей 36 px, а не 38 из тикета — токен --control-h дизайн-системы (tokens.css:263); new-deal-dialog.css вне «Where in code» — заменяет импорт чужого record-card.css; axe формы задачи: scrollable-region-focusable на .day-column__grid из day-column.tsx — файл не тронут, нарушение было до PR
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 91002
> Не проверил: axe формы задачи на сборке main; быстрое добавление и календарь задач в браузере.

Code: `apps/web/src/components/deal-labels/label-picker.tsx:258-258` · key lines: 258

```tsx
          {picker}
```

Code: `apps/web/src/components/task-form/task-form.css:26-26` · key lines: 26

```css
.task-form__label,
```

Code: `apps/web/src/components/task-form/task-form.css:104-104` · key lines: 104

```css
@media (max-width: 480px) {
```
