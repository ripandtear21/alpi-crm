# Список сделок: переключатель видов и «+ Угода» слева на панели

Type: task
Status: done 2026-12-06T20:04Z
PR: #259
Branch: crm-pipedrive-look/12
Blocked by: 11
Source: решение владельца 2026-12-04 (пункт 2 — «кнопки создания»); .scratch/crm-pipedrive-look/spec.md («Списки»); docs/research/pipedrive-parity.md (строки 3.1, 5.1); экран Pipedrive — docs/research/pipedrive-screens.md (§2.4 «Список сделок», панель); после `crm-filters/08`

## Что сделать

Повторяет панель списка сделок Pipedrive (`pipedrive-screens.md` §2.4): слева переключатель видов (компонент тикета 11) вместо ссылки «Канбан» и зелёная «+ Угода». «+ Угода» открывает окно «Нова угода» (`routes/deals/new-deal-dialog.tsx`) с выбранной в списке воронкой (если выбрана одна) или воронкой по умолчанию; после создания — сделка в списке, сообщение со ссылкой. Без права «создавать» сделки кнопки нет. Переводы — `lists`.

## Where in code

- `apps/web/src/routes/deals/list/deals-list-page.tsx`
- `apps/web/src/locales/{uk,ru}/lists.json`
- тесты рядом (`lists.test.tsx`)

## Done when

- [ ] Тест списка: «+ Угода» открывает окно, созданная сделка появляется в списке; без права кнопки нет; переключатель видов ведёт на канбан той же воронки.
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=2 apps/web/src/routes/deals/list/ apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · c6908e09486e82023a02c9a050b560952d9b2899
  - evidence: review pass · PR #259 · - - · 0fb35bb3937df49b36ec0f58d8f7c3f09811d892
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` exit 0 (axe: панель и окно «Нова угода») · mac - · c6908e09486e82023a02c9a050b560952d9b2899
  - evidence: review pass · PR #259 · - - · 0fb35bb3937df49b36ec0f58d8f7c3f09811d892
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #259 · - - · 0fb35bb3937df49b36ec0f58d8f7c3f09811d892
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run --maxWorkers=2 apps/web/src/routes/deals/list/ apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · c6908e09486e82023a02c9a050b560952d9b2899
  - evidence: review pass · PR #259 · - - · 0fb35bb3937df49b36ec0f58d8f7c3f09811d892
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47693903884 · ci - · 0fb35bb3937df49b36ec0f58d8f7c3f09811d892

## Результат
