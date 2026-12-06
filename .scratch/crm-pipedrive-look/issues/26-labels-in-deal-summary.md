# Метки в «Підсумку» карточки сделки

Type: task
Status: done 2026-12-06T18:36Z
PR: #253
Branch: crm-pipedrive-look/26
Blocked by: 01, 31
Source: решение владельца 2026-12-04 (пункт 2 — «метки»); .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строки 4.7, 8.3); экран Pipedrive — docs/research/pipedrive-screens.md (§3.3 «Сводка»: «Добавить метки»); после 42 (метки на сделке по одной) — через 01

## Что сделать

1. «Підсумок» (`deal-sidebar.tsx`, `Summary`): строка «Мітки» — `LabelChip` тикета 01 с названиями; без меток — «Додати мітки». Нажатие открывает `LabelPicker` тикета 01: каждый флажок — `PUT` или `DELETE /v1/deals/:id/labels/:labelId`; больше 20 — сообщение `DEAL_LABEL_LIMIT_REACHED`.
2. Без права «изменять» сделку — только чтение.
3. Клиент карточки (`deal-card-api.ts`, фейк) — `labelIds` из ответа сделки; после изменения меток карточка и канбан обновляются.
4. Переводы — `deal-card`.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx`
- `apps/web/src/routes/deals/$dealId/deal-card-api.ts`, `fake-deal-card-api.ts`
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест: поставить две метки и снять одну — три запроса по одной метке, чипы верны; предел 20 — сообщение; без права — без кнопки.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (describe «метки в Підсумку»: две метки и снятие одной — три запроса, предел 20, без права — без кнопки) · mac - · fba19606dc0a037b74cc198d78c1ac7e7991d62d
  - evidence: review pass · PR #253 · - - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682488475 · ci - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (axe: строка с чипами и открытый выбор меток — без нарушений, ru) · mac - · fba19606dc0a037b74cc198d78c1ac7e7991d62d
  - evidence: review pass · PR #253 · - - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682488475 · ci - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · `../evidence/26-summary-labels-1440-light.png` — Playwright page.screenshot 1440x900 на стенде e2e/support/stack-process.ts (pnpm seed, сборка клиента ветки), «Підсумок» сделки: строка «Мітки» с двумя чипами и «Змінити мітки» · mac dev · fba19606dc0a037b74cc198d78c1ac7e7991d62d · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/26-summary-labels-1440-dark.png` — то же, тёмная тема · mac dev · fba19606dc0a037b74cc198d78c1ac7e7991d62d · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/26-label-picker-1440-light.png` — открыт выбор меток: поиск, флажки с цветными точками, «Готово» · mac dev · fba19606dc0a037b74cc198d78c1ac7e7991d62d · scrub: 2026-12-06
  - evidence: screenshot pass · `../evidence/26-label-picker-1440-dark.png` — то же, тёмная тема · mac dev · fba19606dc0a037b74cc198d78c1ac7e7991d62d · scrub: 2026-12-06
  - evidence: review pass · PR #253 · - - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · fba19606dc0a037b74cc198d78c1ac7e7991d62d
  - evidence: review pass · PR #253 · - - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682488475 · ci - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: review pass · PR #253 · - - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47682488475 · ci - · 52c8f28a7cd787a245875ecaaa9dfb26890c407e

## Результат
