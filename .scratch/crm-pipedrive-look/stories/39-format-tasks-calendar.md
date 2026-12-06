# Code story — crm-pipedrive-look 39: Формат дат и времени через модуль: задачи и календарь

Kind: pr · Epic: crm-pipedrive-look · Ticket: 39 · PR: - · Language: ru

## 1. Что было не так

Тикет 04 сделал модуль формата `apps/web/src/format/` и личные настройки `dmy`/`us` и `24h`/`12h`. Тикет 05 перевёл на него сделки и списки. Экран «Задачі», календарь задач, календарь дня в окне задачи и окно метки следующей задачи писали даты сами: через `Intl.DateTimeFormat` по языку интерфейса и функцию `formatDay` в `task-move.ts`. Время задачи (`HH:MM`) шло строкой как есть. Поэтому с настройкой `us`/`12h` календарь оставался «чт», «грудень 2026 р.» и «15:13».
- Требование: [Что сделать](../issues/39-format-tasks-calendar.md#что-сделать)

## 2. Заголовок календаря — функциями модуля

Code: `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx:226-231` · key lines: 228, 230, 231
```tsx
  const title =
    view === 'day'
      ? format.formatDateLong(anchor)
      : view === 'week'
        ? format.formatDateRange(from, to)
        : format.formatMonthYear(anchor)
```
- Что делает: «День» — длинная дата, «Тиждень» — диапазон дат, «Місяць» — «месяц год». Доступные имена дней недели и клеток месяца тоже теперь `formatDateLong`, шапка дня — `formatWeekday(…, 'short')` и число. Функция `formatDay` из `task-move.ts` удалена: других вызовов у неё не было.
- Почему здесь: тикет называет `tasks-calendar-page.tsx` и перечисляет нужные календарю виды — день недели, месяц словом, «месяц год», диапазон недели.
- Без него: с `us` заголовок месяца оставался бы «Грудень 2026», а не «December 2026».
- Требование: [Done when](../issues/39-format-tasks-calendar.md#done-when), п. 2
- Риски и пробелы test-ов: у модуля нет записи «день недели, число месяц» без года, поэтому имя дня стало длиннее: «вівторок, 8 грудня 2026». Тесты календаря ищут дни по этому имени, в них дописан год. Русский язык календаря отдельным тестом не проверен.

## 3. Время блоков и подписи часов — по 24h/12h

Code: `apps/web/src/components/task-calendar/day-column.tsx:108-113` · key lines: 111, 112
```tsx
/** Время блока по личной настройке 24h/12h: «10:00–11:30» / «10:00 AM–11:30 AM». */
function timeText(task: DayColumnTask, format: Format): string {
  if (task.startTime === null) return ''
  const start = format.formatTime(task.startTime)
  return task.endTime ? `${start}–${format.formatTime(task.endTime)}` : start
}
```
- Что делает: время блока задачи пишет `formatTime`. Так же пишутся подписи часов слева, время задачи в клетке месяца (`month-grid.tsx`) и время в подписи пустой ячейки «Нова задача: …, 15:00». С `24h` вид прежний.
- Почему здесь: тикет называет `day-column.tsx` и `month-grid.tsx`; пункт 2 «Done when» требует «3:13 PM» в календаре. Строки `HH:MM` не проходили через `Intl`, поэтому `grep` их не находил.
- Без него: с `12h` календарь показывал бы «15:13–16:00».
- Требование: [Done when](../issues/39-format-tasks-calendar.md#done-when), п. 2
- Риски и пробелы test-ов: колонку дня использует и окно задачи; его время проверяет `task-form.test.tsx` («3:13 PM–4:00 PM»).

## 4. При 12h колонка подписей часов шире

Code: `apps/web/src/components/task-calendar/day-column.tsx:293-300` · key lines: 296
```tsx
    <div
      className={cx(
        'day-column__grid',
        format.settings.timeFormat === '12h' && 'day-column__grid--12h',
        !showHours && 'day-column__grid--no-hours',
      )}
      ref={ref}
    >
```
- Что делает: при `12h` сетка часов получает класс, который ставит `--hours-width: 64px` вместо 44 px. Неделя календаря получает такой же класс `tasks-calendar__week--12h`: её шапка и прокрутка выровнены по той же колонке.
- Почему здесь: подпись «12:00 PM» шире «00:00» и не переносится: модуль ставит неразрывный пробел перед AM/PM. Файл `tasks-calendar-page.css` в перечне тикета не назван; в нём изменены только ширина колонки и новый класс.
- Без него: при `12h` подписи часов вылезали бы на колонку первого дня.
- Требование: [Done when](../issues/39-format-tasks-calendar.md#done-when), п. 3
- Риски и пробелы test-ов: тест проверяет только наличие классов при `12h` и их отсутствие при `24h`. Ширину видно на снимках недели с `us`/`12h`: колонка 64 px, «10:00 AM» и «12:00 PM» помещаются, сетка дней выровнена с шапкой.

## 5. Колонка «Дата» на экране «Задачі»

Code: `apps/web/src/routes/tasks/tasks-page.tsx:591-601` · key lines: 595, 596, 597
```tsx
    start: (task) => {
      // Дата — календарный день проекта, время — на часах: модуль формата не сдвигает их поясом
      // (тикет crm-pipedrive-look/39). Между ними — как в formatDateTime: «08.12.2026 15:13»,
      // «Dec 8, 2026, 3:13 PM».
      const date = format.formatDate(task.startDate)
      const gap = format.settings.dateFormat === 'us' ? ', ' : ' '
      const start = task.startTime ? `${date}${gap}${format.formatTime(task.startTime)}` : date
      return task.endDate === task.startDate
        ? start
        : `${start} – ${format.formatDate(task.endDate)}`
    },
```
- Что делает: дата задачи — `formatDate`, время — `formatTime`, разделитель — как у `formatDateTime` модуля. «Створено» и «Час виконання» — `formatDateTime`. Сортировка по теме и ответственному — `format.createCollator()` вместо `new Intl.Collator`.
- Почему здесь: тикет называет `tasks-page.tsx`. `formatDateTime` модуля принимает момент времени, а у задачи календарный день и время на часах отдельно, поэтому они склеены здесь. Замена `Intl.Collator` — под тест-запрет `Intl.*` тикета 40 (спецификация, «Личные настройки: формат дат и денег»).
- Без него: колонка оставалась бы «04.12.26 10:00» при любой настройке.
- Требование: [Done when](../issues/39-format-tasks-calendar.md#done-when), п. 1
- Риски и пробелы test-ов: правило разделителя повторяет `formatDateTime` модуля. Если модуль его изменит, колонка разойдётся с ним, и это поймает только тест `us`/`12h` экрана задач.

## 6. Календарь дня в окне задачи

Code: `apps/web/src/components/task-form/task-form.tsx:483-485` · key lines: 485
```tsx
  // Дата — модулем формата (тикет crm-pipedrive-look/39): «10 груд.» / «Dec 10». Недописанная
  // дата из поля — как есть.
  const dateText = isDay ? format.formatDayMonth(date) : date
```
- Что делает: заголовок календаря дня — `formatDayMonth`. Модулю идёт только полная дата `YYYY-MM-DD`; та же проверка `isDay` включает запрос дня.
- Почему здесь: тикет называет `task-form.tsx`. Модуль читает строку не вида `YYYY-MM-DD` как момент времени, а пустая строка даёт неверную дату, на которой `Intl` бросает `RangeError`.
- Без него: стёртая дата начала роняла бы окно задачи.
- Требование: [Что сделать](../issues/39-format-tasks-calendar.md#что-сделать)
- Риски и пробелы test-ов: «10 грудня» стало «10 груд.»: у модуля нет «число месяц» с полным словом месяца.

## 7. Что сознательно не меняли

- `apps/web/src/format/**`: бриф запрещает его править. Новых функций не понадобилось, но два вида стали короче или длиннее прежних (имя дня с годом, «груд.» вместо «грудня»). Все изменения перечислены в разделе «Результат» тикета.
- Неделя по-прежнему с понедельника (`mondayOf` в `task-move.ts` не тронут), переводы не тронуты.

## 8. Как проверено

- `pnpm vitest run` по файлам `tasks-calendar-page.test.tsx` (13 тестов), `tasks-page.test.tsx` (39), `task-form.test.tsx` (18), `next-task-badge.test.tsx`, `day-column.test.tsx`, `task-move.test.ts`, `block-layout.test.ts` — exit 0.
- `grep` по папкам тикета на `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocale*String` — совпадений нет.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: разделитель даты и времени на экране задач, конец времени блока, оба класса `12h`, проверка `isDay` в окне задачи, `formatTime` в окне метки — каждый роняет хотя бы один тест.
- Скриншоты Playwright на собранном клиенте ветки (API подменён): список задач и неделя календаря × `dmy`/`24h` и `us`/`12h` × светлая и тёмная тема — 8 снимков, пути в evidence пункта 3 тикета.

## Проверить себя

1. Почему время блоков пришлось переводить, хотя `grep` тикета по `Intl` его не находил?
   - Ответ: время задачи — строка `HH:MM`, она шла в разметку как есть, без `Intl`; без `formatTime` настройка `12h` её не меняла.
   - Строки: `apps/web/src/components/task-calendar/day-column.tsx:108-113`
2. Что сломалось бы, если бы окно задачи передавало модулю дату из поля без проверки?
   - Ответ: пустая дата даёт неверную дату, `Intl` бросает `RangeError`, и окно падает при стирании даты начала.
   - Строки: `apps/web/src/components/task-form/task-form.tsx:483-485`
3. Почему дата и время задачи на экране «Задачі» не идут одним вызовом `formatDateTime`?
   - Ответ: `formatDateTime` ждёт момент времени, а у задачи отдельно календарный день проекта и время на часах. Как есть, без поясов, модуль пишет их только порознь: `YYYY-MM-DD` через `formatDate`, `HH:MM` через `formatTime`.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:591-601`

## 9. Что нашёл review и что осталось

> VERIFIED
> Consider: none
> Noted: tasks-calendar-page.test.tsx:243 и task-form.test.tsx укладываются в таймаут 5 с впритык — под нагрузкой возможны ложные падения (вне диффа)
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 60114
> Не смог проверить (could not verify): календарь на русском интерфейсе и колонки «Створено» и «Час виконання» на экране — только тестами; полные pnpm test и pnpm e2e локально не запускались по правилу проекта, их покрывает зелёный CI на head.
