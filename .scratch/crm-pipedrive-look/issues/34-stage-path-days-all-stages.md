# Полоса этапов: «N дн.» на каждом пройденном этапе

Type: task
Status: claimed 2026-12-06T02:18Z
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
- [ ] Тест полосы: дни на пройденных и текущем, на будущих нет; без истории — только названия.
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
