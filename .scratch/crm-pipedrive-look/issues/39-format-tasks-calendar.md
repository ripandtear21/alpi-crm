# Формат дат и времени через модуль: задачи и календарь

Type: task
Status: done 2026-12-06T03:52Z
PR: #226
Branch: crm-pipedrive-look/39
Blocked by: 04, 05
Source: решение владельца 2026-12-04 (пункт 3); отзыв критика 2026-12-04, возражение 3 (тикет 05 разбит по областям: 05, 39, 40); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строки 0.3, 14.1)

## Что сделать

Перевести на функции модуля тикета 04 все `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String` области задач и календаря: `routes/tasks/tasks-page.tsx`, `routes/tasks/calendar/tasks-calendar-page.tsx`, `components/task-calendar/**` (`task-move.ts`, `month-grid.tsx`, `day-column.tsx`), `components/task-form/task-form.tsx`, `components/next-task/next-task-badge.tsx` (точный список — `grep` по этим папкам на момент работы). Календарю нужны дни недели, месяц словом, «месяц год», диапазон недели — функции тикета 04 (и добавленные тикетом 05). `apps/web/src/format/**` этот тикет не правит: нужной функции нет — тикет останавливается и возвращает пробел в 04 или 05 (волна 6 идёт после них).

Неделя по-прежнему с понедельника. Ожидания тестов меняются там, где прежний формат отличался от модуля, — каждая правка названа в «Результате». Переводы не трогать.

## Where in code

- файлы, перечисленные выше, и их тесты

## Done when

- [ ] `grep` по перечисленным папкам не находит `Intl.DateTimeFormat`, `Intl.NumberFormat` и `toLocale*String`.
  - evidence: test-run pass · `! grep -rnE "Intl\.(DateTimeFormat|NumberFormat)|toLocale[A-Za-z]*String" apps/web/src/routes/tasks apps/web/src/components/task-calendar apps/web/src/components/task-form apps/web/src/components/next-task` exit 0 · mac - · 1fa7195c2485ebb9411f899397b54be7c330b72b
  - evidence: review pass · PR #226 · - - · 7f1eb02bb3501ff8597a4ceab8670aa85a545e31
- [ ] Тесты экрана задач, календаря (день, неделя, месяц), окна задачи и метки следующей задачи проходят; с настройкой `us` и `12h` календарь показывает «Thu», «December 2026», «3:13 PM».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx` exit 0 (13 tests, us/12h: Thu, December 2026, 3:13 PM); `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 (39); `pnpm vitest run apps/web/src/components/task-form/task-form.test.tsx` exit 0 (18); next-task-badge, day-column, task-move, block-layout exit 0 · mac - · 1fa7195c2485ebb9411f899397b54be7c330b72b
  - evidence: review pass · PR #226 · - - · 7f1eb02bb3501ff8597a4ceab8670aa85a545e31
- [ ] Скриншоты списка задач и календаря (неделя) с `dmy`/`24h` и `us`/`12h`, светлая и тёмная тема, приложены к отчёту.
  - evidence: screenshot pass · Playwright page.screenshot на собранном клиенте ветки (vite build + vite preview, API подменён), 1440x900: /tmp/cpl-w4/impl-39/shots/{tasks-list,calendar-week}-{dmy-24h,us-12h}-{light,dark}.png · mac dev · b5f9ba950e57d4a58900f13270475525d5932398
  - evidence: review pass · PR #226 · - - · 7f1eb02bb3501ff8597a4ceab8670aa85a545e31
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47600157742 · ci - · 7f1eb02bb3501ff8597a4ceab8670aa85a545e31

## Результат

Даты и время области задач и календаря пишет модуль формата (`useFormat()`): `grep` по перечисленным папкам ничего не находит. `formatDay` из `task-move.ts` удалён. `Intl.Collator` сортировки на экране «Задачі» заменён на `format.createCollator()` — для теста-запрета тикета 40. Неделя по-прежнему с понедельника, переводы не тронуты, `apps/web/src/format/**` не правился.

Где прежний вид отличался от модуля (с `dmy`/`24h`):

- Календарь, доступное имя дня, клетки месяца и заголовок вида «День»: «вівторок, 8 грудня» → `formatDateLong` «вівторок, 8 грудня 2026» (прежний заголовок «День» был с «р.»). Поэтому в `tasks-calendar-page.test.tsx` во всех именах дней дописан год (38 строк).
- Заголовок недели: «7–13 грудня 2026 р.» → `formatDateRange` «7 – 13 груд. 2026».
- Заголовок месяца: «Грудень 2026 р.» → `formatMonthYear` «Грудень 2026».
- Шапка дня недели: «Чт, 10» → «Чт 10» (`formatWeekday(…, 'short')` и число дня).
- Время блоков, подписи часов, время в клетке месяца, подпись ячейки «Нова задача: …, 15:00» — через `formatTime`. С 24h вид прежний, с 12h — «3:13 PM». При 12h колонка подписей часов шире: 64 px вместо 44 px (`day-column.css`, `tasks-calendar-page.css`).
- Экран «Задачі», колонка «Дата»: «04.12.26 10:00» → «04.12.2026 10:00», с `us`/`12h` — «Dec 4, 2026, 10:00 AM». «Створено» и «Час виконання» — `formatDateTime`.
- Окно задачи, заголовок календаря дня: «10 грудня» → `formatDayMonth` «10 груд.».
- Окно метки следующей задачи: «1 груд. 2026 р., 09:30» → `formatDate` и `formatTime` «01.12.2026, 09:30».

Старые ожидания тестов, кроме имён дней календаря, не менялись: прежних проверок вида дат в этих тестах не было. Новые тесты с `dmy`/`24h` и `us`/`12h` — в `tasks-calendar-page.test.tsx`, `tasks-page.test.tsx`, `task-form.test.tsx`, `next-task-badge.test.tsx`.
