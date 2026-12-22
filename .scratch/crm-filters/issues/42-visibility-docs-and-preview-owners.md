# Описание видимости фильтра проекта в API и быстрые фильтры в предпросмотре задач

Type: task
Status: done 2026-12-22T13:21Z
PR: #398
Branch: crm-filters/42
Blocked by: None — can start immediately
Risk: —
Source: находки проверяющих crm-filters/41 (PR #216) и crm-filters/39 (PR #218), 2026-12-05

## Что сделать

1. **OpenAPI (41).** `apps/api/src/saved-filters/openapi.ts:214` (`POST /v1/filters`) и `:230` (`PATCH`) — дописать, что видимость `project` у пользователя ставит и снимает только администратор (руководитель получит 403); у ключа API — как раньше.
2. **Комментарии прав (41).** `packages/shared/src/permissions.ts:52-53`, `:259-261` — комментарии про `shared_filters` и шаблоны ролей говорят, что фильтр проекта сохраняет роль с охватом «все» или руководитель; привести к решению 2026-12-05.
3. **Признак администратора (41).** Меню считает администратором роль со всеми правами (`apps/web/src/components/filter-menu/selection.ts:102-111`, `shortcut:`): роль, которой вручную включили все права, видит «Увесь проєкт» и получает 403. Отдавать признак администратора в `GET /project/access` и брать его в меню.
4. **Предпросмотр фильтра задач (39).** `apps/web/src/routes/tasks/tasks-page.tsx:420` — предпросмотр не учитывает быстрые фильтры списка («Власники», период): при «Власники: Я» его число расходится со списком.

## Where in code

- `apps/api/src/saved-filters/openapi.ts`
- `packages/shared/src/permissions.ts`
- `apps/api/src/roles/access.ts` и маршрут доступа к проекту
- `apps/web/src/components/filter-menu/selection.ts`
- `apps/web/src/routes/tasks/tasks-page.tsx`
- тесты рядом (пути тестов добавит оркестратор перед стартом)

## Done when

- [ ] Тест меню: роль со всеми правами, но не администратор — «Увесь проєкт» нет; администратор — есть.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/list-menu.test.tsx` exit 0 · mac - · c8a30c69db330975f8fdd08958792ddb2d9afbe8
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/filter-menu/selection.test.ts` exit 0 · mac - · c8a30c69db330975f8fdd08958792ddb2d9afbe8
  - evidence: review pass · PR #398 · - - · d4fd85dc0bf3160dc0c96e76eb7e8d3503951c69
- [ ] Тест экрана задач: при «Власники: Я» число предпросмотра равно числу списка.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/tasks/tasks-page.test.tsx` exit 0 · mac - · c8a30c69db330975f8fdd08958792ddb2d9afbe8
  - evidence: review pass · PR #398 · - - · d4fd85dc0bf3160dc0c96e76eb7e8d3503951c69
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/51064554471 · ci - · d4fd85dc0bf3160dc0c96e76eb7e8d3503951c69

## Результат

Ни один из четырёх пунктов до тикета исправлен не был; номера строк в тексте тикета устарели.

- **П. 1, OpenAPI.** Описания `POST /v1/filters` и `PATCH /v1/filters/{id}` говорят: видимость `project` у пользователя ставит и снимает только администратор проекта, остальным, и руководителю, — `403 PERMISSION_DENIED`; у ключа API — «общие фильтры» и охват сделок «все», как раньше. Правила сервера не менялись.
- **П. 2, комментарии** `shared_filters` и `ROLE_TEMPLATES` в `packages/shared/src/permissions.ts` приведены к решению 2026-12-05; ссылка на несуществующий `apps/api/src/filters/saved.ts` заменена на `apps/api/src/saved-filters/store.ts`.
- **П. 3, признак администратора.** `GET /project/access` отдаёт `isAdmin` — роль самого пользователя в текущем проекте. Маршрут — `apps/api/src/projects/projects.ts`; `apps/api/src/roles/access.ts` менять не понадобилось, `isAdmin` там уже был. `allowedVisibilities` берёт этот признак; определения администратора по «все права включены» в `apps/web` больше нет, других таких мест не нашлось.
- Администратора ещё определяет `isAdmin` в `apps/web/src/routes/settings/api-keys-api.ts` (откат ключа, пункт «Синхронізація з Pipedrive»): по своей роли из `GET /members` и `GET /roles`, а не по набору прав. Ошибки там нет, код не изменён; в комментарии убрано утверждение, что признак отдаёт только `GET /roles`.
- **П. 4, предпросмотр задач.** Предпросмотр учитывает быстрый фильтр («Сьогодні», «Прострочено», свой период и другие), чипы типов и быстрые условия «Додати умову» — так же, как список.
- **Решено без владельца, подтвердить:** условие «Власники: Я» (и команда) из меню в предпросмотр не добавляется. «Застосувати» и «Зберегти» заменяют им выбор меню (`spec.md`, «Меню «Фільтр»»), и список после них показывает задачи всех. Число предпросмотра при «Власники: Я» равно числу списка после «Застосувати» и после «Зберегти», а не числу списка до них. Так же считает предпросмотр сделок (тикет 36, `previewTree`). Если добавить владельца, число совпадёт со списком до применения и разойдётся после.
