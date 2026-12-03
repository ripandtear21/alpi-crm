# Срок неактивности этапа «Неактивна (днів)» и отметка застоявшейся сделки на канбане

Type: task
Status: claimed 2026-12-03T22:53Z
Branch: crm-filters/14
Blocked by: 01, 05, 12, 13, 21
Source: решения владельца 2026-12-03 (ответ на вопросы спецификации 2 — настройка этапа «Неактивна (днів)» и отметка на канбане как в Pipedrive); .scratch/crm-filters/spec.md («Срок неактивности этапа»); docs/research/pipedrive-filters.md («„Застоявшиеся“ и „Старше трёх месяцев“»); docs/research/pipedrive.md:130 (rotting в Pipedrive); после 05 и 12 — они правят `board.ts` и `kanban-page.tsx`; после 21 — заметка, файл и выполненная задача обновляют `deal.updated_at`, как в Pipedrive (spec.md, ответ 8)

## Что сделать

Столбец `stage.rotting_days` делает тикет 01, расчёт «сделка застоялась» — функция SQL тикета 13. Здесь — настройка и отметка:

1. API этапа: `PUT /v1/pipelines/:id/stages/:stageId` (`updateStage`, `apps/api/src/pipelines/pipelines.ts:333`, маршрут 433) принимает `rottingDays` (целое 1…3650 или `null` — выключено); ответ этапа и `GET` воронок отдают `rottingDays`; описание — `apps/api/src/pipelines/openapi.ts`. Право — как у переименования этапа (`pipelines: edit`). Изменение пишется в журнал проекта, как прочие изменения этапа (`recordInRequest`).
2. Экран воронок `apps/web/src/routes/settings/pipelines-page.tsx`: у этапа поле «Неактивна (днів)» с переключателем «вимкнено», как в Pipedrive; `pipelines-api.ts`, `fake-pipelines-api.ts`.
3. Выдача сделок `apps/api/src/deals/board.ts` (ответ — 470-491): у сделки `updatedAt` и `rottenSince` (момент, с которого сделка застоялась; `null` — нет срока у этапа, сделка не открыта или ещё не застоялась) — той же функцией SQL тикета 13, что и фильтр «час неактивності». Описание в `apps/api/src/deals/openapi.ts`.
4. Канбан `apps/web/src/routes/deals/kanban-page.tsx`, `kanban.css`: карточка застоявшейся сделки — красная отметка и подсказка «Неактивна N днів» (N — дни с `rottenSince` плюс срок этапа), как в Pipedrive; тип сделки — `deals-api.ts`, `fake-deals-api.ts`.
5. Переводы — `settings`, `deals` (uk, ru).
6. Стартовые воронки пресетов срок не получают (в нашем Pipedrive у ALPI он выключен на всех этапах).

## Where in code

- `apps/api/src/pipelines/pipelines.ts`, `apps/api/src/pipelines/openapi.ts`, `apps/api/src/pipelines/pipelines.test.ts`
- `apps/api/src/deals/board.ts`, `apps/api/src/deals/openapi.ts` — только `updatedAt` и `rottenSince` в выдаче
- `apps/web/src/routes/settings/pipelines-page.tsx`, `pipelines-api.ts`, `fake-pipelines-api.ts`, `pipelines-page.test.tsx`
- `apps/web/src/routes/deals/kanban-page.tsx`, `kanban.css`, `deals-api.ts`, `fake-deals-api.ts`, `kanban-page.test.tsx`
- `apps/web/src/locales/{uk,ru}/settings.json`, `deals.json`

## Done when

- [ ] Тест API: `rottingDays` 7 сохраняется и отдаётся, `null` выключает, 0 и 4000 — `400`; без права `pipelines: edit` — `403`; запись в журнале.
- [ ] Тест выдачи: открытая сделка этапа со сроком 7 днів, не обновлённая 8 дней, — `rottenSince` задан; обновлённая вчера, выигранная и сделка этапа без срока — `null`; результат совпадает с фильтром «Час оновлення раніше за час неактивності» на тех же данных.
- [ ] Тест экрана воронок: поле «Неактивна (днів)» сохраняет и выключает срок.
- [ ] Тест выдачи: застоявшаяся сделка после заметки (триггер тикета 21) — `rottenSince` равен `null`.
- [ ] Тест канбана: у застоявшейся карточки красная отметка и подсказка «Неактивна 8 днів»; у остальных нет.
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
- [ ] `pnpm verify` зелёный.

## Результат
