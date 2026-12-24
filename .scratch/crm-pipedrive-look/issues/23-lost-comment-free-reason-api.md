# Проигрыш: комментарий и причина свободным вводом — модель и API

Type: task
Status: done 2026-12-05T23:15Z
PR: #215
Branch: crm-pipedrive-look/23
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 2 — «окно „Проиграно“»); .scratch/crm-pipedrive-look/spec.md («Модель данных»; решение владельца 2026-12-04 по вопросу 3 — вариант А: свободная причина разрешена); docs/research/pipedrive-parity.md (строка 10.1); docs/research/pipedrive-screens.md (§3.5 «Окно „Проиграно“»)

## Что сделать

1. Миграция: `deal.lost_comment text null` (до 2000 символов), `deal.lost_reason_text text null` (до 200 символов). Проверка в базе: у проигранной сделки ровно одно из `lost_reason_id` и `lost_reason_text` (отменено 2026-12-24, 13.0.5, тикет crm-deals/25: не больше одного из двух); у открытой и выигранной оба пусты, комментарий пуст. Типы — `schema.ts`.
2. Проигрыш (`apps/api/src/deals/deals.ts`, тело с `lostReasonId`): принимает `lostReasonText` вместо `lostReasonId` и необязательный `lostComment`. Оба или ни одного — `422`. (отменено 2026-12-24, 13.0.5, тикет crm-deals/25: ни одного — `422` только при настройке проекта «требовать причину програшу») Открыть заново — поля очищаются. Ключ API — то же.
3. Выдача: `lostReasonText`, `lostComment` в `GET /v1/deals/:id`, в канбане и списке (`board.ts`). Журнал изменений (`apps/api/src/change-log/**`) пишет причину и комментарий. Массовый «проиграть» (`apps/api/src/deals/bulk.ts`) — без изменений, только справочник.
4. Фильтр «Причина проигрыша» в `crm-filters` по `lost_reason_id` не меняется; сделки со свободной причиной в нём — как «другая» (условие «порожньо» их не находит). Описать в OpenAPI.
5. Решение владельца 2026-12-04 по вопросу 3 — вариант А (свободная причина разрешена). `GLOSSARY.md`, «Причина проигрыша»: дописать «или вводится свободным текстом, как в Pipedrive („Інша причина: …“)».

## Where in code

- новая миграция
- `packages/db/src/schema.ts`
- `apps/api/src/deals/deals.ts`, `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/board.ts`
- `apps/api/src/change-log/**`
- `GLOSSARY.md` — определение причины проигрыша
- тесты рядом
- `apps/api/src/deals/store.ts` — ответ сделки и поля журнала (принято оркестратором 2026-12-05)
- `apps/api/src/events/deal-events.ts`, `packages/shared/src/events/index.ts` — событие `deal.lost` со свободной причиной (принято оркестратором 2026-12-05)
- `apps/api/src/filters/compile.ts` — столбец `lostReason`: свободная причина не «порожньо» (принято оркестратором 2026-12-05)
- `packages/db/src/project-isolation.test.ts`, `apps/api/src/events/events.test.ts`, `apps/api/src/filters/contact-organization.test.ts` — тесты (принято оркестратором 2026-12-05)
- `apps/api/src/deals/updated-at-touch.test.ts`, `packages/db/src/user-preferences.test.ts` — тесты отката миграций, не завязанные на последнюю миграцию (красный CI, раунд 1; принято оркестратором 2026-12-05)

## Done when

- [ ] Тест API: проиграть с причиной из справочника и комментарием; со свободной причиной; оба сразу и ни одного — 422; открыть заново — поля пусты.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/deals.test.ts` exit 0 · mac - · 1896600abbb5e48a3893e27ade4c4cb42c2c6531
  - evidence: review pass · PR #215 · - - · 88df41e266287ff492aa3179551658ec5fb77222
- [ ] Тест журнала: причина и комментарий в истории сделки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/deals.test.ts` exit 0 · mac - · 1896600abbb5e48a3893e27ade4c4cb42c2c6531
  - evidence: review pass · PR #215 · - - · 88df41e266287ff492aa3179551658ec5fb77222
- [ ] Тест: ключ API с правом проигрывает со свободной причиной; без права — 403.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts` exit 0 · mac - · 1896600abbb5e48a3893e27ade4c4cb42c2c6531
  - evidence: review pass · PR #215 · - - · 88df41e266287ff492aa3179551658ec5fb77222
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47570257696 · ci - · b3f17af
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47577836809 · ci - · 88df41e266287ff492aa3179551658ec5fb77222

## Результат

Решено без владельца — подтвердить (решения оркестратора 2026-12-05):

- Событие `deal.lost`: факт `lost_reason_id` стал `uuid_or_null` (null — причина свободным вводом; текст причины и комментарий в событие не входят), нового типа события нет. Это исключение из правила каталога событий («ломающее изменение — новый тип события», `packages/shared/src/events/index.ts`): продукт не развёрнут, внешних подписчиков нет.
- Фильтр «Причина проигрыша» (`lostReason`, в том числе «Угода: причина програшу» у контактов и организаций): свободная причина — как «другая»: не равна ни одной причине справочника, «порожньо» её не находит, «не порожньо» находит (`apps/api/src/filters/compile.ts`).
- Комментарий в `POST /deals/{id}/lose`: ключ не прислан — у проигранной сделки остаётся прежний; `null` или пустая строка — снимается. Обе причины сразу — 422 `LOST_REASON_CONFLICT`.
