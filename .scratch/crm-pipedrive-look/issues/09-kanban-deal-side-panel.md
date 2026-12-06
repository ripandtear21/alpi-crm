# Боковая панель сделки на канбане со стрелками «предыдущая / следующая»

Type: task
Status: claimed 2026-12-06T02:18Z
Branch: crm-pipedrive-look/09
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «боковая панель сделки на канбане со стрелками»); .scratch/crm-pipedrive-look/spec.md («Канбан и боковая панель»); docs/research/pipedrive-parity.md (строка 1.10); экран Pipedrive — docs/research/pipedrive-screens.md (§3.1 «Боковая панель», §0 «Где открывается запись»); после `crm-filters/19` (правит `kanban-page.tsx`)

## Что сделать

Повторяет боковую панель Pipedrive (`pipedrive-screens.md` §3.1).

1. Нажатие на карточку канбана открывает панель справа около 75 % ширины, канбан слева виден. Содержимое — тот же экран сделки, что на странице `/deals/<id>`: из `routes/deals/$dealId/deal-card-page.tsx` вынести экран без маршрута (`DealCardScreen`) так, чтобы его можно было показать и в панели, и на странице.
2. На левом краю панели вертикально: «×» «Закрити», «↗» «Відкрити в новій вкладці» (ссылка на `/p/<код>/deals/<id>`, `target="_blank"`), «⌃» «Попередня угода» и «⌄» «Наступна угода» — по порядку карточек той же колонки на экране; на краю загруженной части «⌄» подгружает следующую страницу колонки, на последней сделке колонки кнопка недоступна. Escape закрывает панель (если не открыт диалог внутри неё).
3. Открытая карточка обведена акцентной рамкой. Фокус при открытии — на заголовок сделки в панели, при закрытии — обратно на карточку.
4. Адрес: параметр `deal` маршрута канбана (`router.tsx`, `dealsRoute`); «назад» браузера закрывает панель, ссылка с `?deal=<id>` открывает канбан с панелью.
5. Ссылка заголовка карточки (`components/deal-card/deal-card.tsx`) остаётся ссылкой: обычное нажатие открывает панель (`preventDefault`), Ctrl/⌘, Shift и средняя кнопка — новая вкладка, как у ссылки.
6. Изменения в панели (этап, выигрыш, проигрыш, сумма) обновляют колонки канбана. Сделка ушла из колонки (выиграна, на другой этап) — панель остаётся открытой, стрелки идут по колонке, где сделка была.
7. Телефон: панель на весь экран, стрелки — в шапке панели.
8. Переводы — `deals`.

## Where in code

- `apps/web/src/routes/deals/kanban-page.tsx`, `kanban.css`, `deal-panel.tsx` (новое)
- `apps/web/src/routes/deals/$dealId/deal-card-page.tsx`
- `apps/web/src/components/deal-card/deal-card.tsx`
- `apps/web/src/router.tsx` (параметр `deal`)
- `apps/web/src/locales/{uk,ru}/deals.json`
- тесты рядом, `e2e/**`

## Done when

- [ ] Тест канбана: нажатие на карточку открывает панель с этой сделкой и пишет `deal` в адрес; «⌄» и «⌃» идут по колонке; на первой и последней — кнопка недоступна; Escape и «×» закрывают и возвращают фокус на карточку.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (15 тестов) · mac - · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (16 тестов, раунд 1) · mac - · 4209682
- [ ] Тест: Ctrl-нажатие на заголовок не открывает панель (ссылка ведёт на страницу сделки).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (тест «Ctrl, ⌘, Shift и средняя кнопка…») · mac - · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (16 тестов, раунд 1) · mac - · 4209682
- [ ] Тест: смена этапа в панели переносит карточку в другую колонку канбана.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (тест «смена этапа в панели переносит карточку…») · mac - · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (16 тестов, раунд 1) · mac - · 4209682
- [ ] Прогон Playwright: открыть сделку с канбана, пройти три сделки стрелкой «⌄», нажать «назад» браузера — панель закрыта, канбан на месте; вывод с кодом выхода приложен к отчёту.
  - evidence: test-run pass · `pnpm exec playwright test --project desktop -g "Боковая панель сделки"` exit 0 (1 passed) · mac dev · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm exec playwright test --project desktop -g "Боковая панель сделки"` exit 0 (1 passed, раунд 1) · mac dev · 4209682
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (тест «axe: канбан с открытой панелью…») · mac - · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/deal-panel.test.tsx` exit 0 (16 тестов, раунд 1) · mac - · 4209682
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px и 390 px).
  - evidence: screenshot pass · снимки Playwright kanban-panel-1440 и kanban-panel-390, светлая и тёмная тема, приложены к отчёту и вложениям e2e · mac dev · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6 · scrub: 2026-12-06
  - evidence: screenshot pass · снимки Playwright kanban-panel-1440 и kanban-panel-390, светлая и тёмная тема, раунд 1, приложены к отчёту · mac dev · 4209682 · scrub: 2026-12-06
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 3a05190ddf97f4a6a646ed492c635f6a2fdd3ff6
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 (раунд 1) · mac - · 4209682
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
