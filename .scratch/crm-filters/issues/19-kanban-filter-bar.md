# Канбан как в Pipedrive: меню «Фільтр», строка закреплённых, «Сортувати за», «Додати умову», «Показати закриті угоди»

Type: task
Status: done 2026-12-05T01:24Z
PR: #184
Branch: crm-filters/19
Blocked by: 07, 08, 14, 24
Source: решения владельца 2026-12-03 (запрос на эпик crm-filters, пункты 1, 2; ответ на вопросы спецификации 5 — канбан как в Pipedrive); .scratch/crm-filters/spec.md («Меню «Фільтр»» — канбан); docs/research/pipedrive-filters.md («Канбан»); ответ владельца 2026-12-03 «сортировка канбана по умолчанию — как в Pipedrive» (spec.md, ответ 13; docs/research/pipedrive.md:159, :166 — по дате следующей активности); выделено из тикета 08; после 14 — оба правят `kanban-page.tsx`

## Что сделать

Канбан `apps/web/src/routes/deals/kanban-page.tsx`, вид — как панель канбана нашего Pipedrive:

1. Меню тикета 07 вместо выпадающего «Відповідальний» (318-336) и кнопки фильтра (339); выбор воронки на месте (302); счётчик «N угод» — сумма колонок по текущему выбору.
2. Под панелью — строка закреплённых фильтров (компонент тикета 07): нажатие выбирает фильтр.
3. «Сортувати за: …» и стрелка направления, как в нашем Pipedrive: поля и сохранённый выбор — из тикета 24 (выбор запоминается за пользователем на сервере, не в `localStorage`); по умолчанию «Створено», новые сверху (ответ владельца 2026-12-03, spec.md, ответ 13).
4. «Додати умову» — компонент тикета 07 поверх выбора.
5. Ссылка «Показати закриті угоди» — в колонках и открытые, и выигранные, и проигранные (`status=any`); повторное нажатие — «Сховати закриті угоди». Без неё и без условия по статусу — только открытые (правило умолчания — тикет 05); с условием по статусу в фильтре — как велит условие. Выигранные и проигранные карточки не перетаскиваются: открыть заново — в карточке сделки; у них отметка статуса.
6. Выбор (фильтр, владелец, быстрые условия, сортировка, «закриті») — в параметрах адреса, которые добавил тикет 08 (`filter_id`, `owner`, `team`, `q`, `sort`, `closed`), и в `localStorage`, как воронка (`kanban-page.tsx:79`); сортировка — ещё и в настройке пользователя (тикет 24), она главнее `localStorage`. `apps/web/src/router.tsx` не трогать.
7. Переводы — `deals` (uk, ru).

## Where in code

- `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/deals/kanban.css`
- `apps/web/src/routes/deals/deals-api.ts`, `apps/web/src/routes/deals/fake-deals-api.ts`
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом (`kanban-page.test.tsx`), `e2e/**` — прогон Playwright

## Done when

- [ ] Тест экрана канбана: по умолчанию только открытые; «Показати закриті угоди» — в колонках и выигранные, и проигранные, повторное нажатие прячет их; быстрое условие «Статус = Програно» — только проигранные; выбор «Власники → Я» — только мои; счётчик равен сумме колонок.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` и `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b9be60d8cdb2e6fc4eb7885d31cebe89cd92db5b
  - evidence: review pass · PR #184 · - - · aed64e10f763056b0014148ea51d4dff02f6aeee
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee
- [ ] Тест: закреплённый фильтр в строке над канбаном, нажатие выбирает его и пишет `filter_id` в адрес.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` и `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b9be60d8cdb2e6fc4eb7885d31cebe89cd92db5b
  - evidence: review pass · PR #184 · - - · aed64e10f763056b0014148ea51d4dff02f6aeee
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee
- [ ] Тест сортировки: без выбора карточки в колонке по «Створено», новые сверху; «Сортувати за → Сума» и стрелка — по сумме в обе стороны; выбор сохраняется за пользователем (после перезагрузки и в новом браузерном контексте того же пользователя он тот же).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` и `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b9be60d8cdb2e6fc4eb7885d31cebe89cd92db5b
  - evidence: review pass · PR #184 · - - · aed64e10f763056b0014148ea51d4dff02f6aeee
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee
- [ ] Тест: выигранную карточку нельзя перетащить в другую колонку.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` и `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 · mac - · b9be60d8cdb2e6fc4eb7885d31cebe89cd92db5b
  - evidence: review pass · PR #184 · - - · aed64e10f763056b0014148ea51d4dff02f6aeee
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee
- [ ] Прогон Playwright: на канбане выбрать закреплённый фильтр и сортировку, открыть сделку, нажать «назад» — выбор на месте; вывод с кодом выхода приложен к отчёту.
  - evidence: test-run pass · `pnpm exec playwright test e2e/crm-rates-acceptance.spec.ts --project=crm-rates` exit 0 · mac - · b9be60d8cdb2e6fc4eb7885d31cebe89cd92db5b
  - evidence: review pass · PR #184 · - - · aed64e10f763056b0014148ea51d4dff02f6aeee
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47459520217 · ci - · aed64e10f763056b0014148ea51d4dff02f6aeee

## Результат

- Вне «Where in code» поправлен `apps/web/src/routes/deals/list/lists.test.tsx` (около строк 809–812): тест перехода «список → канбан с тем же фильтром» открывал редактор фильтра кнопкой, которой на канбане больше нет; теперь — через меню «Фільтр» и «+ Новий фільтр».
- Шире окна страница с «Показати закриті угоди» больше не прокручивается: скрытая подпись суммы колонки (`.visually-hidden`, `position: absolute`) получила опору в `.kanban-col__sums` (`kanban.css`); закрепляет шаг 8 `e2e/crm-rates-acceptance.spec.ts`.
