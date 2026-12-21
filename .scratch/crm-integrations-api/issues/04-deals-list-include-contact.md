# Телефоны и email основного контакта в списке сделок: include=contact

Type: task
Status: done 2026-12-21T22:15Z
PR: #374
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] Тест охвата: ключ с охватом контактов «свои» получает `contact: null` у контакта вне охвата; роль без «контакты: смотреть» — `null` у всех строк.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] Тест: страница из 200 сделок делает постоянное число запросов к базе (счётчик запросов в тесте не зависит от числа строк).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] Тест изоляции: ключ проекта B не получает контактов проекта A.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] Без `include` ответ совпадает с прежним (снимок прежнего теста списка проходит).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] `GET /v1/openapi.json` описывает `include` и поле `contact`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` exit 0 · mac - · 67a1998bf4080e5546654d92932e6e17d3b4917c
  - evidence: review pass · PR #374 · - - · 229f24e55a7398fb1bcc4558bc92c89f79811af6
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50906526982 · ci - · 229f24e55a7398fb1bcc4558bc92c89f79811af6

Проверка: max-review и линза безопасности (`security`) — персональные данные в списке, охват контактов.

## Результат

- `GET /v1/deals?include=contact` — у каждой строки `contact`: id, имя, все телефоны и email основного контакта; основные — первыми, остальные по алфавиту, как в карточке контакта. Работает ключом и сессией (`apps/api/src/deals/board.ts`, `contactKeys` и `listDealsPage`).
- `contact: null` — у роли нет права «контакты: смотреть» или контакт вне её охвата контактов. Право проверяется до запроса телефонов: без него телефоны и email не читаются. `contactName` не менялся.
- Телефоны и email — два запроса на страницу при любом числе строк. Без `include` лишних запросов нет.
- OpenAPI описывает `include` у `GET /v1/deals` и поле `contact` в `DealListItem`.
- Тесты — `apps/api/src/deals/include-contact.test.ts`; ожидания прежних тестов не менялись.

Как решено то, чего в тикете нет:

- Решено без владельца, подтвердить: контакт в корзине — `contact: null`, потому что его карточка отвечает 404. Через API живая сделка на таком контакте не остаётся: сделки уходят в корзину вместе с ним. Оставить её может перенос из Pipedrive (`apps/api/src/pipedrive-sync/deals.ts`, `onTrashedContact`). `contactName` в такой строке по-прежнему показывает имя.
- Слитый контакт — тоже `null`: его скрывает общее условие охвата, и `contactName` у него уже `null`. Архива у контактов нет, а сделки без контакта не бывает (`deal.primary_contact_id` обязателен).
- Канбан и `GET /v1/deals/count` параметр `include` пропускают без ошибки, как счётчик уже пропускает `columns`. Канбан на неизвестное значение отвечает 400: маршрут у него общий со списком.

Расхождения тикета с кодом:

- Неизвестное значение `include` отвечает `400 INVALID_DEAL` с `details.path` = `include`, а не `INVALID_INPUT`: так отвечают все параметры сделок (см. тикет 05).
- Список уже умел отдавать основной телефон и email по `columns=contact.phone,contact.email` (тикет `crm-pipedrive-look/16`). `include=contact` добавляет к этому все остальные номера и адреса; колонки не менялись.
- Номера строк в тикете устарели.
