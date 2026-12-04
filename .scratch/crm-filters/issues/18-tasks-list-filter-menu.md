# Меню «Фільтр» на экране «Задачі»: владельцы и сохранённые фильтры задач

Type: task
Status: done 2026-12-04T22:57Z
PR: #181
Branch: crm-filters/18
Blocked by: 07, 08, 17, 22
Source: решения владельца 2026-12-03 (ответ на вопросы спецификации 6 — у списка задач то же меню «Фільтр», как в Pipedrive); .scratch/crm-filters/spec.md («Меню «Фільтр»» — список задач); docs/research/pipedrive-filters.md («Задачи»); .scratch/crm-tasks/issues/09-tasks-list-screen.md (экран «Задачі», фильтр по ответственному); после `crm-tasks/09` (экран «Задачі» — список) — номер другого эпика в Blocked by не читается, см. spec.md, первый абзац; после 08 — оба правят `apps/web/src/router.tsx`; после 22 — оба правят `filter-editor.tsx` и `filter-options.ts`

## Что сделать

1. Экран «Задачі» — список (`apps/web/src/routes/tasks/**`, `crm-tasks/09`): выбор ответственного заменяет меню тикета 07 в режиме задач — «Обране», «Власники» (`GET /v1/tasks/owners?for=filter`), «Фільтри» (`GET /v1/filters?type=tasks`), «+ Новий фільтр»; рядом «Додати умову» и счётчик задач. Кнопки типов задач и периоды («Список справ», «Прострочено», «Сьогодні», «Завтра», «Цей тиждень», «Наступний тиждень», «Період») остаются и складываются с меню через «І». По умолчанию — «Власники → Я», как сейчас у экрана.
2. Режим задач в `apps/web/src/components/filter-menu/**` и редакторе `apps/web/src/routes/deals/list/filter-editor.tsx`, `filter-options.ts`: поля задачи и группы «Угода», «Контакт», «Організація» (тикет 17); варианты — типы задач (`GET /v1/task-types`).
3. Запросы списка — `GET /v1/tasks` с `filter_id` и `filter=` (тикет 17).
4. Выбор в адресе (`apps/web/src/router.tsx`, маршрут экрана «Задачі»: `filter_id`, `owner`, `team`, `q`) и в `localStorage`, как у сделок (тикет 12); календарь (`routes/tasks/calendar/**`, `crm-tasks/10`) не трогать.
5. Переводы — `filters`, `tasks` (uk, ru).

## Where in code

- `apps/web/src/routes/tasks/**` кроме `calendar/**`
- `apps/web/src/components/filter-menu/**` — режим задач
- `apps/web/src/routes/deals/list/filter-editor.tsx`, `apps/web/src/routes/deals/list/filter-options.ts` — поля задач
- `apps/web/src/router.tsx` — параметры адреса экрана «Задачі»
- `apps/web/src/locales/{uk,ru}/filters.json`, `tasks.json`
- тесты рядом

## Done when

- [ ] Тест экрана: «Власники → Я» по умолчанию; выбор команды — задачи её участников; сохранённый фильтр задач «Тип = Передзвонити» с кнопкой периода «Сьогодні» — только сегодняшние «Передзвонити».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks apps/web/src/routes/contacts apps/web/src/routes/organizations` exit 0 · mac - · 98fa56764a6a520d423a2bb87d436ea8c9613ede
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=1 apps/web/src/routes/tasks` exit 0 · mac - · b60a4a953b46a7a09982f8519503e79c6a2fc4d7
  - evidence: review pass · PR #181 · - - · f50baadbe20e096cc71927e64ffa942a5f032ef3
- [ ] Тест редактора в режиме задач: условие «Угода: етап = …» собирается в дерево, которое принимает `parseFilter` для `tasks`, и сохраняется фильтром задач.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks apps/web/src/routes/contacts apps/web/src/routes/organizations` exit 0 · mac - · 98fa56764a6a520d423a2bb87d436ea8c9613ede
  - evidence: review pass · PR #181 · - - · f50baadbe20e096cc71927e64ffa942a5f032ef3
- [ ] Тест: выбор фильтра задач — в адресе; после открытия задачи и возврата выбор на месте.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks apps/web/src/routes/contacts apps/web/src/routes/organizations` exit 0 · mac - · 98fa56764a6a520d423a2bb87d436ea8c9613ede
  - evidence: review pass · PR #181 · - - · f50baadbe20e096cc71927e64ffa942a5f032ef3
- [ ] Тест: меню сделок работает как раньше (тесты тикета 07 не меняются).
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=1 apps/web/src/components/filter-menu apps/web/src/routes/deals/list apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 98fa56764a6a520d423a2bb87d436ea8c9613ede
  - evidence: review pass · PR #181 · - - · f50baadbe20e096cc71927e64ffa942a5f032ef3
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=1 apps/web/src/components/filter-menu apps/web/src/routes/deals/list apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 98fa56764a6a520d423a2bb87d436ea8c9613ede
  - evidence: review pass · PR #181 · - - · f50baadbe20e096cc71927e64ffa942a5f032ef3
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47435404271 · ci - · f50baadbe20e096cc71927e64ffa942a5f032ef3

## Результат
