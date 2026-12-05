# Видимость фильтра проекта меняет только администратор

Type: task
Status: open
PR:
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
- [ ] Тест меню: «Увесь проєкт» в выборе видимости только у администратора.
- [ ] `pnpm verify` зелёный.

## Результат
