# Фильтр списка и канбана сделок не сбрасывается после перехода в карточку сделки

Type: task
Status: done 2026-12-03T14:46Z
PR: #131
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
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b3a3e7f2d1cd044795a465eb7b7f7b472ae65dc6
  - evidence: review pass · PR #131 · - - · 38a7e72aa64f5c3fadc5925adc4dfd6eeeb746dd
- [ ] Тест экрана канбана: фильтр и ответственный — в адресе; переход по «Угоди» без параметров восстанавливает их из `localStorage`.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · b3a3e7f2d1cd044795a465eb7b7f7b472ae65dc6
  - evidence: review pass · PR #131 · - - · 38a7e72aa64f5c3fadc5925adc4dfd6eeeb746dd
- [ ] Прогон Playwright: в списке задать фильтр «Етап = …» и «Статус = Відкрита», открыть сделку, нажать «назад» браузера — фильтр и строки на месте; то же на канбане; переход список ↔ канбан сохраняет фильтр.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47123542942 · ci - · 38a7e72aa64f5c3fadc5925adc4dfd6eeeb746dd
- [ ] Тест: списки контактов и организаций ведут себя как раньше (их тесты не меняются).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts apps/web/src/routes/organizations apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b3a3e7f2d1cd044795a465eb7b7f7b472ae65dc6
  - evidence: review pass · PR #131 · - - · 38a7e72aa64f5c3fadc5925adc4dfd6eeeb746dd
- [ ] `pnpm verify` зелёный; `pnpm e2e` для нового прогона зелёный (вывод с кодом выхода приложен к отчёту).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47123542942 · ci - · 38a7e72aa64f5c3fadc5925adc4dfd6eeeb746dd

## Результат

Доработка после красного CI (PR #131, задание «e2e (Playwright)»):

- **Сценарии приёмки опирались на прежнее поведение.** Раньше список сделок по адресу без параметров открывался без фильтра. Теперь он открывается с последним фильтром пользователя в проекте — так требуют пункт 3 этого тикета и spec.md («Выбор сохраняется»: в `localStorage` на пользователя, проект и экран). В `e2e/acceptance.spec.ts` шаг 5 дважды открывает `/p/alpi/deals/list` и добавляет условия; при втором открытии к ним добавлялся фильтр первого прохода. В итоге получалось «Виграна» и «Програна» одновременно, и строк не было. Шаг 7 продолжал фильтр шага 5. В `e2e/fields-acceptance.spec.ts` шаг 4 ждал при повторном открытии все сделки. Эти шаги теперь сбрасывают фильтр кнопкой «Скинути» (новая функция `resetFilter` в `e2e/support/app.ts`). Шаг 4 сначала проверяет, что список помнит фильтр, а шаг 7 — что открылся с фильтром шага 5.
- **Ошибка в коде нашлась в шаге 6 `e2e/fields-acceptance.spec.ts`.** Запомненный фильтр с условием по полю, которое потом убрали в архив, сервер отклоняет (422 `CUSTOM_FIELD_UNKNOWN`). Список при каждом открытии показывал «Не вдалося завантажити список», пока память браузера не очистят. Теперь вид, с которым открылись список или канбан (из адреса или из памяти), при отказе сервера 400 или 422 молча сбрасывается, как негодный фильтр в адресе (пункт 5). Фильтр, который пользователь собрал на экране сам, не сбрасывается: остаётся сообщение об ошибке, как раньше.
