# Задачи: «+ Задача» и чипы-иконки типов в списке и календаре

Type: task
Status: claimed 2026-12-05T13:07Z
Branch: crm-pipedrive-look/35
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «чипы типов задач», «кнопки создания»); .scratch/crm-pipedrive-look/spec.md («Задачи»); docs/research/pipedrive-parity.md (строки 13.2, 13.3, 14.3); экран Pipedrive — docs/research/pipedrive-screens.md (§5.1 «Список задач», панель; §5.2 «Календарь»); после `crm-filters/18` (меню «Фільтр» на экране «Задачі», кнопки типов остаются)

## Что сделать

Повторяет панель задач Pipedrive (`pipedrive-screens.md` §5.1).

1. `components/task-type-icon/` (новое): перенести `TaskTypeIcon` из `routes/settings/task-types-page.tsx` (страница настроек импортирует его отсюда).
2. `components/task-type-chips/` (новое): кнопка «Усі» и чипы-иконки типов (мультивыбор, `aria-pressed`, подсказка и доступное имя — название типа). Сколько влезает в ширину — чипами, остальные — в «▾» со списком и флажками. «Усі» снимает выбор.
3. Список задач (`routes/tasks/tasks-page.tsx`) и календарь (`routes/tasks/calendar/tasks-calendar-page.tsx`): чипы вместо выпадающего «Тип: усі». Выбор складывается с периодом и меню «Фільтр» (`crm-filters/18`), как сейчас список типов.
4. Список задач: зелёная «+ Задача» слева на панели рядом с переключателем «Список / Календар» — окно `components/task-form/task-dialog.tsx` без связей. Без права «создавать» задачи — нет.
5. Переводы — `tasks`, `calendar`.

## Where in code

- `apps/web/src/components/task-type-icon/**`, `apps/web/src/components/task-type-chips/**` (новое)
- `apps/web/src/routes/settings/task-types-page.tsx` (только импорт значка)
- `apps/web/src/routes/tasks/tasks-page.tsx`, `apps/web/src/routes/tasks/calendar/tasks-calendar-page.tsx`
- `apps/web/src/locales/{uk,ru}/tasks.json`, `calendar.json`
- тесты рядом

## Done when

- [ ] Тест чипов: два типа отбирают задачи обоих типов; «Усі» снимает выбор; лишние типы в «▾»; управление с клавиатуры.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000` exit 0 · mac - · bf9dda90058f1211644a9d3b497774e155b1be4a
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page-css.test.ts apps/web/src/components/task-type-chips/task-type-chips-css.test.ts apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx --testTimeout=60000` exit 0 · mac - · d063207
- [ ] Тест: те же чипы в календаре; «+ Задача» в списке создаёт задачу, она в списке.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000` exit 0 · mac - · bf9dda90058f1211644a9d3b497774e155b1be4a
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page-css.test.ts apps/web/src/components/task-type-chips/task-type-chips-css.test.ts apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx --testTimeout=60000` exit 0 · mac - · d063207
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx --testTimeout=60000` exit 0 (axeViolations) · mac - · bf9dda90058f1211644a9d3b497774e155b1be4a
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page-css.test.ts apps/web/src/components/task-type-chips/task-type-chips-css.test.ts apps/web/src/components/task-type-chips/task-type-chips.test.tsx apps/web/src/routes/tasks/tasks-page.test.tsx apps/web/src/routes/tasks/calendar/tasks-calendar-page.test.tsx --testTimeout=60000` exit 0 · mac - · d063207
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px и 390 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · bf9dda90058f1211644a9d3b497774e155b1be4a
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
