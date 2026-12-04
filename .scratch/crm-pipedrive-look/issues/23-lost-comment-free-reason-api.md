# Проигрыш: комментарий и причина свободным вводом — модель и API

Type: task
Status: open
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «окно „Проиграно“»); .scratch/crm-pipedrive-look/spec.md («Модель данных», вопрос владельцу 3); docs/research/pipedrive-parity.md (строка 10.1); docs/research/pipedrive-screens.md (§3.5 «Окно „Проиграно“»)

## Что сделать

1. Миграция: `deal.lost_comment text null` (до 2000 символов), `deal.lost_reason_text text null` (до 200 символов). Проверка в базе: у проигранной сделки ровно одно из `lost_reason_id` и `lost_reason_text`; у открытой и выигранной оба пусты, комментарий пуст. Типы — `schema.ts`.
2. Проигрыш (`apps/api/src/deals/deals.ts`, тело с `lostReasonId`): принимает `lostReasonText` вместо `lostReasonId` и необязательный `lostComment`. Оба или ни одного — `422`. Открыть заново — поля очищаются. Ключ API — то же.
3. Выдача: `lostReasonText`, `lostComment` в `GET /v1/deals/:id`, в канбане и списке (`board.ts`). Журнал изменений (`apps/api/src/change-log/**`) пишет причину и комментарий. Массовый «проиграть» (`apps/api/src/deals/bulk.ts`) — без изменений, только справочник.
4. Фильтр «Причина проигрыша» в `crm-filters` по `lost_reason_id` не меняется; сделки со свободной причиной в нём — как «другая» (условие «порожньо» их не находит). Описать в OpenAPI.
5. Вопрос владельцу 3: при ответе Б (только справочник) — без `lost_reason_text`, остаётся комментарий.

## Where in code

- новая миграция
- `packages/db/src/schema.ts`
- `apps/api/src/deals/deals.ts`, `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/board.ts`
- `apps/api/src/change-log/**`
- тесты рядом

## Done when

- [ ] Тест API: проиграть с причиной из справочника и комментарием; со свободной причиной; оба сразу и ни одного — 422; открыть заново — поля пусты.
- [ ] Тест журнала: причина и комментарий в истории сделки.
- [ ] Тест: ключ API с правом проигрывает со свободной причиной; без права — 403.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
