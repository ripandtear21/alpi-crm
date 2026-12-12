# Номер Pipedrive в карточке и поиске; сделка, контакт и организация по `pipedrive_id` через API

Type: task
Status: done 2026-12-12T23:38Z
PR: #318
Branch: crm-pipedrive-sync/03
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (номер сделки Pipedrive виден в карточке и ищется; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («API»); docs/research/pipedrive-sync.md (раздел 6, вопрос 9); решение оркестратора 2026-12-04 — поиск записей по id Pipedrive передан сюда из эпика `crm-integrations-api` (его тикет 13 удалён; `crm-integrations-api/spec.md` на ветке `docs/crm-integrations-api`, «Вне эпика»: сервисы хранят числовые id сделок и персон Pipedrive и должны найти запись по ним)

## Что сделать

Id Pipedrive записи — внешняя ссылка `external_link` (`entity_type` `deal` | `contact` | `organization`, `source = 'pipedrive'`, `external_id` — число). Отдельного столбца нет.

1. Ответы сделки (`GET /v1/deals/:id`, `getDealRoute`, `apps/api/src/deals/openapi.ts:362`; строки списка `GET /v1/deals`), контакта и организации (`apps/api/src/contacts/openapi.ts` — `ContactSchema`, `OrganizationSchema`) — поле `pipedriveId: number | null` из ссылки проекта; загрузка — одним запросом на страницу.
2. Отбор по id Pipedrive ключом и сессией:
   - `GET /v1/deals?pipedrive_id=<n>` — 0 или 1 сделка в охвате роли (`apps/api/src/deals/board.ts`, `readFilters`);
   - `GET /v1/contacts?pipedrive_id=<n>` (`searchContactsRoute`, `contacts/openapi.ts:174`) — третий способ рядом с `phone`/`email`/`filter_id`, вместе с ними — `400`; контакт вне охвата — `outOfScope`, как при поиске по телефону;
   - `GET /v1/organizations?pipedrive_id=<n>` (`listOrganizationsRoute`, строка 249) — вместо `name`/`filter_id`, вместе — `400`.
   Не число или больше 2^53 — `400`. Ключ видит только ссылки своего проекта (RLS).
3. Поиск в интерфейсе: `parseQuery` (`apps/api/src/search/search.ts:92`) распознаёт номер — только цифры или `#` и цифры; `dealsQuery` (120) дополнительно находит сделку по ссылке Pipedrive с этим номером, такая сделка — первой. Текстовый поиск по названию не меняется.
4. Карточка сделки (`apps/web/src/routes/deals/$dealId/deal-card-page.tsx`): строка «Pipedrive: № …», если номер есть; без номера строки нет. Переводы uk/ru.
5. OpenAPI описывает `pipedriveId` и параметр `pipedrive_id` трёх списков.

## Where in code

- `apps/api/src/search/search.ts` и его тест
- `apps/api/src/deals/openapi.ts`, `apps/api/src/deals/deals.ts`, `apps/api/src/deals/board.ts`, `apps/api/src/deals/store.ts` (ответ сделки)
- `apps/api/src/contacts/openapi.ts`, `apps/api/src/contacts/contacts.ts`, `apps/api/src/organizations/organizations.ts`
- `apps/web/src/routes/deals/$dealId/deal-card-page.tsx`, `apps/web/src/routes/deals/deals-api.ts`, `apps/web/src/routes/deals/fake-deals-api.ts`
- `apps/web/src/locales/uk/deal-card.json`, `apps/web/src/locales/ru/deal-card.json`
- тесты рядом; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест API: сделка, контакт и организация со ссылкой `pipedrive` 12345 — `pipedriveId: 12345`; без ссылки — `null`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/pipedrive-id.test.ts` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
  - evidence: review pass · PR #318 · - - · 8cd57a1f5628090cbc6da84d890d95f216d02d33
- [ ] Тест ключом API: `GET /v1/deals?pipedrive_id=12345`, `/v1/contacts?pipedrive_id=…`, `/v1/organizations?pipedrive_id=…` находят запись; несуществующий id — пустой список; ссылка того же номера в другом проекте не находится; сделка вне охвата роли не отдаётся, контакт вне охвата — `outOfScope`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/pipedrive-id.test.ts` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
- [ ] Тест: `pipedrive_id` вместе с `phone` или `name` — `400`; `pipedrive_id=abc` — `400`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/pipedrive-id.test.ts` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
- [ ] Тест поиска: `12345` и `#12345` находят сделку по номеру первой; `123` не находит её по частичному номеру; название из цифр по-прежнему ищется текстом.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/search/search.test.ts` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
- [ ] Тест интерфейса: в карточке есть «Pipedrive: № 12345»; у сделки без номера строки нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
- [ ] `GET /v1/openapi.json` описывает `pipedriveId` и `pipedrive_id`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/pipedrive-id.test.ts` exit 0 · mac - · 6f98722a881dd6b3f44bfd0077dc7211d437d8ee
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49040714680 · ci - · 8cd57a1f5628090cbc6da84d890d95f216d02d33

Проверка: max-review и линза безопасности (`security`) — новый отбор ключом API не расширяет охват и не пересекает проекты.

## Результат

- Номер — из внешней ссылки `external_link` (`source = 'pipedrive'`), без миграции: функции `pipedriveIds`, `pipedriveLinked`, `readPipedriveId` в `apps/api/src/contacts/contacts.ts` (их берут сделки, организации и поиск). У записи с двумя ссылками (объединение в Pipedrive переводит ссылку проигравшей на победителя) в ответе — самая ранняя по времени создания ссылка, при равенстве — меньший номер; признака «ссылка переведена» нет. Номер проигравшей находит победителя.
- `pipedrive_id` у сделок читает общий `readFilters`: параметр действует и у счётчика `GET /v1/deals/count`, канбана, итогов и выгрузки. Без `status` и `archived` ищется сделка любого статуса, в архиве и нет; корзина и слитые сделки — никогда. Не число, 0 и больше 2^53 − 1 — `400` с `path: pipedrive_id`.
- Быстрый поиск: запрос из цифр теперь ищет и сделки по названию (раньше такой запрос искал только телефон контакта).
- Строка «Pipedrive: № …» — под шапкой карточки; тип `DealCard` — в `deal-card-api.ts` (не `deals-api.ts`, как в списке файлов).
- Открыто: индекса `external_link (project_id, entity_type, source, entity_id)` нет — номера страницы читаются без индекса (комментарий `shortcut:` в `pipedriveIds`); нужна миграция до первичной загрузки (тикет 15).
