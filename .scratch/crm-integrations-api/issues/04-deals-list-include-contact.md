# Телефоны и email основного контакта в списке сделок: include=contact

Type: task
Status: claimed 2026-12-21T21:34Z
Branch: crm-integrations-api/04
Risk: high
Blocked by: 05
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — телефон контакта в списке сделок); .scratch/crm-integrations-api/spec.md («API по пробелам», 04); docs/research/integrations/catalogue.md (3.2 — «Телефон и имя контакта в списке сделок»); docs/research/integrations/calls-webinars-bots.md (auto-call-alpi берёт телефоны из ответа списка); после 05 — оба правят `apps/api/src/deals/board.ts` и `openapi.ts`; после эпиков `crm-pipedrive-look` и `crm-pipedrive-sync` (новый порядок эпиков, решение владельца 2026-12-04: `crm-filters` → `crm-pipedrive-look` → `crm-pipedrive-sync` → этот эпик)

## Что сделать

1. `GET /v1/deals` (`apps/api/src/deals/board.ts`, сборка строк — около 500-590; `ListQuerySchema` — `apps/api/src/deals/openapi.ts:245`): параметр `include=contact`. У каждой строки — поле `contact`: `{ id, name, phones: [{ phone, isPrimary }], emails: [{ email, isPrimary }] }` основного контакта; основной телефон и email — первыми.
2. `contact: null`, если у роли нет права «контакты: смотреть» — проверять `can(contacts, view)` явно, до запроса телефонов, — или контакт вне охвата чтения контактов. Сейчас `contactName` (`board.ts:511-525`) прячется только по охвату и права не проверяет; поле `contact` требует обоих условий, `contactName` этот тикет не меняет.
3. Телефоны и email — двумя запросами на страницу (`contact_phone`, `contact_email` по списку id), без запроса на каждую строку.
4. Без `include` ответ прежний. Неизвестное значение — `400 INVALID_INPUT` с `path`. Выдача канбана (`view=kanban`) и `GET /v1/deals/count` поле не получают.

## Where in code

- `apps/api/src/deals/board.ts`
- `apps/api/src/deals/openapi.ts`
- `apps/api/src/deals/include-contact.test.ts` — новое

## Done when

- [ ] Тест на embedded PostgreSQL: у сделки контакт с двумя телефонами и email — в строке оба телефона, основной первым, и email.
- [ ] Тест охвата: ключ с охватом контактов «свои» получает `contact: null` у контакта вне охвата; роль без «контакты: смотреть» — `null` у всех строк.
- [ ] Тест: страница из 200 сделок делает постоянное число запросов к базе (счётчик запросов в тесте не зависит от числа строк).
- [ ] Тест изоляции: ключ проекта B не получает контактов проекта A.
- [ ] Без `include` ответ совпадает с прежним (снимок прежнего теста списка проходит).
- [ ] `GET /v1/openapi.json` описывает `include` и поле `contact`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — персональные данные в списке, охват контактов.

## Результат
