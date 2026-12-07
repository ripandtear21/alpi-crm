# Code story — crm-pipedrive-look 15: Панель «Налаштування стовпців»: поиск, порядок перетаскиванием, вкладки «Угода / Контакт / Організація»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Колонки списков сделок, контактов и организаций выбирались в окне «Колонки списку», колонки экрана задач — в окне «Колонки». Это были сетки флажков без поиска и без «Скасувати». Порядок был зафиксирован: окно отдавало выбранные колонки в порядке списка всех колонок, а не в порядке выбора. Флажки читались зигзагом. В Pipedrive вместо такого окна есть боковая панель «Настройка столбцов»: поиск, видимые колонки с перетаскиванием, невидимые колонки по вкладкам типа записи.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать)

## 2. Черновик сохраняется сбросом, только если совпали и набор, и порядок

Code: `apps/web/src/components/column-panel/column-panel.tsx:160-174` · key lines: 163, 167, 170, 171
```tsx
          <Button
            variant="quiet"
            className="ui-dialog__foot-start"
            onClick={() => setDraft(standard)}
          >
            {t('columnPanel.defaults')}
          </Button>
          <Button onClick={onClose}>{t('columnPanel.cancel')}</Button>
          <Button
            variant="primary"
            disabled={draft.length === 0}
            onClick={() => onSave(isStandard ? null : draft)}
          >
            {t('columnPanel.save')}
          </Button>
```
- Что делает: панель меняет только свой черновик `draft`. «Стовпці за замовчуванням» кладёт в черновик колонки по умолчанию. «Скасувати» просто закрывает панель: таблица и сервер ничего не получают. «Зберегти» отдаёт экрану `null`, если черновик совпал с колонками по умолчанию (`isStandard`, строки 108-110 сравнивают по позициям), иначе — сам черновик по порядку. Без видимых колонок «Зберегти» недоступна.
- Почему здесь: подвал окна прилипает к низу, кнопки переданы в `footer` боковой панели (тикет 49, п. 5 «Что сделать»). `null` для набора по умолчанию — решение этого PR: экран зовёт `stored.choose(null)` механизма тикета 14, и на сервере хранится сброс, а не копия набора по умолчанию. Сравнение по позициям вместо сравнения наборов потребовала ранняя проверка тестов.
- Без него: при сравнении только наборов перестановка колонок по умолчанию сохранилась бы как сброс и пропала бы.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 1 и 5
- Риски и пробелы test-ов: тесты `column-panel.test.tsx` проверяют `onSave(null)` после «Стовпці за замовчуванням» и `onSave(['stage', 'title'])` после перестановки того же набора. Прилипание подвала к низу видно только на скриншотах.

## 3. Порядок с клавиатуры: кнопки и Alt + стрелки, новое место объявляется

Code: `apps/web/src/components/column-panel/column-panel.tsx:112-129` · key lines: 113, 115, 123, 126
```tsx
  function reorder(next: string[], key: string, control?: Control) {
    if (next === draft) return
    setDraft(next)
    setAnnouncement(
      t('columnPanel.moved', {
        column: label(key),
        position: next.indexOf(key) + 1,
        total: next.length,
      }),
    )
    if (control) setFocusAfter({ key, control })
  }

  function onCheckKey(event: KeyboardEvent<HTMLInputElement>, key: string) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    reorder(moveColumn(draft, key, event.key === 'ArrowUp' ? -1 : 1), key, 'check')
  }
```
- Что делает: любая перестановка (кнопки «Перемістити «X» вище / нижче», Alt + ↑ / ↓ на флажке, перетаскивание) идёт через `reorder`. Она ставит новый черновик и пишет в live-область (`role="status"`) ««X»: позиція N з M». После перестановки с клавиатуры фокус возвращается на тот же элемент колонки (эффект в строках 81-96). Стрелки без Alt порядок не меняют. `moveColumn` возвращает тот же массив на краю списка, и тогда `reorder` ничего не делает.
- Почему здесь: тикет требует менять порядок с клавиатуры (кнопки или стрелки с модификатором) и объявлять его live-областью.
- Без него: порядок менялся бы только мышью, а читалка экрана не узнала бы о новом месте колонки.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 1
- Риски и пробелы test-ов: возврат фокуса проверен в happy-dom. Потеря фокуса при переносе узла DOM в настоящем браузере тестом не проверена.

## 4. Перетаскивание: колонка встаёт на место цели

Code: `apps/web/src/components/column-panel/column-panel.tsx:205-220` · key lines: 206, 211, 217
```tsx
                onDragStart={(event) => {
                  setDragged(option.key)
                  event.dataTransfer?.setData('text/plain', option.key)
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(event) => {
                  if (dragged === null) return
                  event.preventDefault()
                  setOver(option.key)
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (dragged !== null) reorder(dropColumn(draft, dragged, option.key), dragged)
                  endDrag()
                }}
                onDragEnd={endDrag}
```
- Что делает: HTML5 drag-and-drop на пунктах видимого списка. Какую колонку тащат, хранится в состоянии, а не только в `dataTransfer`. `dragover` разрешает сброс, только пока идёт перетаскивание своей колонки. `dropColumn` ставит колонку на место цели: тащили вниз — после неё, вверх — перед ней.
- Почему здесь: тикет требует менять порядок перетаскиванием, как в Pipedrive (`pipedrive-screens.md` §2.4).
- Без него: порядок колонок нельзя было бы поменять мышью.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 1
- Риски и пробелы test-ов: тест шлёт события `dragStart` / `dragOver` / `drop` напрямую. Настоящее перетаскивание мышью в браузере и сенсорный экран не проверены: HTML5 drag-and-drop на телефоне не работает, там остаются кнопки «вище / нижче» (они видны всегда при `hover: none`).

## 5. Поиск идёт и по видимым, и по всем вкладкам невидимых

Code: `apps/web/src/components/column-panel/column-panel.tsx:271-279` · key lines: 271, 272, 276
```tsx
        {needle !== '' ? (
          foundHidden.length > 0 ? (
            <ul className="column-panel__list" aria-label={t('columnPanel.found')}>
              {hiddenItems(foundHidden, true)}
            </ul>
          ) : shown.length === 0 ? (
            <p className="column-panel__empty">{t('columnPanel.nothingFound')}</p>
          ) : null
        ) : (
```
- Что делает: пока в поиске есть текст, вкладки невидимых заменяет один список найденного из всех вкладок, с подписью типа записи у каждой колонки. Поиск — по части названия без учёта регистра. Ничего не нашлось ни среди видимых, ни среди невидимых — одна строка «Нічого не знайдено».
- Почему здесь: тикет требует поиск по названию колонки; что поиск идёт мимо вкладок — решение этого PR, иначе колонка другой вкладки не находилась бы.
- Без него: колонку из невыбранной вкладки («Телефон» во вкладке «Контакт», пока выбрана «Угода») поиск не находил бы.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 1
- Риски и пробелы test-ов: нет.

## 6. Списки: панель вместо окна, вкладка — тип записи списка

Code: `apps/web/src/routes/deals/list/list-view.tsx:782-795` · key lines: 786, 789, 791
```tsx
        <ColumnPanel
          options={Object.keys(allColumns).map((key) => ({
            key,
            label: columnLabel(key),
            group: COLUMN_GROUP[entity],
          }))}
          value={shownColumns}
          defaults={DEFAULT_LIST_COLUMNS[entity]}
          onSave={(next) => {
            stored.choose(next)
            setColumnsOpen(false)
          }}
          onClose={() => setColumnsOpen(false)}
        />
```
- Что делает: все колонки списка, включая свои поля, идут в панель с вкладкой своего типа записи: сделки — «Угода», контакты — «Контакт», организации — «Організація». Сохранённый порядок уходит в `stored.choose` без пересортировки. Таблица рисует `shownColumns` в этом порядке.
- Почему здесь: тикет называет `list-view.tsx` (общий для трёх списков) и хранение механизмом тикета 14.
- Без него: таблица показывала бы колонки в фиксированном порядке старого окна.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 2 и 3
- Риски и пробелы test-ов: колонки полей контакта и организации в списке сделок (другие вкладки) добавит тикет 16. Тесты `lists.test.tsx` сверяют шапку таблицы с порядком панели после «Зберегти».

## 7. Экран задач: вкладки «Задача» и «Контакт»

Code: `apps/web/src/routes/tasks/tasks-page.tsx:933-948` · key lines: 938, 942, 944
```tsx
        <ColumnPanel
          options={TASK_COLUMNS.map(
            (key): ColumnOption => ({
              key,
              label: columnLabel(key),
              group: CONTACT_TASK_COLUMNS.has(key) ? 'contact' : 'task',
            }),
          )}
          value={columns}
          defaults={DEFAULT_TASK_COLUMNS}
          onSave={(next) => {
            setColumns(next?.filter(isTaskColumn) ?? null)
            setColumnsOpen(false)
          }}
          onClose={() => setColumnsOpen(false)}
        />
```
- Что делает: Email и телефон контакта лежат во вкладке «Контакт», остальные колонки задач — во вкладке «Задача». Ключи из панели сужаются до `TaskColumn` и уходят в `useTaskColumns` (механизм тикета 14).
- Почему здесь: тикет называет `tasks-page.tsx`. Вкладки «Задача / Контакт» — как у задач в Pipedrive (`pipedrive-screens.md`, раздел о задачах); их принял оркестратор на ранней проверке.
- Без него: на экране задач осталось бы старое окно «Колонки».
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 2
- Риски и пробелы test-ов: нет.

## 8. Шестерёнка поверх правого угла шапки

Code: `apps/web/src/components/column-panel/column-panel.css:3-19` · key lines: 5, 9, 18
```css
/* Шестерёнка — поверх правого края шапки таблицы; не уезжает при прокрутке таблицы вбок. */
.column-frame {
  position: relative;
}

.column-frame__gear {
  position: absolute;
  top: 5px;
  right: 6px;
  z-index: 1;
  background: var(--surface);
}

/* Последний заголовок не уходит под шестерёнку. */
.column-frame .ui-table thead th:last-child {
  padding-right: 44px;
}
```
- Что делает: `ColumnTableFrame` оборачивает таблицу и ставит кнопку «Налаштування стовпців» в DOM перед ней. На экране кнопка стоит поверх правого угла шапки. Последний заголовок получает отступ справа, чтобы не уйти под неё.
- Почему здесь: тикет просит шестерёнку в правом углу шапки таблицы. Кнопка поверх шапки вместо отдельного `<th>` — решение этого PR, его принял оркестратор на ранней проверке: лишняя колонка поменяла бы число ячеек в строках, а на нём стоят тесты списков контактов и организаций.
- Без него: открыть панель было бы нечем — кнопка «Колонки» над таблицей удалена.
- Требование: [Что сделать](../issues/15-column-settings-panel.md#что-сделать), п. 1
- Риски и пробелы test-ов: положение кнопки над шапкой видно только на скриншотах. Тест проверяет лишь, что кнопка стоит в DOM перед таблицей.

## 9. Что сознательно не меняли

- `stored-columns.ts` (хранение выбора за пользователем, тикет 14) не тронут: панель зовёт его `choose` так же, как старое окно.
- Колонки полей контакта и организации в списке сделок — тикет 16.
- `e2e/fields-acceptance.spec.ts` переведён на панель, иначе приёмка полей открывала бы удалённое окно. Флажок колонки нажимается `click`, а не `check`: отмеченная колонка переезжает в «Видимі» новым пунктом.

## 10. Как проверено

- `pnpm vitest run apps/web/src/components/column-panel` — exit 0.
- `pnpm vitest run --maxWorkers=2 apps/web/src/components/column-panel apps/web/src/routes/deals/list apps/web/src/routes/tasks apps/web/src/routes/contacts/contacts-list-page.test.tsx apps/web/src/routes/organizations/organizations-list-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 317 тестов.
- Восемь мутантов (сравнение по позициям, регистр поиска, модификатор Alt, «Скасувати», недоступная «Зберегти», поиск по всем вкладкам, `dropColumn` на себя, порядок в `list-view.tsx`) — каждый роняет тесты.
- `gate fast` (lint, typecheck) — exit 0.
- Скриншоты 1440 px, светлая и тёмная тема: список сделок с шестерёнкой, панель, поиск, панель экрана задач (Playwright на своём стенде).

## Проверить себя

1. Почему «Зберегти» отдаёт `null` только когда черновик совпал с колонками по умолчанию по позициям, а не по набору?
   - Ответ: `null` значит «сброс к колонкам по умолчанию» в механизме тикета 14. При сравнении наборов перестановка колонок по умолчанию сохранилась бы как сброс, и порядок пропал бы.
   - Строки: `apps/web/src/components/column-panel/column-panel.tsx:108-110`
2. Почему колонку «Телефон» из вкладки «Контакт» находит поиск, когда выбрана вкладка «Угода»?
   - Ответ: пока в поиске есть текст, вкладки не показываются. Найденное собирается из всех невидимых колонок одним списком.
   - Строки: `apps/web/src/components/column-panel/column-panel.tsx:271-279`
3. Что получат таблица и сервер, если пользователь переставил колонки и нажал «Скасувати»?
   - Ответ: ничего. Изменения жили только в черновике панели, «Скасувати» зовёт `onClose`, а `onSave` не вызывается.
   - Строки: `apps/web/src/components/column-panel/column-panel.tsx:160-174`

## 11. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] `apps/web/src/components/column-panel/column-panel.tsx:276-278` — при поиске, нашедшем колонки только среди видимых, раздел «Невидимі» остаётся пустым заголовком; показать строку `columnPanel.nothingFound`.
> Noted: перетаскивание мышью, фокус после перестановки с клавиатуры, сохранение порядка после перезагрузки и прилипший подвал проверены проверяющим в настоящем Chromium.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 97518
> Could not verify: полные pnpm test и pnpm e2e не запускались по правилу владельца (CI ci-ok зелёный на голове, run 47738747830); сенсорный экран и узкая ширина не снимались — в тикете только 1440 px.

Code: `apps/web/src/components/column-panel/column-panel.tsx:276-278` · key lines: 276

```tsx
          ) : shown.length === 0 ? (
            <p className="column-panel__empty">{t('columnPanel.nothingFound')}</p>
          ) : null
```
