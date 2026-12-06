# Метки в seed и в истории сделки

Type: task
Status: done 2026-12-06T13:52Z
PR: #245
Branch: crm-pipedrive-look/43
Blocked by: 42
Source: перенесён из `crm-integrations-api/08` (решение оркестратора 2026-12-04 по новому порядку эпиков; номер 08 в том эпике свободен); решение владельца 2026-12-04 (пункт 2 — метки); .scratch/crm-pipedrive-look/spec.md («Модель данных» — метки); экран настроек меток, метки в «Підсумку» и на карточке канбана, условие и колонка «Мітки» — тикеты 25, 26, 10, 27 этого эпика, не этот тикет; тикет 05 правит тот же `deal-changes.tsx` — они в разных волнах (spec.md, «Волны»)

## Что сделать

1. `pnpm seed` (`apps/api/src/seed/**`): 4–5 выдуманных меток в каждом проекте («Призначена зустріч», «VIP», «Повторний клієнт»…) и метки у части сделок — через таблицы тикета 41.
2. История сделки (`apps/web/src/routes/deals/$dealId/deal-changes.tsx`): изменение поля `labels` (тикет 42) показывается названиями меток «було → стало»; удалённая метка — «видалена мітка». Даты — через модуль формата (`apps/web/src/format/`), если тикет 04 слит. Тексты — uk и ru (`apps/web/src/locales/{uk,ru}/deal-card.json`).

## Where in code

- `apps/api/src/seed/**`
- `apps/web/src/routes/deals/$dealId/deal-changes.tsx` и его тест
- `apps/web/src/locales/uk/deal-card.json`, `apps/web/src/locales/ru/deal-card.json`

## Done when

- [ ] Тест seed (`apps/api/src/cli/seed.test.ts` или рядом, embedded PostgreSQL): в каждом проекте есть метки и сделки с ними; `--reset` удаляет только созданные seed метки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed.test.ts apps/api/src/seed/labels-plan.test.ts` exit 0 · mac - · 61d38863
  - evidence: review pass · PR #245 · - - · 27e41325e234c82bafecbb67cf9b5f35f033611b
- [ ] Тест истории (Vitest, `apps/web`): запись с полем `labels` показывает названия меток; удалённая метка — «видалена мітка».
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-changes.test.tsx apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 · mac - · 61d38863
  - evidence: review pass · PR #245 · - - · 27e41325e234c82bafecbb67cf9b5f35f033611b
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · 61d38863
  - evidence: review pass · PR #245 · - - · 27e41325e234c82bafecbb67cf9b5f35f033611b
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47652858992 · ci - · 27e41325e234c82bafecbb67cf9b5f35f033611b

## Результат

- `pnpm seed`: в ALPI пять меток, во «Франч» четыре (`apps/api/src/seed/labels-plan.ts`), около трети сделок плана с одной-двумя метками, каждая метка стоит хотя бы на одной сделке. Пишет `apps/api/src/seed/labels-store.ts` в транзакции `writeProject`. Повторный запуск ставит метку только сделке или метке, созданной этим запуском: снятую руками со сделки seed метку не возвращает.
- `--reset` удаляет метки seed; метка seed на ручной сделке и ручные метки остаются, ручная метка держит проект.
- Решено без владельца, подтвердить: `--reset` снимает метку seed и со сделок seed, которые пережили сброс (их держат ручные участник, строка товара или заметка) — постановку метки руками от постановки seed не отличить.
- История сделки (`deal-changes.tsx`): поле `labels` — названия меток из справочника проекта, удалённая — «видалена мітка» / «удалённая метка», пустой список — «—».
- Вывод `pnpm seed` о метках не пишет: `apps/api/src/cli/seed.ts` вне файлов тикета.
