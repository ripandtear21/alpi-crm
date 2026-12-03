# Фильтр списка и канбана сделок не сбрасывается после перехода в карточку сделки

Type: task
Status: claimed 2026-12-03T11:52Z
Branch: crm-filters/12
Blocked by: —
Source: замечание владельца из приёмки crm-rates 2026-12-03 («фильтр списка сделок сбрасывается после перехода в карточку сделки и обратно — должен сохраняться»); docs/product/critic/crm-filters-2026-12-03.md (возражение 2 — выделить в тикет волны 1); .scratch/crm-filters/spec.md («Меню «Фільтр»» — выбор сохраняется в адресе и `localStorage`, решение владельца 2026-12-03); начинать после слияния тикетов исправления задач `crm-tasks/14` и `crm-tasks/15` (решение владельца 2026-12-03 «тикеты исправления задач перед фильтрами»; `crm-tasks/15` правит `apps/web/src/routes/deals/list/**`) (см. spec.md, первый абзац)

## Что сделать

Только экраны, без API и без нового меню (его подключает тикет 08 и добавляет в адрес `filter_id`, `team`, `q`):

1. Список сделок: фильтр сейчас живёт в `useState(initialFilter)` (`apps/web/src/routes/deals/list/list-view.tsx:134`) и читается из адреса только при открытии (`deals-list-page.tsx:200`, `dealFilterFromSearch` — `filter-options.ts:42`). Каждое изменение фильтра пишет его в параметр адреса `filter` (JSON, тот же формат, что у API) с заменой записи истории (`replace`, без новой записи на каждое условие); сортировка — тоже в адрес. `list-view.tsx` общий со списками контактов и организаций: запись в адрес — через необязательное свойство (`onFilterChange`), поведение их списков не меняется.
2. Канбан (`apps/web/src/routes/deals/kanban-page.tsx`): фильтр (`useState(EMPTY_FILTER)`, строка 226) и ответственный (218) — в параметрах адреса `filter`, `owner` рядом с `pipeline` (маршрут `dealsRoute`, `apps/web/src/router.tsx:273`).
3. Последний выбор (фильтр, ответственный) — ещё и в `localStorage` на пользователя, проект и экран, как воронка (`kanban-page.tsx:79`): переход по меню «Угоди» без параметров восстанавливает его. Параметры адреса важнее `localStorage`.
4. Список ↔ канбан: ссылка «Список» (`listHref`, `kanban-page.tsx:344`) уже переносит фильтр; обратная ссылка из списка на канбан — тоже с фильтром и воронкой.
5. Негодный фильтр в адресе (старая закладка) — молча без фильтра, как сейчас (`filter-options.ts:36-41`).

## Where in code

- `apps/web/src/routes/deals/list/deals-list-page.tsx`, `apps/web/src/routes/deals/list/list-view.tsx`
- `apps/web/src/routes/deals/kanban-page.tsx`
- `apps/web/src/router.tsx` — параметры адреса `dealsRoute`, `dealsListRoute`
- тесты рядом; `e2e/**` — прогон Playwright

## Done when

- [ ] Тест экрана списка: изменение фильтра пишет `filter` в адрес без новой записи истории; открытие списка с этим адресом даёт тот же фильтр и сортировку.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · efb83a5156c38307d6be67db1e5ff81cdcc05b89
- [ ] Тест экрана канбана: фильтр и ответственный — в адресе; переход по «Угоди» без параметров восстанавливает их из `localStorage`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · efb83a5156c38307d6be67db1e5ff81cdcc05b89
- [ ] Прогон Playwright: в списке задать фильтр «Етап = …» и «Статус = Відкрита», открыть сделку, нажать «назад» браузера — фильтр и строки на месте; то же на канбане; переход список ↔ канбан сохраняет фильтр.
  - evidence: test-run pass · `pnpm e2e e2e/crm-rates-acceptance.spec.ts` exit 0 (steps 3-5) · mac - · efb83a5156c38307d6be67db1e5ff81cdcc05b89
- [ ] Тест: списки контактов и организаций ведут себя как раньше (их тесты не меняются).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts apps/web/src/routes/organizations apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · efb83a5156c38307d6be67db1e5ff81cdcc05b89
- [ ] `pnpm verify` зелёный; `pnpm e2e` для нового прогона зелёный (вывод с кодом выхода приложен к отчёту).

## Результат
