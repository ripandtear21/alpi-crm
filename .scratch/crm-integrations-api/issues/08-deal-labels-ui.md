# Метки в seed и в истории сделки

Type: task
Status: open
Blocked by: 07
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — метки); .scratch/crm-integrations-api/spec.md («API по пробелам», 06–09 — «Seed и история»; «Решено без владельца — подтвердить» — пересечение с `crm-pipedrive-look`); экран настроек меток, метки в «Підсумку» и на карточке канбана, условие и колонка «Мітка» — эпик `crm-pipedrive-look` (тикеты 25, 26, 10, 27), не этот тикет (решение оркестратора 2026-12-04)

## Что сделать

1. `pnpm seed` (`apps/api/src/seed/**`): 4–5 выдуманных меток в каждом проекте («Призначена зустріч», «VIP», «Повторний клієнт»…) и метки у части сделок — через таблицы тикета 06.
2. История сделки (`apps/web/src/routes/deals/$dealId/deal-changes.tsx`): изменение поля `labels` (тикет 07) показывается названиями меток «було → стало»; удалённая метка — «видалена мітка». Тексты — uk и ru (`apps/web/src/locales/{uk,ru}/deal-card.json`).

## Where in code

- `apps/api/src/seed/**`
- `apps/web/src/routes/deals/$dealId/deal-changes.tsx` и его тест
- `apps/web/src/locales/uk/deal-card.json`, `apps/web/src/locales/ru/deal-card.json`

## Done when

- [ ] Тест seed (`apps/api/src/cli/seed.test.ts` или рядом, embedded PostgreSQL): в каждом проекте есть метки и сделки с ними; `--reset` удаляет только созданные seed метки.
- [ ] Тест истории (Vitest, `apps/web`): запись с полем `labels` показывает названия меток; удалённая метка — «видалена мітка».
- [ ] Тексты uk и ru есть для всех новых строк.
- [ ] `pnpm verify` зелёный (CI).

## Результат
