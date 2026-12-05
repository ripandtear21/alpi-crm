# Code story — crm-pipedrive-look 35: Задачи: «+ Задача» и чипы-иконки типов в списке и календаре

Kind: pr · Epic: crm-pipedrive-look · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

На экранах «Задачі» (список и календарь) тип задачи выбирался выпадающим списком «Тип: усі». В Pipedrive на этом месте ряд: кнопка «Все», чипы-значки типов с мультивыбором и «▾» с остальными типами. Создать задачу со списка задач было нельзя: кнопки «+ Задача» не было. Владелец 2026-12-04 включил в эпик «чипы типов задач» и «кнопки создания». Значок типа `TaskTypeIcon` жил на странице настроек «Типи задач», а ряду чипов он нужен как общий компонент.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать)

## 2. Сколько типов показать чипами

Code: `apps/web/src/components/task-type-chips/task-type-chips.tsx:41-48` · key lines: 42, 45, 47
```tsx
export function visibleChipCount(count: number, width: number, allWidth: number): number {
  if (width <= 0) return count
  const room = width - allWidth - GAP_PX
  const step = CHIP_PX + GAP_PX
  if (count * step - GAP_PX <= room) return count
  // Не влезают все — справа ещё «▾».
  return Math.max(0, Math.min(count, Math.floor((room - CHIP_PX) / step)))
}
```
- Что делает: по ширине ряда и ширине кнопки «Усі» считает, сколько чипов по 32 px с зазором 4 px влезает. Влезают все — все чипами. Не влезают — место оставляется ещё под «▾», остальные типы уходят в её список. Ширина 0 (ряд ещё не размечен) — все чипами.
- Почему здесь: тикет, п. 2, просит «сколько влезает в ширину — чипами, остальные — в «▾»». Размер чипа и зазор компонент передаёт в CSS переменными `--chip` и `--chip-gap`, поэтому расчёт и вёрстка не расходятся. Ширину даёт `clientWidth` корня через `ResizeObserver`. Корень — `flex: 1 1 0`, поэтому его ширина не зависит от числа чипов внутри.
- Без него: длинный справочник типов растягивал бы панель или переносил чипы на новые строки.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 2; [Done when](../issues/35-tasks-new-button-type-chips.md#done-when), п. 1
- Риски и пробелы test-ов: в happy-dom нет раскладки. Тест задаёт ширину подменой `clientWidth` и проверяет только эту арифметику. Как ряд ведёт себя в настоящем браузере на 1440 и 390 px, тесты не видят: скриншоты — отдельный пункт тикета.

## 3. Мультивыбор, «Усі» и список «▾»

Code: `apps/web/src/components/task-type-chips/task-type-chips.tsx:83-94` · key lines: 89, 92, 93
```tsx
  const shown = visibleChipCount(types.length, size.width, size.all)
  const visible = types.slice(0, shown)
  const hidden = types.slice(shown)
  const hiddenSelected = hidden.filter((type) => value.includes(type.id)).length

  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((item) => item !== id) : [...value, id])

  const close = () => {
    setOpen(false)
    moreButton.current?.focus()
  }
```
- Что делает: чип и флажок в «▾» добавляют тип в выбор или убирают его. «Усі» вызывает `onChange([])`. Список «▾» закрывается выбором, щелчком вне и Escape, фокус возвращается на «▾». На «▾» доступное имя говорит, сколько выбрано в списке («Інші типи, вибрано: 1»). Чип — `<button aria-pressed>` с `aria-label` и `title` — название типа.
- Почему здесь: тикет, п. 2, требует мультивыбор, `aria-pressed`, подсказку и доступное имя. Закрытие выбором и щелчком вне — правило списков экрана из тикета crm-tasks/15.
- Без него: выбор второго типа заменял бы первый, а выбранный в «▾» тип не был бы виден на панели.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 2; [Done when](../issues/35-tasks-new-button-type-chips.md#done-when), п. 1, 3
- Риски и пробелы test-ов: стрелками по чипам ряд не управляется, только Tab, пробел и Enter. Тикет не просит стрелок. Архивные типы показываются чипами, как раньше показывались в списке «Тип». Открытый список «▾» прижат к правому краю «▾» и не шире экрана без полей (`task-type-chips.css`, раунд 1 проверки PR #192: при `left: 0` он уходил за край на 390 px); проверка — `task-type-chips-css.test.ts` по тексту CSS.

## 4. Чипы на экранах вместо списка «Тип»

Code: `apps/web/src/routes/tasks/tasks-page.tsx:658-662` · key lines: 661
```tsx
        <TaskTypeChips
          types={taskTypes.data ?? []}
          value={types}
          onChange={(next) => refilter(() => setTypes(next))}
        />
```
- Что делает: выбор чипов пишется в то же состояние `types`, что раньше писал список «Тип». Поэтому запрос `GET /v1/tasks` получает `types` вместе с периодом и меню «Фільтр», как и прежде. `refilter` снимает выбор строк и сообщение. В календаре (`tasks-calendar-page.tsx:297`) — тот же компонент с `setTypes`.
- Почему здесь: тикет, п. 3: «чипы вместо выпадающего «Тип: усі»; выбор складывается с периодом и меню «Фільтр», как сейчас список типов».
- Без него: экраны остались бы со списком «Тип: усі», не как в Pipedrive.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 3; [Done when](../issues/35-tasks-new-button-type-chips.md#done-when), п. 1, 2
- Риски и пробелы test-ов: `MultiFilter` остался: календарь выбирает им ответственного. Ключи `screen.typeAll`, `screen.typeSome`, `screen.typeLegend` удалены из `tasks.json` обоих языков; других пользователей у них не было.

## 5. «+ Задача» слева на панели — только с правом создавать

Code: `apps/web/src/routes/tasks/tasks-page.tsx:563-590` · key lines: 564, 566, 579
```tsx
      {/* Панель как в Pipedrive (§5.1): «Список / Календар» и «+ Задача» — слева, за заголовком. */}
      <div className="list-head tasks-head">
        <h1>{t('screen.title')}</h1>
        <div className="tasks-head__actions">
          <fieldset className="tasks-view">
            <legend className="visually-hidden">{t('screen.view.label')}</legend>
            <Button size="sm" variant="primary" aria-pressed="true">
              {t('screen.view.list')}
            </Button>
            <a
              className={buttonClass({ size: 'sm' })}
              href={projectHref(projectCode, '/tasks/calendar')}
            >
              {t('screen.view.calendar')}
            </a>
          </fieldset>
          {canCreate && (
            <Button
              size="sm"
              className="tasks-create"
              aria-label={t('screen.createLabel')}
              onClick={() => setCreating(true)}
            >
              <span aria-hidden="true">+</span> {t('screen.create')}
            </Button>
          )}
        </div>
      </div>
```
- Что делает: переключатель «Список / Календар» и зелёная «+ Задача» — одна группа `tasks-head__actions` сразу за заголовком. Шапка `tasks-head` в `tasks-page.css` прижимает заголовок и группу к левому краю (`justify-content: flex-start`) вместо `space-between` общей шапки списков из `lists.css`. `canCreate` — право «задачі: створювати» из того же `GET /v1/projects/:id/access`, что уже читал экран. Доступное имя кнопки — «Нова задача». Зелёный — пара `--win-solid` / `--on-solid` в `tasks-page.css`, как у «Виграно» в карточке сделки.
- Почему здесь: тикет, п. 4: «зелёная «+ Задача» слева на панели рядом с переключателем»; «без права «создавать» задачи — нет». Первый вариант оставлял переключатель справа, проверка PR #192 вернула его (раунд 1).
- Без него: со списка задач нельзя было бы создать задачу, а без проверки права кнопка открывала бы форму, которую API потом отклонит.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 4
- Риски и пробелы test-ов: решает всё равно сервер. Кнопка скрыта, пока права не загрузились. happy-dom не раскладывает страницу: порядок в DOM проверяет `tasks-page.test.tsx`, правило «слева» — `tasks-page-css.test.ts` по тексту CSS. Как шапка выглядит в браузере, тесты не видят.

## 6. Новая задача — то же окно задачи без связей

Code: `apps/web/src/routes/tasks/tasks-page.tsx:884-894` · key lines: 886, 889, 893
```tsx
      {/* Окно задачи: клик по теме — эта задача, «+ Задача» — новая без связей. */}
      <TaskDialog
        open={openTaskId !== null || creating}
        onClose={() => {
          setOpenTaskId(null)
          setCreating(false)
        }}
        projectId={projectId}
        currentUserId={userId}
        {...(openTaskId === null ? {} : { taskId: openTaskId })}
      />
```
- Что делает: одно окно `TaskDialog` на экран. Клик по теме открывает задачу, «+ Задача» — новую: без `taskId`, `anchor` и `defaults`, значит без сделки, людей и организации. После сохранения форма сама сбрасывает кэш задач (`task-form.tsx`), и новая задача появляется в списке.
- Почему здесь: тикет, п. 4, называет окно `components/task-form/task-dialog.tsx` без связей.
- Без него: пришлось бы держать второе окно задачи на экране.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 4; [Done when](../issues/35-tasks-new-button-type-chips.md#done-when), п. 2
- Риски и пробелы test-ов: новая задача получает дату и ответственного по умолчанию формы. Попадёт ли она в выбранный быстрый фильтр, зависит от него: тест проверяет «Список справ».

## 7. Значок типа — общий компонент

Code: `apps/web/src/routes/settings/task-types-page.tsx:30-33` · key lines: 33
```tsx
// Значок типа живёт в components/task-type-icon (тикет crm-pipedrive-look/35). Реэкспорт — для
// форм, ленты и «Фокусу», которые пока импортируют его отсюда.
// shortcut: два пути к одному значку, убрать реэкспорт, когда эти импорты переведут на модуль.
export { TaskTypeIcon }
```
- Что делает: `TaskTypeIcon` и его фигуры перенесены без изменений в `components/task-type-icon/task-type-icon.tsx`. Страница настроек импортирует его оттуда и отдаёт дальше прежним путём.
- Почему здесь: тикет, п. 1, и раздел файлов разрешают на странице настроек «только импорт значка». Форма задачи, метка следующей задачи, лента и «Фокус» импортируют значок со страницы настроек. Эти файлы не в разделе файлов тикета, а лента и «Фокус» — файлы соседнего тикета 33 той же волны.
- Без него: без реэкспорта четыре чужих импорта сломались бы.
- Требование: [Что сделать](../issues/35-tasks-new-button-type-chips.md#что-сделать), п. 1; [Where in code](../issues/35-tasks-new-button-type-chips.md#where-in-code)
- Риски и пробелы test-ов: реэкспорт — временный, с пометкой `shortcut:`.

## 8. Что сознательно не меняли

- В календаре осталась его кнопка «Нова задача» в панели: тикет просит «+ Задача» только в списке.
- Шапка календаря не менялась: там переключатель «Список / Календар» по-прежнему справа. Тикет двигает панель только на списке задач.
- `calendar.json` не менялся: подписи ряда чипов общие и лежат в `tasks.json` (`typeChips`).
- Стиль «+ Задача» и раскладка шапки записаны в `tasks-page.css`. Этого файла нет в разделе файлов тикета, но это таблица стилей экрана `tasks-page.tsx`, который в разделе есть.

## 9. Как проверено

- `pnpm vitest run apps/web/src/components/task-type-chips/task-type-chips.test.tsx` — exit 0, 7 тестов.
- `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000` — exit 0, 37 тестов. С таймаутом по умолчанию 5 с прежние тесты этих файлов падали по времени: машина была загружена (load average около 20).
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts apps/web/src/routes/settings/task-types-page.test.tsx` — exit 0.
- `gate fast` — exit 0, `[gate] green` (lint и typecheck).
- Пять мутантов красные: расчёт «все влезают», «Усі» без сброса, чип без снятия выбора, «▾» без закрытия выбором, «+ Задача» без проверки права.
- Раунд 1 проверки (шапка слева, список «▾» на 390 px): `pnpm vitest run apps/web/src/routes/tasks/tasks-page-css.test.ts apps/web/src/components/task-type-chips/task-type-chips-css.test.ts apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx --testTimeout=60000` — exit 0, 48 тестов; `gate fast` — exit 0. Четыре мутанта красные: `space-between` в шапке, `margin-left: auto` у группы действий, `left: 0` у списка «▾», шапка без класса `tasks-head`.

## Проверить себя

1. Почему ряд чипов стоит в панели с `flex: 1 1 0`, а не по ширине своих чипов?
   - Ответ: число чипов считается из ширины ряда. Если бы ширина зависела от чипов внутри, расчёт замкнулся бы сам на себя; с основой 0 ряд берёт оставшееся место панели.
   - Строки: `apps/web/src/components/task-type-chips/task-type-chips.tsx:41-48`
2. Почему выбор чипов складывается с меню «Фільтр» без новой логики запроса?
   - Ответ: чипы пишут в то же состояние `types`, что раньше писал список «Тип», а оно уже входило в запрос вместе с периодом и фильтром.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:658-662`
3. Почему со страницы настроек значок не просто удалён?
   - Ответ: его импортируют форма задачи, метка следующей задачи, лента и «Фокус», а их файлы вне тикета. Реэкспорт держит эти импорты, пока их не переведут на новый модуль.
   - Строки: `apps/web/src/routes/settings/task-types-page.tsx:30-33`

## 10. Что нашёл review и что осталось

> VERIFIED (d48440d)
>
> Проверка доработки после REJECTED на ab33f25, в настоящем браузере (стенд Playwright, production-сборка):
> - Шапка: «Список / Календар» и «+ Задача» стоят слева, сразу за заголовком (1440 px: заголовок x=220–336, переключатель x=356, кнопка x=532; 390 px: группа переносится под заголовок от x=16). tasks-page.tsx:564-590, tasks-page.css:22-34.
> - Список «▾» на 390 px: x=120–340, помещается; горизонтальной прокрутки нет. task-type-chips.css:52-62.
> - Противоречие §5/§8 в Code story устранено.
> - Тесты CSS как текста приемлемы (как filter-menu-css.test.ts); мутант space-between красный.
> vitest 48/48; gate fast EXIT=0; build EXIT=0; story-check EXIT=0; CI зелёный (run 47532492588). Скриншоты — /tmp/claude-502/verify-35b/screens/.
> Не проверено: полный test/e2e локально (правило проекта).
>
> Не проверено: полный pnpm test и e2e локально (правило проекта); скриншоты календаря не повторялись — доработка его не трогает.
