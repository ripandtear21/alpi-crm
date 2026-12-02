# Итоги канбана и списка сделок в гривнах по курсу НБУ

Type: task
Status: claimed 2026-12-02T21:41Z
Branch: crm-rates/02
Blocked by: 01
Source: .scratch/crm-build/issues/08-payments-epic-scope.md (Ответы владельца (2026-12-02), пункты 3, 4, 5); .scratch/crm-rates/spec.md («Итоги»); .scratch/crm-mvp/issues/09-mvp-screens.md (пункт 3 — подсказка с разбивкой по валютам)

## Что сделать

1. API канбана: `pipelineAggregates` (`apps/api/src/deals/board.ts:527-549`) кроме `sums` по валютам отдаёт для каждого этапа `totalUah` = `Σ sums[валюта] × курс(валюта, сегодня)` — уже посчитанные базой суммы по валютам умножаются на два курса из `rateOn`, округление до копеек в конце; подзапроса курса на каждую сделку нет и общий для ответа `rateDate` (дата курса EUR/USD, по которому считали; `null`, если курсов нет — тогда `totalUah` нет). Типы ответа — `board.ts:94-98`; схема OpenAPI маршрута `GET /v1/pipelines/:id/aggregates` (`apps/api/src/deals/deals.ts:1438-1441`) — описать новые поля.
2. API списка: итог по текущему фильтру — тот же расчёт, что у канбана, по всем сделкам фильтра (не по странице). Отдаётся отдельным запросом рядом со счётчиком (`apps/api/src/deals/list-routes.ts:24`), например `GET /v1/deals/totals?filter=…`: `{ count, sums, totalUah, rateDate }`. Фильтр и охват роли — те же, что у `GET /v1/deals` (`readDealsQuery`, `board.ts:482`; `dealsWhere`).
3. Канбан: в шапке колонки (`apps/web/src/routes/deals/kanban-page.tsx:770-793`) — «≈ N ₴»; подсказка (title или всплывающее окно по дизайн-системе) — суммы по валютам и «курс НБУ на ДД.ММ.РРРР». Без курса — как сейчас по валютам и пометка «курс НБУ недоступний».
4. Список сделок: строка итогов под таблицей (`apps/web/src/routes/deals/list/deals-list-page.tsx`, `list-view.tsx`) — число сделок, «≈ N ₴» и та же подсказка; перечитывается при смене фильтра.
5. Переводы uk/ru — `apps/web/src/locales/{uk,ru}/deals.json`.

«Сегодня» — `todayIn(project.timezone)` из тикета 01: считается в обработчике маршрута и передаётся параметром в расчёт итогов и `rateOn`; тесты передают дату явно (подменённые часы), `current_date` базы не используется.

## Where in code

- `apps/api/src/deals/board.ts` — агрегаты канбана, итог списка
- `apps/api/src/deals/list-routes.ts` — маршрут итогов списка
- `apps/api/src/deals/deals.ts`, `apps/api/src/deals/openapi.ts` — схемы ответа
- `apps/api/src/rates/**` — только использование `rateOn` и `todayIn` из тикета 01 (правки — при необходимости)
- `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/deals/deals-api.ts`
- `apps/web/src/routes/deals/list/**`
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом: `apps/api/src/deals/board.test.ts`, `apps/web/src/routes/deals/kanban-page.test.tsx`, `apps/web/src/routes/deals/list/lists.test.tsx`

## Done when

- [ ] Тест API: этап с EUR-, USD- и UAH-сделками — `totalUah` равен сумме по курсам; `sums` по валютам не изменились; `rateDate` — дата курса.
- [ ] Тест правила выходных через API: «сегодня» — суббота, курс есть только на пятницу — итог по пятничному курсу.
- [ ] Тест без курсов: `totalUah` нет, `rateDate: null`, ответ `200`.
- [ ] Тест итога списка: совпадает с итогом колонки канбана того же этапа и фильтра; сделки вне охвата роли (`own`) в итог не входят.
- [ ] Тест красный на мутанте: если итог списка считается без фильтра охвата, тест охвата падает (проверено один раз, результат в «Результат»).
- [ ] Тесты экрана: шапка колонки и строка итогов списка показывают «≈ N ₴» и подсказку с валютами и датой; без курса — суммы по валютам и пометка.
- [ ] `pnpm verify` зелёный.

## Результат
