# Итоги канбана и списка сделок в гривнах по курсу НБУ

Type: task
Status: done 2026-12-02T22:20Z
PR: #97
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/board.test.ts` exit 0 · mac - · e6ca6ef00f40d52c84401be8b72ca12ef7789034
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] Тест правила выходных через API: «сегодня» — суббота, курс есть только на пятницу — итог по пятничному курсу.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/board.test.ts` exit 0 · mac - · e6ca6ef00f40d52c84401be8b72ca12ef7789034
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] Тест без курсов: `totalUah` нет, `rateDate: null`, ответ `200`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/board.test.ts` exit 0 · mac - · e6ca6ef00f40d52c84401be8b72ca12ef7789034
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] Тест итога списка: совпадает с итогом колонки канбана того же этапа и фильтра; сделки вне охвата роли (`own`) в итог не входят.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/board.test.ts` exit 0 · mac - · e6ca6ef00f40d52c84401be8b72ca12ef7789034
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] Тест красный на мутанте: если итог списка считается без фильтра охвата, тест охвата падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/board.test.ts` exit 1 на мутанте охвата all в board.ts:686, exit 0 без него · mac - · 0d40ce4
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] Тесты экрана: шапка колонки и строка итогов списка показывают «≈ N ₴» и подсказку с валютами и датой; без курса — суммы по валютам и пометка.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · 0d40ce4
  - evidence: review pass · PR #97 · - - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm test` exit 0 (1621 тест), lint и typecheck — `gate fast` exit 0 · mac - · 0d40ce4
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46980456629 · ci - · 6f8a8f835e475b3cdaca011809d1ed1a96380b5c

## Результат

- API: `apps/api/src/deals/board.ts` — `projectToday` (дата в `project.timezone`), `uahRates` (курсы EUR и USD через `rateOn`), `uahTotal` (точный расчёт в копейках, половина копейки — от нуля), `StageAggregate.totalUah` и `PipelineAggregates.rateDate` в агрегатах канбана, `dealTotals` — итог списка. Маршрут `GET /v1/deals/totals` — `apps/api/src/deals/list-routes.ts`, ответ `{ count, sums, totalUah?, rateDate }`. «Сегодня» оба обработчика считают сами и передают параметром.
- Итога в гривнах нет, если на «сегодня» нет хотя бы одного из курсов EUR и USD: тогда `rateDate: null` у всего ответа. Если даты курсов EUR и USD разошлись, `rateDate` — более ранняя из двух.
- Экран: компонент `UahTotal` (`apps/web/src/routes/deals/list/uah-total.tsx`) — в шапке колонки канбана и в строке итогов под списком сделок (`DealTotalsRow` в `deals-list-page.tsx`, проп `footer` у `ListView`). Подсказка — атрибут `title` и тот же текст скрыто для скринридера. Переводы — ключи `totals.*` в `apps/web/src/locales/{uk,ru}/deals.json`.
- Схему OpenAPI не описывали: маршруты `/v1/pipelines/:id/aggregates` и `/v1/deals/totals` работают только по сессии и в `/v1/openapi.json` не входят, а курсы через `/v1` не отдаются (спецификация, «Решено без владельца»). Решение оркестратора на раннем ревью 2026-12-02.
- Правка вне списка файлов: `apps/web/src/routes/deals/fake-deals-api.ts` (подставной API канбана для тестов) — поле `rates`, `rateDate` и `totalUah` в агрегатах. Принята оркестратором на раннем ревью.
- Мутант (проверено 2026-12-02, один прогон): в `apps/api/src/deals/board.ts:686` охват роли в `dealTotals` заменён на «все» (`dealsWhere(eb, { ...ctx, scope: { ...ctx.scope, read: 'all' } }, …)`). `pnpm vitest run apps/api/src/deals/board.test.ts` завершился с кодом 1: упал ровно тест «менеджер "свои": сделки коллеги в итог списка не входят» (`expected { count: 5, … } to deeply equal { count: 3, … }`). Остальные 20 тестов файла зелёные; мутант откачен.
