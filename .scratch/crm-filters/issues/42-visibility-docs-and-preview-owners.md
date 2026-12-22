# Описание видимости фильтра проекта в API и быстрые фильтры в предпросмотре задач

Type: task
Status: claimed 2026-12-22T12:42Z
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
- [ ] Тест экрана задач: при «Власники: Я» число предпросмотра равно числу списка.
- [ ] `pnpm verify` зелёный.

## Результат
