# Календарь задач: плашки с многоточием, строки месяца одной высоты, полоса «Весь день»

Type: task
Status: done 2026-12-07T06:58Z
PR: #284
Blocked by: 52
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 16; скриншоты `14-calendar-week`, `14b-calendar-month` в `/Users/Bogdan/projects/alpi-crm-screens/all/`); экран Pipedrive — `docs/research/pipedrive-screens.md` §5.2. Блокирован тикетом 52: оба правят `tasks-calendar-page.tsx` и `tasks-calendar-page.css`.

## Что сделать

Сейчас в месяце текст плашек обрезан без многоточия, эмодзи обрезаны пополам, строки разной высоты (130 и 112 px); в неделе вторая строка плашки обрезана на тире; полоса задач без времени — 200 px почти пустая и без подписи; дни недели в неделе по центру, в месяце по левому краю.

1. Плашкам — `white-space: nowrap` и многоточие; в неделе — до 2 строк (`-webkit-line-clamp: 2`); полное название — в `title`.
2. Строки месяца — `grid-auto-rows: minmax(120px, 1fr)`; лишние задачи дня — «ще N».
3. Полоса задач без времени — подпись «Весь день», не больше 2–3 строк и «ще N ▾» (как «ЕЩЕ N ▾» в §5.2).
4. Выравнивание названий дней одинаковое в неделе и месяце.

## Where in code

- `apps/web/src/components/task-calendar/day-column.tsx`, `day-column.css`, `month-grid.tsx`, `month-grid.css`
- `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`, `tasks-calendar-page.css`
- `apps/web/src/locales/{uk,ru}/calendar.json` («Весь день», «ще N»)
- тесты рядом

## Done when

- [ ] Тест месяца: при 6 задачах в дне видно не больше помещающихся и «ще N»; у плашек полное название в `title`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 90719b3e769b413d0bfc854773a0c6c06ea0fa94
  - evidence: review pass · PR #284 · - - · 7b14ccacd810887580f9ad299634dc97c4951290
- [ ] Тест недели: полоса без времени подписана «Весь день», лишнее — за «ще N».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 90719b3e769b413d0bfc854773a0c6c06ea0fa94
  - evidence: review pass · PR #284 · - - · 7b14ccacd810887580f9ad299634dc97c4951290
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px недели и месяца: плашки с многоточием, строки месяца одной высоты, дни выровнены одинаково.
  - evidence: review pass · PR #284 · - - · 7b14ccacd810887580f9ad299634dc97c4951290
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 90719b3e769b413d0bfc854773a0c6c06ea0fa94
  - evidence: review pass · PR #284 · - - · 7b14ccacd810887580f9ad299634dc97c4951290
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/components/task-calendar/day-column.test.tsx apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 90719b3e769b413d0bfc854773a0c6c06ea0fa94
  - evidence: review pass · PR #284 · - - · 7b14ccacd810887580f9ad299634dc97c4951290
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47760848263 · ci - · 7b14ccacd810887580f9ad299634dc97c4951290

## Результат
