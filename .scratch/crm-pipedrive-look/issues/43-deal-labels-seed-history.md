# Метки в seed и в истории сделки

Type: task
Status: claimed 2026-12-06T11:45Z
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
- [ ] Тест истории (Vitest, `apps/web`): запись с полем `labels` показывает названия меток; удалённая метка — «видалена мітка».
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный (CI).

## Результат
