# Code story — crm-pipedrive-look 62: Календарь задач: плашки с многоточием, строки месяца одной высоты, полоса «Весь день»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 62 · PR: - · Language: ru

## 1. Что было не так

Проверка вёрстки 2026-12-06 (п. 16 отчёта) нашла в календаре задач пять бед. В месяце текст плашек обрезан без многоточия, эмодзи разрезаны пополам. Строки месяца разной высоты: 130 и 112 px. В неделе вторая строка плашки обрезана на тире. Полоса задач без времени — 200 px, почти пустая и без подписи. Названия дней в неделе стоят по центру, в месяце — по левому краю. В Pipedrive полоса задач без времени сворачивается в «ЕЩЕ N ▾» (`docs/research/pipedrive-screens.md` §5.2).
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать)

## 2. Полное название — в `title`, текст плашки — в своём элементе

Code: `apps/web/src/components/task-calendar/day-column.tsx:174-183` · key lines: 177, 182
```tsx
      <button
        type="button"
        className="day-column__open"
        title={task.subject}
        onClick={() => actions.onOpen(task.id)}
      >
        {/* Текст — отдельно от кнопки: неделя обрезает его до двух строк, а кнопка остаётся во
            весь блок и открывает задачу кликом по любому месту блока. */}
        <span className="day-column__text">{children}</span>
      </button>
```
- Что делает: кнопка плашки (`DraggableTask`, её берут и неделя, и месяц) получает `title` с темой задачи. Текст плашки обёрнут в `span.day-column__text`. Плашки колонки дня в форме задачи (без `actions`) получают тот же `title` на `li`.
- Почему здесь: тикет, пункт 1: «полное название — в `title`». Файл назван в разделе «Where in code». Обёртка нужна из-за того, как работает `-webkit-line-clamp`: он ставит многоточие, но не прячет строки ниже, если у элемента задана высота. У кнопки `height: 100%`, чтобы блок открывался кликом в любом месте. Обрезку поэтому несёт внутренний `span`, а кнопка остаётся во весь блок.
- Без него: обрезанное название нельзя прочитать целиком при наведении; в неделе третья строка длинного блока видна под многоточием.
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать), пункт 1; [Done when](../issues/62-calendar-month-week.md#done-when), п. 1
- Риски и пробелы test-ов: тесты проверяют `title` у плашек месяца, полосы «Весь день» и блока со временем. Что многоточие действительно видно, happy-dom не покажет: в нём нет раскладки.

## 3. Месяц: строки одной высоты и многоточие у кнопки

Code: `apps/web/src/components/task-calendar/month-grid.css:1-14` · key lines: 9, 10
```css
/* Месяц календаря задач (тикет crm-tasks/10): семь колонок с понедельника; задачи — классами
   колонки дня (day-column.css); токены Actum. Строки недель — одной высоты, не ниже 120 px:
   в неё помещаются число дня, три задачи (MONTH_CELL_LIMIT) и «ще N» (тикет crm-pipedrive-look/62).
   Строки 1fr в сетке без заданной высоты все растут до самой высокой. */

.month-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  grid-template-rows: auto;
  grid-auto-rows: minmax(120px, 1fr);
  border-top: 1px solid var(--line);
  border-left: 1px solid var(--line);
  background: var(--surface);
}
```
- Что делает: первая строка сетки (дни недели) — по содержимому, строки недель — `minmax(120px, 1fr)`. У сетки нет заданной высоты, поэтому все строки `1fr` вырастают до самой высокой и выходят одной высоты. Клетка дня теряет `min-height: 112px` и получает `overflow: hidden`. Многоточие (`text-overflow: ellipsis`) перенесено с `li` на кнопку `.day-column__open` (`month-grid.css:92-101`): текст лежит в кнопке, а `text-overflow` действует только на строки самого блока, поэтому на `li` многоточия не было.
- Почему здесь: тикет, пункт 2: «Строки месяца — `grid-auto-rows: minmax(120px, 1fr)`; лишние задачи дня — „ще N“». Файл назван в разделе «Where in code». «ще N» и предел три задачи (`MONTH_CELL_LIMIT`) уже были (тикет crm-tasks/10) и не менялись.
- Без него: строки 130 и 112 px, текст плашек срезан посреди буквы или эмодзи.
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать), пункты 1 и 2; [Done when](../issues/62-calendar-month-week.md#done-when), пп. 1 и 3
- Риски и пробелы test-ов: тест «при 6 задачах в дне» проверяет три плашки и «ще 3». Что три плашки и «ще N» помещаются в 120 px, рассчитано по размерам шрифта, но не снято на экране: скриншоты — у проверяющего.

## 4. Неделя: полоса «Весь день» не выше трёх строк

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:240-251` · key lines: 243, 247, 249
```tsx
  const tasksOn = (date: string) => tasks.filter((task) => coversDay(task, date))
  // Сворачивается только неделя: «День» — один день целиком, его открывает и «ще N» месяца.
  const foldable =
    view === 'week' && days.some((date) => tasksOn(date).filter(isAllDay).length > ALL_DAY_LIMIT)
  /** Задачи полосы «Весь день» и сколько из них скрыто за «ще N ▾». */
  const allDayOf = (date: string) => {
    const allDay = tasksOn(date).filter(isAllDay)
    if (!foldable || allDayOpen || allDay.length <= ALL_DAY_LIMIT)
      return { tasks: allDay, hidden: 0 }
    const shown = allDay.slice(0, ALL_DAY_LIMIT - 1)
    return { tasks: shown, hidden: allDay.length - shown.length }
  }
```
- Что делает: `ALL_DAY_LIMIT = 3`. До трёх задач без времени день показывает все. Больше — первые две и кнопку «ще N ▾», всего три строки. Состояние `allDayOpen` разворачивает полосу всех дней сразу. В виде «День» полоса не сворачивается. `isAllDay` для этого экспортирован из `day-column.tsx`.
- Почему здесь: тикет, пункт 3: «не больше 2–3 строк и „ще N ▾“ (как „ЕЩЕ N ▾“ в §5.2)». В Pipedrive «ЕЩЕ N ▾» и стрелка сворачивают всю полосу, а не один день (§5.2). Почему «День» не сворачивается: «ще N» месяца открывает именно этот вид, чтобы показать день целиком — так в тесте crm-tasks/10; решение этого тикета, отдельно не записано.
- Без него: четыре задачи без времени по две строки дают полосу 200 px над сеткой часов.
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать), пункт 3; [Done when](../issues/62-calendar-month-week.md#done-when), п. 2
- Риски и пробелы test-ов: тест недели проверяет «две и ще 2» при четырёх задачах, все три при трёх, разворот и сворачивание, и полный день в виде «День». Мутанты (без условия недели, без `allDayOpen`, `<=` на `<`) валят тест.

## 5. Подпись «Весь день» и кнопка свернуть или развернуть

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:381-395` · key lines: 383, 388, 389
```tsx
          <div className="tasks-calendar__head">
            <div className="tasks-calendar__all-day-label">
              {t('allDay.label')}
              {foldable && (
                <button
                  type="button"
                  className="tasks-calendar__fold"
                  aria-expanded={allDayOpen}
                  aria-label={t(allDayOpen ? 'allDay.collapse' : 'allDay.expand')}
                  onClick={() => setAllDayOpen(!allDayOpen)}
                >
                  {allDayOpen ? '▴' : '▾'}
                </button>
              )}
            </div>
```
- Что делает: в колонке подписей часов, вровень с полосой задач без времени, стоит «Весь день». Когда в неделе есть что скрыть, под подписью — кнопка ▾/▴ с `aria-expanded`, она сворачивает и разворачивает полосу. У каждого дня со скрытыми задачами — кнопка «ще N ▾» с доступным именем «Ще N без часу, <день> — показати всі задачі без часу». Строки — в `locales/{uk,ru}/calendar.json`, раздел `allDay`.
- Почему здесь: тикет, пункт 3: «подпись „Весь день“». Стрелка сворачивания — как «стрелка ⌄ сворачивает полосу» в §5.2. Подпись стоит вровень с полосой, потому что день в шапке — подсетка (`grid-template-rows: subgrid`) двух строк шапки (`tasks-calendar-page.css:39-46`, `117-123`).
- Без него: полоса без времени без подписи; развёрнутую полосу нечем свернуть.
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать), пункт 3; [Done when](../issues/62-calendar-month-week.md#done-when), пп. 2, 4, 5
- Риски и пробелы test-ов: axe проверяет шапку недели со свёрнутой полосой и сетку месяца. Ширина колонки подписи — 44 px (64 px при 12h): «Весь день» в ней переносится на две строки; как это выглядит, тест не покажет.

## 6. Неделя: одна строка в полосе, две — в блоке, дни по левому краю

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.css:125-146` · key lines: 128, 135, 136, 141, 144
```css
/* Название дня — по левому краю, как дни недели месяца (month-grid.css): текст с тем же отступом
   от линии дня, var(--s-2). */
.tasks-calendar__day-name {
  padding-inline: calc(var(--s-2) - 2px);
  color: var(--ink-2);
  font-size: var(--fs-small);
}

/* Задача без времени — одна строка с многоточием: полоса не выше трёх строк (ALL_DAY_LIMIT). */
.tasks-calendar__all-day .day-column__open {
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* Блок со временем — до двух строк с многоточием; короче часа — одна строка (day-column.css).
   Полное название — в title (тикет crm-pipedrive-look/62). */
.tasks-calendar__hours .day-column__block:not(.day-column__block--short) .day-column__text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
```
- Что делает: название дня в неделе — по левому краю, текст на `var(--s-2)` от линии дня, как дни недели и числа в месяце. Задача в полосе «Весь день» — одна строка с многоточием. Блок со временем от часа — до двух строк с многоточием; короче часа — одна строка, как и было (тикет crm-tasks/15).
- Почему здесь: тикет, пункты 1 и 4: «в неделе — до 2 строк (`-webkit-line-clamp: 2`)» и «выравнивание названий дней одинаковое в неделе и месяце». Почему по левому краю, а не по центру: в месяце число дня стоит слева, и левый край не меняет месяц. Почему задачи полосы в одну строку, а не в две: иначе три задачи полосы дают шесть строк, а тикет ограничивает полосу 2–3 строками. Отдельно не записано.
- Без него: в неделе вторая строка блока срезана посреди слова, дни недели по центру, а в месяце слева.
- Требование: [Что сделать](../issues/62-calendar-month-week.md#что-сделать), пункты 1 и 4; [Done when](../issues/62-calendar-month-week.md#done-when), п. 3
- Риски и пробелы test-ов: CSS-правила тесты не проверяют: в happy-dom нет раскладки. Нужны скриншоты недели и месяца 1440 и 390 px в обеих темах.

## 7. Что сознательно не меняли

- Предел три задачи в клетке месяца (`MONTH_CELL_LIMIT`) и «ще N» месяца, открывающее день, — прежние (тикет crm-tasks/10).
- Колонку дня в форме задачи (`DayColumn`) не сворачивали: там полоса без времени — для одного дня, и тикет её не называет. Она получила только `title` у плашек.
- Блок короче часа остаётся в одну строку: правило `day-column__block--short` (тикет crm-tasks/15) не тронуто.

## 8. Как проверено

- `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 45 тестов.
- `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` — exit 0 (форма показывает колонку дня).
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: без `title` у кнопки плашки, сворачивание и в «День», без учёта `allDayOpen`, `<=` на `<` в пределе полосы, без подписи «Весь день» — все пять валят тесты.
- Скриншоты не снимались: проверка в браузере — у проверяющего.

## Проверить себя

1. Почему многоточия в месяце не было, хотя у плашки стояли `white-space: nowrap` и `text-overflow: ellipsis`?
   - Ответ: правило стояло на `li`, а текст лежит в кнопке внутри него. `text-overflow` действует только на строки самого блока, поэтому многоточие должна ставить кнопка.
   - Строки: `apps/web/src/components/task-calendar/month-grid.css:92-101`
2. Почему обрезку до двух строк несёт `span`, а не сама кнопка?
   - Ответ: у кнопки `height: 100%`, чтобы блок открывался кликом в любом месте, а `-webkit-line-clamp` при заданной высоте не прячет строки ниже второй. Обрезка на внутреннем `span` оставляет кнопку во весь блок.
   - Строки: `apps/web/src/components/task-calendar/day-column.tsx:174-183`
3. Сколько задач без времени видно в дне недели при трёх и при четырёх задачах, и почему?
   - Ответ: при трёх — все три; при четырёх — две и «ще 2 ▾». Так полоса никогда не выше трёх строк.
   - Строки: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:245-251`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/web/src/routes/tasks/calendar/tasks-calendar-page.css:128 — отступ padding-inline у названия дня на 390 px переносит «Ср 9», «Чт 10» и «ще 4 ▾» на две строки (скриншоты проверяющего week-390-*.png); долг, не доработка этого PR.
> Noted: в отчёте исполнителя span.day-column__text назван удалённым, а дифф его добавляет (day-column.tsx:182) — неточность отчёта, не кода.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 84725
> Could not verify: развёрнутая полоса «Весь день» после ▾ не снималась (покрыта тестом);
> Could not verify: e2e локально не запускался — зелёный CI 47760848263;
> Could not verify: вид на main при 390 px не снимался; перенос связан с отступом по замеру.

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.css:128-128` · key lines: 128

```css
  padding-inline: calc(var(--s-2) - 2px);
```
