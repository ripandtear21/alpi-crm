# Тимлид сохраняет общий фильтр из интерфейса, «Моя команда» в форме, администратор видит фильтры всех команд

Type: task
Status: done 2026-12-05T18:05Z
PR: #205
Branch: crm-filters/31
Risk: high
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 1 «блокирует»; решение владельца «в»); .scratch/crm-filters/spec.md («API», «Ключ API и видимость»; «Приёмка владельцем», шаги 6 и 9)

## Что сделать

Приоритет: **блокирует** приёмку (шаг 6 сценария «Приёмка владельцем»).

Что видел владелец (стенд main b9e816a, `pnpm seed`): тимлид Артем Сидоренко — право «общие фильтры» (`shared_filters`), охват сделок «команда» — открывает стартовый «Усі відкриті без задач», карандаш «Змінити» есть (`canEdit: true`), но «Зберегти» без изменений даёт «Не вдалося зберегти фільтр.», `PATCH /v1/filters/:id` → `403 PERMISSION_DENIED`. Тот же `PATCH` только с названием или только с условиями — `200`; с `{"visibility":"project"}` — `403`. Форма всегда отправляет видимость. В выборе видимости у тимлида — «Тільки я» и «Увесь проєкт», «Моя команда» нет.

Причины в коде:

- `apps/api/src/saved-filters/service.ts:293-296` — если в теле есть `visibility`, вызывается `placement()` даже когда видимость и команда не меняются; для `project` он требует `sharesWithProject` (`store.ts:161-166`: «общие фильтры» и охват сделок «все»), которого у тимлида нет.
- `apps/web/src/components/filter-menu/selection.ts:95-105` (`allowedVisibilities`) предлагает «Моя команда» по признаку «в проекте есть команды» — список из `GET /v1/teams`, который менеджеру и тимлиду отвечает `403` (тикет 33). Свою команду клиент не знает: `ProjectAccess` (`packages/shared/src/index.ts:39`, ответ `GET /api/project/access` — `apps/api/src/projects/projects.ts:99`) несёт только `userId` и `permissions`. «Увесь проєкт» у тимлида в списке только потому, что форма добавляет текущую видимость фильтра (`save-filter-form.tsx:50-52`).

Решение владельца «в» (2026-12-05, дословно): «администратор видит фильтры всех команд, чужие личные скрыты, как в Pipedrive». Сейчас `visibleTo` (`store.ts:99-109`) показывает пользователю `project`, свои и фильтры своей команды; администратор без команды получает `404` на командные фильтры и поэтому не может их изменить, хотя `canEditFilter` (`store.ts:191`) разрешает ему любой.

1. **PATCH без изменения видимости.** Видимость и команда, совпадающие с сохранёнными, — не изменение: права на них не проверяются, запрос проходит по `canEditFilter`. Смена видимости проверяется как сейчас (`placement`). Тимлид с «общими фильтрами» меняет название и условия стартового фильтра `project`, даже когда тело несёт `visibility: "project"`; перевести свой фильтр в `project` он по-прежнему не может (`403`).
2. **«Моя команда» по своей команде.** `GET /api/project/access` отдаёт `teamId` пользователя в проекте (`null` — без команды); тип `ProjectAccess` — вместе с ним. `allowedVisibilities` принимает команду пользователя вместо признака «в проекте есть команды»: «Моя команда» — с «общими фильтрами» и своей командой. Вызовы — `list-view.tsx:287`, `kanban-page.tsx:530`, `tasks-page.tsx:290` (по одной строке).
3. **Администратор видит фильтры всех команд** (решение «в»): `visibleTo` для администратора проекта — `project`, свои личные, `team` любой команды проекта; чужие личные (пользователей и ключей API) скрыты — `404`, как сейчас. Смотрящему (`SavedFilterViewer`, `savedFilterViewer` — `store.ts:84-96`) нужен признак администратора. Это же правило действует для `filter_id` в `/v1/deals`, `/v1/contacts`, `/v1/organizations`, `/v1/tasks` (они берут `findVisibleFilter`). Ключ API — без изменений: `project` и свои.
4. **Меню.** Командные фильтры чужих команд у администратора — во вкладке «Фільтри» с подписью видимости «Моя команда» и названием команды в подсказке или подписи (переводы `filters`, uk и ru).

## Where in code

- `apps/api/src/saved-filters/service.ts`, `apps/api/src/saved-filters/store.ts` и тесты `apps/api/src/saved-filters/filters.test.ts`, `starter.test.ts`, `api-key.test.ts`
- `apps/api/src/projects/projects.ts` (ответ `/access`) и его тест; `packages/shared/src/index.ts` (`ProjectAccess`)
- `apps/web/src/components/filter-menu/selection.ts`, `selection.test.ts`, `save-filter-form.tsx`, `filter-menu.tsx` (подпись чужой команды), `filter-menu.test.tsx`
- одна строка вызова `allowedVisibilities` в `apps/web/src/routes/deals/list/list-view.tsx`, `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/tasks/tasks-page.tsx`; фейковые API тестов, где строится `ProjectAccess`: `apps/web/src/components/filter-menu/fake-filter-menu-api.ts`, `apps/web/src/routes/deals/list/fake-lists-api.ts`, `apps/web/src/routes/deals/fake-deals-api.ts`, `apps/web/src/routes/deals/$dealId/fake-deal-card-api.ts`, `apps/web/src/routes/tasks/fake-tasks-screen-api.ts`, `apps/web/src/routes/tasks/calendar/fake-calendar-api.ts`, `apps/web/src/routes/settings/fields/fake-fields-api.ts`, `apps/web/src/routes/settings/intake-sources/fake-intake-sources-api.ts`, `apps/web/src/routes/settings/webhooks/fake-webhooks-api.ts`
- тест клиента экрана списка сделок (форма «Зберегти» и сохранение стартового фильтра из редактора): `apps/web/src/routes/deals/list/list-menu.test.tsx`
- `apps/web/src/locales/uk/filters.json`, `apps/web/src/locales/ru/filters.json`

## Done when

- [ ] Тест API: тимлид (`shared_filters`, охват «команда») — `PATCH` стартового фильтра с `{"name", "conditions", "visibility": "project"}` → `200`, название и условия изменены; тот же тимлид — `PATCH` своего личного фильтра на `visibility: "project"` → `403`; менеджер без `shared_filters` — `PATCH` стартового → `403`.
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/api-key.test.ts apps/api/src/saved-filters/filters.test.ts apps/api/src/projects/projects.test.ts` exit 0 (starter.test.ts, тест «тимлид сохраняет стартовый из формы») · mac - · f607bcfd920c4d08f65e43c5f512e85796d32c4c
  - evidence: review pass · PR #205 · - - · 526753e1284732728a9e1e50881baa3035c8020c
- [ ] Тест API (решение «в»): администратор без команды видит в `GET /v1/filters?type=deals` командные фильтры обеих команд, `GET /v1/filters/:id`, `PATCH` и `DELETE` такого фильтра — `200`/`204`, `GET /v1/deals?filter_id=` — `200`; чужой личный фильтр пользователя и личный фильтр ключа API — `404` для администратора; менеджер другой команды — по-прежнему `404`; ключ API — по-прежнему только `project` и свои.
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/api-key.test.ts` exit 0 (filters.test.ts «администратор без команды видит командные фильтры обеих команд»; api-key.test.ts «ключ с ролью администратора») · mac - · f607bcfd920c4d08f65e43c5f512e85796d32c4c
  - evidence: review pass · PR #205 · - - · 526753e1284732728a9e1e50881baa3035c8020c
- [ ] Тест: `GET /api/project/access` отдаёт `teamId` своей команды и `null` без команды; изоляция проектов — команда из другого проекта не возвращается.
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/projects/projects.test.ts` exit 0 («/project/access отдаёт команду пользователя») · mac - · f607bcfd920c4d08f65e43c5f512e85796d32c4c
  - evidence: review pass · PR #205 · - - · 526753e1284732728a9e1e50881baa3035c8020c
- [ ] Тест клиента: у тимлида с командой и «общими фильтрами» в форме «Зберегти» есть «Моя команда»; у пользователя с «общими фильтрами» без команды — нет; у менеджера без права — только «Тільки я»; сохранение стартового фильтра тимлидом из редактора проходит без ошибки (фейковый API отвечает, как сервер после п. 1).
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 apps/web/src/components/filter-menu/selection.test.ts apps/web/src/components/filter-menu/filter-menu.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx` exit 0 · mac - · f607bcfd920c4d08f65e43c5f512e85796d32c4c
  - evidence: review pass · PR #205 · - - · 526753e1284732728a9e1e50881baa3035c8020c
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47550718384 · ci - · 526753e1284732728a9e1e50881baa3035c8020c

Проверка: линза безопасности (`security`) — видимость фильтров администратору, чужие личные фильтры не раскрываются, `filter_id` не расширяет охват.

## Результат
