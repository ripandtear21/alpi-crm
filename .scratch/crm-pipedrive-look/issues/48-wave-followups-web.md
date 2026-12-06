# Долги волны 04/29/36/37 в вебе: параметр closed списка, каркас, часовой пояс, люди задачи

Type: task
Status: claimed 2026-12-06T20:15Z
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

## Done when

- [ ] Тест роутера: `closed` в адресе списка разбирается и переносится из канбана.
- [ ] `pnpm verify` зелёный.

## Результат
