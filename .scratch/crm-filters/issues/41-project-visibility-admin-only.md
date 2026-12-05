# Видимость фильтра проекта меняет только администратор

Type: task
Status: done 2026-12-05T23:15Z
PR: #216
Branch: crm-filters/41
Risk: —
Blocked by: None — can start immediately
Source: решение владельца 2026-12-05 (вопрос 1: «тимлид может менять условия общего фильтра проекта, но не его видимость — видимость фильтра проекта меняет только администратор»); `31-shared-filter-team-lead-visibility.md`; .scratch/crm-filters/spec.md («Видимость фильтра проекта»)

## Что сделать

1. **API.** Сделать фильтр видимым всему проекту (`visibility: "project"` при создании или изменении) и убрать видимость `project` у фильтра может только администратор проекта с «общими фильтрами». Сейчас это может любой с «общими фильтрами» и охватом сделок «все» (`sharesWithProject`, `apps/api/src/saved-filters/store.ts:177-182`). Изменение названия и условий фильтра проекта без смены видимости — как после тикета 31 (тимлид с «общими фильтрами» может). Фильтр ключа API — без изменений.
2. **Меню.** «Увесь проєкт» в выборе видимости — только администратору (`allowedVisibilities`, `apps/web/src/components/filter-menu/selection.ts`); у фильтра, который уже `project`, неадминистратор видит текущую видимость, но сменить её не может.
3. В «Результат» — какие роли `pnpm seed` теряют право делать фильтр проекта (если такие есть).

## Where in code

- `apps/api/src/saved-filters/store.ts`, `service.ts`, `filters.test.ts`
- `apps/web/src/components/filter-menu/selection.ts`, `save-filter-form.tsx` и тесты рядом
- `.scratch/crm-filters/stories/41-project-visibility-admin-only.md` — Code story PR

## Done when

- [ ] Тест API: неадминистратор с «общими фильтрами» и охватом «все» — `403` на создание фильтра `project` и на смену видимости на `project` и с `project`; администратор — `200`; тимлид меняет условия фильтра проекта — `200`.
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 --hookTimeout=400000 apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/favorites.test.ts apps/api/src/saved-filters/api-key.test.ts apps/api/src/saved-filters/columns.test.ts` exit 0 (filters.test.ts «видимость проекта ставит и снимает только администратор») · mac - · 425648e19d9e1416e4d4dd365b038701fd81afbd
  - evidence: review pass · PR #216 · - - · 99f988d5f28fce4d1a8d624094385af566afec63
- [ ] Тест меню: «Увесь проєкт» в выборе видимости только у администратора.
  - evidence: test-run pass · `pnpm vitest run --testTimeout=60000 apps/web/src/components/filter-menu/selection.test.ts apps/web/src/components/filter-menu/save-filter-form.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · 425648e19d9e1416e4d4dd365b038701fd81afbd
  - evidence: review pass · PR #216 · - - · 99f988d5f28fce4d1a8d624094385af566afec63
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47576469184 · ci - · 99f988d5f28fce4d1a8d624094385af566afec63

## Результат

- **Роли `pnpm seed`, которые теряют право делать фильтр проекта: ни одной.** Участники seed — администратор (`apps/api/src/seed/plan.ts:187`), тимлиды и менеджеры (`plan.ts:198`); у тимлидов и менеджеров охват сделок не «все», и фильтр проекта они не сохраняли и до тикета. Право теряет шаблон роли «Керівник» (`head`: «общие фильтры» и охват «все»), но участников с этой ролью seed не создаёт. Ключ API seed с ролью «Керівник» (`SEED_API_KEY_ROLE`, `apps/api/src/seed/history-plan.ts:32`) право сохраняет: правила ключа тикет не меняет. Фильтры проекта seed пишет с автором-администратором (`apps/api/src/seed/filters-plan.ts:160`).
- Меню: признака «администратор» в `GET /project/access` нет, поэтому `allowedVisibilities` считает администратором роль со всеми правами (так сервер отдаёт права администратора). Роль, которой вручную включили все права, увидит «Увесь проєкт» и получит `403` — комментарий `shortcut:` в `apps/web/src/components/filter-menu/selection.ts`.
