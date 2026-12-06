# Полоса этапов: «N дн.» на каждом пройденном этапе

Type: task
Status: done 2026-12-06T03:52Z
PR: #227
Branch: crm-pipedrive-look/34
Blocked by: —
Source: .scratch/crm-pipedrive-look/spec.md («Карточка сделки»); docs/research/pipedrive-parity.md (строка 7.8 — шевроны и цвета совпадают, дней на пройденных нет); экран Pipedrive — docs/research/pipedrive-screens.md (§3.2 «Строка 2 — полоса этапов»); опирается на `deal_stage_entry` (`crm-filters/15`)

## Что сделать

1. `GET /v1/deals/:id/stage-entries` (`apps/api/src/deals/stage-entries.ts`, новое; маршрут в `app.ts`): дни на каждом этапе текущей воронки из `deal_stage_entry` (сумма отрезков, если сделка возвращалась на этап), право и охват — как у сделки. OpenAPI.
2. `StagePath` (`routes/deals/$dealId/deal-header.tsx`): на пройденных и текущем — «N дн. · Этап», на будущих — только название. Будущие этапы — без фона, серым текстом (Pipedrive), а не серым сегментом (`routes/deals/$dealId/deal-card.css`).
3. Для сделок без истории (созданных до `crm-filters/15` или перенесённых без истории) — дней нет, только название.
4. Переводы — `deal-card`.

## Where in code

- `apps/api/src/deals/stage-entries.ts` (новое), `apps/api/src/app.ts`
- `apps/web/src/routes/deals/$dealId/deal-header.tsx`, `apps/web/src/routes/deals/$dealId/deal-card.css`
- `apps/web/src/routes/deals/$dealId/deal-card-api.ts`, `fake-deal-card-api.ts`
- `apps/web/src/locales/{uk,ru}/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест API: дни по этапам с возвратом на этап; сделка вне охвата — 404.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/stage-entries.test.ts` exit 0 (10 тестов: отрезки, возврат на этап, выигрыш, проигрыш, без истории, охват «свои» 404, другой проект и корзина 404, OpenAPI) · mac - · 366683c5ed2c6d6281c70cb3d7c7177d4aecdb2d
  - evidence: review pass · PR #227 · - - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4
- [ ] Тест полосы: дни на пройденных и текущем, на будущих нет; без истории — только названия.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (describe «карточка сделки: дни на этапах») · mac - · 366683c5ed2c6d6281c70cb3d7c7177d4aecdb2d
  - evidence: review pass · PR #227 · - - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 (axeViolations полосы этапов, ru) · mac - · 366683c5ed2c6d6281c70cb3d7c7177d4aecdb2d
  - evidence: review pass · PR #227 · - - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: screenshot pass · Playwright page.screenshot 1440x900 на локальном стенде e2e (pnpm seed, сборка клиента ветки): /tmp/cpl-w4/impl-34/stage-path-{col2,col0,moved}-{light,dark}-1440.png · mac dev · 366683c5ed2c6d6281c70cb3d7c7177d4aecdb2d
  - evidence: review pass · PR #227 · - - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 366683c5ed2c6d6281c70cb3d7c7177d4aecdb2d
  - evidence: review pass · PR #227 · - - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47602911852 · ci - · 5da7505e23733e4cc9f28c60c5ad19166d6d0ba4

## Результат
