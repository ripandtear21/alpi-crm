# Чипы «Історії»: порядок Pipedrive и счётчики

Type: task
Status: done 2026-12-05T16:14Z
PR: #195
Branch: crm-pipedrive-look/33
Blocked by: —
Source: .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 9.5); экран Pipedrive — docs/research/pipedrive-screens.md (§3.4 «История»: «Все», «Заметки (2)», «Задачи (12)», «Файлы», «Журнал изменений»)

## Что сделать

1. Порядок чипов (`components/timeline/timeline.tsx`, `FILTERS`): «Усе», «Нотатки (N)», «Задачі (N)», «Файли (N)», «Журнал змін» (сейчас «Усе | Нотатки | Файли | Журнал змін | Задачі»).
2. Счётчики: API ленты (`apps/api/src/timeline/timeline.ts`) отдаёт числа по видам для записи (сделка, контакт, организация) — в той же выдаче первой страницы, без отдельного запроса на каждый чип. Число 0 — «Нотатки (0)», как в Pipedrive.
3. Переводы — `timeline`.

## Where in code

- `apps/web/src/components/timeline/timeline.tsx`, `timeline-api.ts`, `fake-timeline-api.ts`
- `apps/api/src/timeline/timeline.ts`
- `apps/web/src/locales/{uk,ru}/timeline.json`
- тесты рядом
- `apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` — только имя чипа «Нотатки (N)» в тесте ленты (разрешение оркестратора после раннего ревью 2026-12-05)

## Done when

- [ ] Тест API: числа по видам верны для сделки, контакта, организации; удалённые в корзину не считаются.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/timeline/records.test.ts` exit 0 · mac - · 00ae9ef3e54a3d21dc2a00715d7471b6272be747
  - evidence: review pass · PR #195 · - - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535753392 · ci - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
- [ ] Тест ленты: чипы в порядке Pipedrive со счётчиками; добавление заметки увеличивает счётчик.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline-chips.test.tsx` exit 0 · mac - · 00ae9ef3e54a3d21dc2a00715d7471b6272be747
  - evidence: review pass · PR #195 · - - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535753392 · ci - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/timeline/timeline-chips.test.tsx` exit 0 (axe) · mac - · 00ae9ef3e54a3d21dc2a00715d7471b6272be747
  - evidence: review pass · PR #195 · - - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535753392 · ci - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #195 · - - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 00ae9ef3e54a3d21dc2a00715d7471b6272be747
  - evidence: review pass · PR #195 · - - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535753392 · ci - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535753392 · ci - · e45ba5e2bb75888aa74745236634afbf3f0c9f3f

## Результат
