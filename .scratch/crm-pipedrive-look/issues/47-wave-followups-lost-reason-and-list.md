# Долги волны 04/23/29/36/37: свободная причина проигрыша вне API, список и каркас

Type: task
Status: open
Blocked by: None — can start immediately
Risk: —
Source: отчёт волны crm-pipedrive-look (тикеты 04, 23, 29, 36, 37), 2026-12-05 — находки проверяющих и max-review PR #215 вне объёма тикетов

## Что сделать

1. **Свободная причина проигрыша (23) там, где читают только `lost_reason_id`.**
   - CSV-экспорт сделок: `apps/api/src/export/deals.ts:88` — столбец причины пуст у сделки со свободной причиной; выводить `lost_reason_text`, комментарий — отдельным столбцом.
   - Сортировка по причине на канбане и в списке: `apps/api/src/deals/board.ts:456` — сделки со свободной причиной сортируются как без причины.
   - Зарезервированные коды полей: `packages/shared/src/fields/index.ts:116` — добавить коды новых полей сделки (`lost_reason_text`, `lost_comment`), чтобы пользовательское поле не заняло их.
2. **Схема проигрыша строже разбора тела (23, max-review).** `apps/api/src/deals/openapi.ts:496,500` — `.max(200)` / `.max(2000)` проверяют длину до обрезки пробелов: причина из 200 символов с пробелом по краю через ключ API — 400, через сессию — принята (правило `openapi.ts:18`). Вынести `MAX_LOST_REASON_TEXT_LENGTH` и `MAX_LOST_COMMENT_LENGTH` в `apps/api/src/deals/store.ts` (как `MAX_TITLE_LENGTH`), брать в `deals.ts` и `openapi.ts`, в схему — `.trim()`.
3. **Откат миграции 0048 (23, max-review).** `packages/db/migrations/0048_deal_lost_comment.ts:17-18,44-50` — комментарий обещает «данные не теряются молча», а `down` молча удаляет `lost_comment` у сделок с причиной из справочника. Исправить комментарий (или отказывать в откате при непустых комментариях).
4. **Параметр `closed` списка сделок (37).** Роутер (`validateSearch`) не разбирает `closed`; ссылка из канбана в список (`listHref`) его не переносит; предпросмотр редактора фильтра не получает `closed`.
5. **Каркас (29).** Глобальное правило `.app-layout__main h2` (`apps/web/src/layout/app-layout.css:242`) действует на все `h2` экранов; сузить до заголовка страницы.
6. **Часовой пояс проекта (04).** Клиент не получает часовой пояс проекта — даты форматируются в поясе браузера.
7. **Люди задачи (36).** Телефон и email в списке задач берутся только из `contactIds[0]`.

## Where in code

- `apps/api/src/export/deals.ts`, `apps/api/src/deals/board.ts`, `packages/shared/src/fields/index.ts`
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/store.ts`, `apps/api/src/deals/deals.ts`
- `packages/db/migrations/0048_deal_lost_comment.ts`
- `apps/web/src/router.tsx`, `apps/web/src/routes/deals/**`
- `apps/web/src/layout/app-layout.css`
- `apps/web/src/format/**`, `apps/api/src/projects/**` — часовой пояс
- `apps/web/src/routes/tasks/**`
- тесты рядом

Тикет большой: перед стартом разбить на отдельные тикеты по пунктам (1–3 — API, 4–7 — веб).

## Done when

- [ ] Тест экспорта: сделка со свободной причиной и комментарием — причина и комментарий в CSV.
- [ ] Тест сортировки: сделки со свободной причиной сортируются по тексту причины.
- [ ] Тест API: причина из 200 символов с пробелом по краю принимается и ключом, и сессией.
- [ ] Тест роутера: `closed` в адресе списка разбирается и переносится из канбана.
- [ ] `pnpm verify` зелёный.

## Результат
