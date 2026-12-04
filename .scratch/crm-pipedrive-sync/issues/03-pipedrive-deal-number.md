# Номер сделки Pipedrive в карточке и в поиске

Type: task
Status: open
Blocked by: —
Source: решение владельца 2026-12-04 (номер сделки Pipedrive виден в карточке и ищется; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («API»); docs/research/pipedrive-sync.md (раздел 6, вопрос 9)

## Что сделать

Номер сделки Pipedrive — внешняя ссылка `external_link` (`entity_type = 'deal'`, `source = 'pipedrive'`, `external_id` — номер). Отдельного столбца нет.

1. Ответ сделки `GET /v1/deals/:id` — поле `pipedriveId: number | null` (из ссылки проекта); описание OpenAPI (`getDealRoute`, `apps/api/src/deals/openapi.ts:362`).
2. Поиск: `parseQuery` (`apps/api/src/search/search.ts:92`) распознаёт номер — только цифры или `#` и цифры; `dealsQuery` (120) дополнительно находит сделку по ссылке Pipedrive с этим номером; такая сделка — первой в выдаче. Текстовый поиск по названию не меняется.
3. Карточка сделки (`apps/web/src/routes/deals/$dealId/deal-card-page.tsx`): строка «Pipedrive: № …», если номер есть; без номера строки нет. Переводы uk/ru.

## Where in code

- `apps/api/src/search/search.ts` и его тест
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/deals.ts` (чтение номера для ответа)
- `apps/web/src/routes/deals/$dealId/deal-card-page.tsx`, `apps/web/src/routes/deals/deals-api.ts`, `apps/web/src/routes/deals/fake-deals-api.ts`
- `apps/web/src/locales/uk/deal-card.json`, `apps/web/src/locales/ru/deal-card.json`
- тесты рядом

## Done when

- [ ] Тест API: сделка со ссылкой `pipedrive` 12345 — `pipedriveId: 12345`; без ссылки — `null`; ссылка того же номера в другом проекте не видна.
- [ ] Тест поиска: `12345` и `#12345` находят сделку по номеру первой; `123` не находит её по частичному номеру; название из цифр по-прежнему ищется текстом.
- [ ] Тест интерфейса: в карточке есть «Pipedrive: № 12345»; у сделки без номера строки нет.
- [ ] `GET /v1/openapi.json` описывает `pipedriveId`.
- [ ] `pnpm verify` зелёный.

## Результат
