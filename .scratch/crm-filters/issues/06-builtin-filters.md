# Встроенные фильтры: «Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців»

Type: task
Status: done 2026-12-04T10:37Z
PR: #158
Branch: crm-filters/06
Blocked by: 01, 03, 13, 21
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункт 5; ответ на вопросы спецификации 2 — условия «Застояні» и «Старші трьох місяців» как в нашем Pipedrive); .scratch/crm-filters/spec.md («Встроенные фильтры»); docs/research/pipedrive-filters.md («„Застоявшиеся“ и „Старше трёх месяцев“»); docs/product/critic/crm-filters-2026-12-03.md (возражение 1 — триггер на project); после 21 — «Застояні» считает «Час оновлення», который обновляют заметка, файл и выполненная задача (spec.md, ответ 8)

## Что сделать

1. Условия четырёх фильтров — константами в новом `packages/shared/src/saved-filters/builtin.ts` (ключ, названия uk/ru, дерево условий языка тикетов 02, 03, 13) по таблице `spec.md` («Встроенные фильтры»):
   - «Усі відкриті без задач» — `status = open` І `nextTaskDate` порожньо;
   - «Усі програні» — `status = lost`;
   - «Застояні» — `status = open` І `updatedAt` `lt` `{ relative: 'rotting' }` («Час оновлення раніше за час неактивності»);
   - «Старші трьох місяців» — `status = open` І `createdAt` `lt` `{ relative: 'months_ago', n: 3 }`.
   Относительными значениями, а не датой на момент создания; без условия по владельцу.
2. Новая миграция: функция и триггер базы `after insert on project` — по образцу `project_role_templates` (`packages/db/migrations/0004_roles.ts:194`, снимок шаблонов в самой миграции — `0014_saved_filters.ts:121-139`): вставляет четыре фильтра с `builtin_key`, `visibility = 'project'`, сущность `deals`. Так их получает любой путь создания проекта — маршрут (`public.create_project`, `apps/api/src/projects/projects.ts:59`) и `createProject` из `pnpm seed` (`packages/db/src/project.ts:13`, прямая вставка в `project`). Миграция не импортирует `packages/shared`: условия в ней — снимок констант п. 1, совпадение проверяет тест.
3. Та же миграция — разовая вставка во все существующие проекты, где встроенных ещё нет (по `builtin_key`, без дублей при повторе).
4. Название в ответе API — на языке интерфейса пользователя (uk/ru) по `builtin_key`; хранимое `name` — украинское.

## Where in code

- `packages/shared/src/saved-filters/builtin.ts` — новое
- `packages/shared/src/index.ts` — экспорт, если `saved-filters/index.ts` его не отдаёт
- `packages/db/migrations/**` — новая миграция: функция, триггер на `project`, вставка в существующие проекты
- тесты рядом

## Done when

- [ ] Тест: проект, созданный через `createProject` (`packages/db/src/project.ts:13`, путь `pnpm seed`), получает ровно четыре встроенных фильтра сделок с видимостью «проект»; проект, созданный маршрутом (`public.create_project`), — тоже.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/builtin-filters.test.ts apps/api/src/filters/builtin.test.ts` exit 0 · mac - · 7496d2f48837ec724d4ae5853cfd16b4de1653f4
  - evidence: review pass · PR #158 · - - · ee0facd752076d625504eaad9794e1d1af8235eb
- [ ] Тест: миграция добавляет их в существующий проект и при повторном применении не дублирует.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/builtin-filters.test.ts` exit 0 · mac - · 7496d2f48837ec724d4ae5853cfd16b4de1653f4
  - evidence: review pass · PR #158 · - - · ee0facd752076d625504eaad9794e1d1af8235eb
- [ ] Тест: условия в снимке миграции совпадают с константами `packages/shared/src/saved-filters/builtin.ts` и проходят `parseFilter`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/builtin.test.ts packages/shared/src/saved-filters` exit 0 · mac - · 7496d2f48837ec724d4ae5853cfd16b4de1653f4
  - evidence: review pass · PR #158 · - - · ee0facd752076d625504eaad9794e1d1af8235eb
- [ ] Тест условий на embedded PostgreSQL: «Усі відкриті без задач» — только открытые без невыполненных задач; «Усі програні» — только проигранные; «Застояні» — открытая сделка этапа со сроком 7 днів, не обновлённая 8 дней, есть, обновлённая вчера и сделка этапа без срока — нет; «Старші трьох місяців» — по подменённому «сегодня» в поясе проекта на границе «3 місяці тому».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/builtin.test.ts` exit 0 · mac - · 7496d2f48837ec724d4ae5853cfd16b4de1653f4
  - evidence: review pass · PR #158 · - - · ee0facd752076d625504eaad9794e1d1af8235eb
- [ ] Тест изоляции: встроенные фильтры проекта A не видны в контексте B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/builtin.test.ts` exit 0 · mac - · 7496d2f48837ec724d4ae5853cfd16b4de1653f4
  - evidence: review pass · PR #158 · - - · ee0facd752076d625504eaad9794e1d1af8235eb
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47313194886 · ci - · ee0facd752076d625504eaad9794e1d1af8235eb

## Результат

- Константы — `packages/shared/src/saved-filters/builtin.ts` (`BUILTIN_FILTERS`: ключ, названия uk/ru, условия; `builtinFilterName`), тест `builtin.test.ts` рядом.
- Миграция `packages/db/migrations/0042_builtin_filters.ts`: функция `public.project_builtin_filters()` и триггер `after insert on project` (снимок условий в самой миграции), разовая вставка в существующие проекты — `on conflict (project_id, entity, builtin_key) do nothing`, недостающие по ключу. Откат убирает триггер и функцию, строки фильтров остаются (их убирает откат 0039).
- Тесты: триггер, разовая вставка и повторное применение — `packages/db/src/builtin-filters.test.ts`; маршрут, совпадение снимка с константами, условия на PostgreSQL, изоляция — `apps/api/src/filters/builtin.test.ts`.
- Правка существующих тестов из-за четырёх встроенных у каждого проекта: `packages/db/src/saved-filters.test.ts` (ключи встроенных проверяются на сущности `contacts`; откат — без ручной вставки встроенного), `apps/api/src/saved-filters/filters.test.ts` и `legacy.test.ts` (берут встроенный, созданный триггером, вместо ручной вставки); строка `0042_builtin_filters` в списках миграций `packages/db/src/project-isolation.test.ts`, `packages/db/src/saved-filters.test.ts`, `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts`, `apps/api/src/deals/updated-at-touch.test.ts`, `apps/api/src/task-types/task-types.test.ts`.
- Решено без владельца, подтвердить (оркестратор, ранняя проверка 2026-12-04; пункт 4 «Что сделать»): API отдаёт хранимое украинское `name` и ключ `builtin`, название на языке интерфейса выбирает клиент через `builtinFilterName` из `@alpi/shared` — языка интерфейса пользователя у API нет.
- Раунд 1 (красный CI, run 47231172287, «vitest 1/6»): с разрешения оркестратора в `apps/api/src/filters/lists.test.ts` (файл тикета 16) изменён только тест «сохранённые фильтры: менеджеру для проекта — 403, тимлиду для проекта — 403, для своей команды — да»: встроенные фильтры проекта он проверяет видимыми у каждого участника и исключает из сравнения остальных. Мутант без исключения — exit 1 с ошибкой CI.
