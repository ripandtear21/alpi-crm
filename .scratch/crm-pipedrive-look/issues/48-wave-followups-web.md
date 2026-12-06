# Долги волны 04/29/36/37 в вебе: параметр closed списка, каркас, часовой пояс, люди задачи

Type: task
Status: done 2026-12-06T21:11Z
PR: #261
Branch: crm-pipedrive-look/48
Blocked by: 11
Risk: —
Source: разбиение тикета 47 (`47-wave-followups-lost-reason-and-list.md`, п. 4–7; подтверждено владельцем 2026-12-06); исходно — отчёт волны crm-pipedrive-look (тикеты 04, 29, 36, 37), 2026-12-05 — находки проверяющих и max-review PR #215 вне объёма тикетов. Блокирован тикетом 11: п. 4 правит ссылку listHref в `apps/web/src/routes/deals/kanban-page.tsx`, который правит тикет 11.

## Что сделать

1. **Параметр `closed` списка сделок (37).** Роутер (`validateSearch`) не разбирает `closed`; ссылка из канбана в список (`listHref`) его не переносит; предпросмотр редактора фильтра не получает `closed`.
2. **Каркас (29).** Глобальное правило `.app-layout__main h2` (`apps/web/src/layout/app-layout.css:242`) действует на все `h2` экранов; сузить до заголовка страницы.
3. **Часовой пояс проекта (04).** Клиент не получает часовой пояс проекта — даты форматируются в поясе браузера.
4. **Люди задачи (36).** Телефон и email в списке задач берутся только из `contactIds[0]`.

## Where in code

- `apps/web/src/router.tsx`, `apps/web/src/router.test.tsx` — п. 1
- `apps/web/src/routes/deals/kanban-page.tsx` (ссылка listHref), `apps/web/src/routes/deals/list/deals-list-page.tsx` и предпросмотр редактора фильтра — п. 1
- `apps/web/src/layout/app-layout.css` — п. 2
- `apps/web/src/format/format-provider.tsx`, `apps/web/src/format/format-provider.test.tsx` и ответ проекта на сервере — часовой пояс, п. 3
- `apps/web/src/routes/tasks/tasks-page.tsx`, `apps/web/src/routes/tasks/tasks-page.test.tsx` — п. 4
- тесты рядом
- Расширение (решение оркестратора 2026-12-06 после раннего ревью):
  - п. 1: `apps/web/src/routes/deals/list/list-view.tsx` (предпросмотр редактора — `previewFilter`), `apps/web/src/routes/deals/list/list-selection.ts` (тип `closed` — `'1' | undefined`), `apps/web/src/routes/deals/list/lists.test.tsx`;
  - п. 2: `apps/web/src/layout/app-layout-css.test.ts` (новый), `apps/web/src/routes/deals/kanban-css.test.ts` (ждал прежний селектор `.app-layout__main h2`; доработка после красного CI);
  - п. 3: `packages/shared/src/index.ts` (`ProjectSummary.timezone`), `apps/api/src/projects/projects.ts`, `apps/api/src/projects/projects.test.ts`, `apps/web/src/components/project-switcher/fake-projects-api.ts`; тесты, ждавшие моменты в поясе браузера: `apps/web/src/routes/deals/kanban-page.test.tsx`, `apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx`, `apps/web/src/routes/settings/audit-page.test.tsx`, `apps/web/src/routes/settings/history/history-page.test.tsx`;
  - п. 4 (телефон и email считает API): `apps/api/src/tasks/list.ts`, `apps/api/src/tasks/openapi.ts`, `apps/api/src/tasks/list-contact.test.ts`, `apps/web/src/routes/tasks/fake-tasks-screen-api.ts`, `apps/web/src/routes/tasks/tasks-screen-api.ts`. Правило: телефон и email — одного человека, первого по порядку `contactIds`, которого роль видит и у которого есть телефон или email (владелец подтвердит).
- Code story: `.scratch/crm-pipedrive-look/stories/48-wave-followups-web.md`

## Done when

- [ ] Тест роутера: `closed` в адресе списка разбирается и переносится из канбана.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/router.test.tsx` exit 0 · mac - · 4d44996e988aace8e20edb3d510e8e5df0775896
  - evidence: review pass · PR #261 · - - · f4701c2c149da6b3ecd97f3c9b40ea7b32e52022
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47701129433 · ci - · f4701c2c149da6b3ecd97f3c9b40ea7b32e52022

## Результат

Решение владельца 2026-12-06: телефон и email строки задачи — от одного контакта (первого видимого роли, у которого есть телефон или email) — подтверждено.
