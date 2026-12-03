# Календарь задач: день, неделя, месяц, перетаскивание

Type: task
Status: done 2026-12-03T07:57Z
PR: #121
Branch: crm-tasks/10
Blocked by: 04, 05, 09
Source: .scratch/crm-build/issues/09-tasks-epic-scope.md (Ответы владельца (2026-12-02), пункты 8, 13); .scratch/crm-tasks/spec.md («Экраны»)

## Что сделать

1. `/p/$code/tasks/calendar` (переключатель «Список / Календар» из тикета 09): виды «День», «Тиждень», «Місяць», «Сьогодні», стрелки вперёд и назад; фильтры по типу и ответственному — как в списке (ответственные — `GET /v1/tasks/owners?for=filter`, тикет 04).
2. День и неделя — сетка по часам; задачи со временем — блоками по длительности, задачи без времени и на несколько дней — строкой сверху дня; «зайнято» и «вільно» различаются видом. Колонка дня — компонент `apps/web/src/components/task-calendar/day-column.tsx` из тикета 05.
3. Месяц — задачи списком в клетке дня, «ще N» при переполнении.
4. Перетаскивание задачи на другое время или день — `PATCH /v1/tasks/:id` (длительность сохраняется); в строку «без часу» — снимает время. Без права записи — перетаскивания нет. Клик по пустому месту — `TaskDialog` с этим временем.
5. Задачи берутся `GET /v1/tasks?from&to` (тикет 04); выполненные — приглушённые.
6. Новое пространство переводов `calendar` (uk/ru): `apps/web/src/locales/{uk,ru}/calendar.json`, подключить в `apps/web/src/i18n/resources.ts` и `i18next.d.ts`.

## Where in code

- `apps/web/src/routes/tasks/calendar/**` — новое
- `apps/web/src/components/task-calendar/**`
- `apps/web/src/router.tsx`
- `apps/web/src/routes/tasks/tasks-page.tsx`, `apps/web/src/routes/tasks/tasks-page.test.tsx` — кнопка «Календар» переключателя списка становится ссылкой на календарь (решение оркестратора на ранней проверке, без владельца; ключ `screen.view.calendarSoon` остаётся)
- `apps/web/src/locales/{uk,ru}/calendar.json` — новое; `apps/web/src/i18n/resources.ts`, `apps/web/src/i18n/i18next.d.ts`
- тесты рядом

## Done when

- [ ] Тест видов: на фиксированной неделе задачи со временем стоят в своих часах, задачи без времени и на несколько дней — строкой сверху каждого своего дня; месяц показывает «ще N».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/` exit 0 · mac - · 2317440873dc44f3b5b35371541134116de9567b
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-calendar/ apps/web/src/routes/tasks/ apps/web/src/components/task-form/` exit 0 (раунд 1: только часы в прокрутке, дорожки) · mac - · 5bb882ecebc7e550a3c3ef4f0ab3687c7e5b975f
  - evidence: review pass · PR #121 · - - · 5f14a59a258555e38ed97ebfa05211ae064040d4
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47060824111 · ci - · 5f14a59a258555e38ed97ebfa05211ae064040d4
- [ ] Тест перетаскивания: перенос на 15:00 отправляет `PATCH` с новым началом и тем же концом через длительность; перенос в строку «без часу» снимает время; без права записи перетаскивание недоступно.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-calendar/ apps/web/src/routes/tasks/` exit 0 · mac - · 2317440873dc44f3b5b35371541134116de9567b
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-calendar/ apps/web/src/routes/tasks/` exit 0 (раунд 1) · mac - · 5bb882ecebc7e550a3c3ef4f0ab3687c7e5b975f
  - evidence: review pass · PR #121 · - - · 5f14a59a258555e38ed97ebfa05211ae064040d4
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47060824111 · ci - · 5f14a59a258555e38ed97ebfa05211ae064040d4
- [ ] Тест: смена фильтра ответственного перечитывает период.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/` exit 0 · mac - · 2317440873dc44f3b5b35371541134116de9567b
  - evidence: review pass · PR #121 · - - · 5f14a59a258555e38ed97ebfa05211ae064040d4
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47060824111 · ci - · 5f14a59a258555e38ed97ebfa05211ae064040d4
- [ ] Тест красный на мутанте: если перетаскивание не проверяет право записи, тест «без права записи перетаскивания нет» падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/` exit 1 на мутанте canWrite = true (2 теста права красные), exit 0 после отката · mac - · 2317440873dc44f3b5b35371541134116de9567b
  - evidence: review pass · PR #121 · - - · 5f14a59a258555e38ed97ebfa05211ae064040d4
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 2317440873dc44f3b5b35371541134116de9567b
  - evidence: test-run pass · `pnpm verify` exit 0 (раунд 1) · mac - · 5bb882ecebc7e550a3c3ef4f0ab3687c7e5b975f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47060824111 · ci - · 5f14a59a258555e38ed97ebfa05211ae064040d4

## Результат

- Экран — `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx` на адресе `/p/$code/tasks/calendar` (маршрут `tasksCalendarRoute` в `apps/web/src/router.tsx`, соседний со списком), клиент — `calendar-api.ts` (`list` и `filterOwners` экрана списка, `access` — `GET /project/access`). Виды «День», «Тиждень» (с понедельника, по умолчанию), «Місяць» (полными неделями), «Сьогодні», стрелки; фильтры по типу и ответственному — `MultiFilter` списка, ответственный по умолчанию — «я». Задачи — `GET /v1/tasks?from&to` вместе с выполненными, выполненные приглушены.
- Колонка дня тикета 05 (`apps/web/src/components/task-calendar/day-column.tsx`) получила режим календаря — пропс `actions`: ячейки по полчаса (клик — `TaskDialog` с этим днём и временем, при праве «задачі: створювати»), перетаскивание на время и в строку «Без часу». Форма задачи пропс не передаёт и рисуется как раньше. Месяц — `month-grid.tsx`: не больше 3 задач в клетке (`MONTH_CELL_LIMIT`), «ще N» открывает день; перенос в клетку — тот же час, другой день. Перенос считает `task-move.ts` (`taskMove`): длительность сохраняется, задача без времени на сетке получает 30 минут (`DEFAULT_DURATION_MINUTES` формы), строка «Без часу» снимает время и сохраняет число дней.
- Право записи на клиенте: «задачі: змінювати» и ответственный задачи в `GET /v1/tasks/owners?for=write` (тот же `taskOwnerAllowed`, что проверяет API). Проверка стоит на двух рубежах: колонка не даёт `draggable` и id задачи без права, экран не отправляет `PATCH` для задачи без права, даже если перетаскивание несёт id.
- Мутант пункта 4 (проверено один раз): в `canWrite` экрана (`tasks-calendar-page.tsx`) условие заменено на `true` — тесты «без права «задачі: змінювати» перетаскивания нет» и «задачу ответственного вне охвата записи перетащить нельзя…» упали: `expected 'true' not to be 'true'`. Код возвращён. Ещё мутанты, все красные: без проверки права в `dragStart` колонки (тест колонки «задача без права не тащится и не несёт id»), без проверки права при броске на экране (тест «без права…», перетаскивание с готовым id), без предела 3 задач в клетке месяца (тест месяца), ответственные не в ключе запроса (тест фильтра).
- Кнопка «Календар» на списке задач (`apps/web/src/routes/tasks/tasks-page.tsx`) стала ссылкой на календарь — решение оркестратора на ранней проверке, без владельца. Ключ `screen.view.calendarSoon` в `tasks.json` больше не используется и оставлен.
- Решено без владельца — подтвердить: «Сьогодні» — по часам браузера (`todayIso`, как в форме и «Фокусе»), часового пояса проекта у клиента нет (комментарий `shortcut:` в `tasks-calendar-page.tsx`); задачу отключённого участника перетащить нельзя — его нет в `owners?for=write`; переключение «Список / Календар» — обычные ссылки с перезагрузкой страницы, как ссылки канбана; вид и дата календаря не хранятся в адресе.
- Не проверено в браузере: перетаскивание мышью, раскладка недели (строки «Без часу» разных дней одной высоты через CSS `subgrid`) и прокрутка к 8:00 проверены только в jsdom или не проверены вовсе.
- Доработка после проверки (раунд 1). (1) День и неделя — две части с одинаковыми колонками: шапка дней со строками «Без часу» стоит над прокруткой, прокручиваются только часы (`tasks-calendar-page.tsx`, части колонки `DayAllDay` и `DayHours` из `day-column.tsx`; форма задачи по-прежнему берёт `DayColumn` целиком). Мутанты красные: вся неделя в прокрутке (тест «прокручиваются только часы…»), строка «Без часу» внутри прокрутки (5 тестов). (2) Задачи, пересекающиеся по времени, стоят рядом и делят ширину колонки — `block-layout.ts` (`blockLanes`), подключено в `DayHours` для календаря и формы. Мутанты красные: колонка без дорожек (тест колонки), все блоки на всю ширину (4 теста), блок встык попадает в прежнюю группу (тест «задача встык…»). (3) Заголовок периода — с заглавной только первой буквы.
