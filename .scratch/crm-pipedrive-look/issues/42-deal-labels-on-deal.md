# Метки на сделке: labelIds в ответах, поставить и снять метку по одной — сессией и ключом

Type: task
Status: claimed 2026-12-06T07:22Z
Branch: crm-pipedrive-look/42
Risk: high
Blocked by: 41
Source: перенесён из `crm-integrations-api/07` (решение оркестратора 2026-12-04 по новому порядку эпиков; номер 07 в том эпике свободен); решение владельца 2026-12-04 (пункт 2 этого эпика — метки; эпик `crm-integrations-api`, пункт 2 — метки для сервисов); .scratch/crm-pipedrive-look/spec.md («Модель данных» — метки на сделке; «Подтверждено владельцем 2026-12-04» — по одной, без замены набора); docs/research/integrations/webhooks-leads.md и analytics-kwiga.md на ветке `docs/crm-integrations-api` (метку 66 ставят и снимают, не трогая остальные); тикет 23 этого эпика правит те же `apps/api/src/deals/deals.ts`, `board.ts`, `openapi.ts` — они в разных волнах (spec.md, «Волны»)

## Что сделать

1. Ответ сделки (`apps/api/src/deals/store.ts`, `dealView`; схема — `apps/api/src/deals/openapi.ts`) и строки списка и канбана (`apps/api/src/deals/board.ts`) — поле `labelIds` (uuid в порядке `deal_label.position`). Загрузка — одним запросом на страницу.
2. `POST /v1/deals` — необязательный `labelIds` (до 20); метка не из проекта — `404 LABEL_NOT_FOUND`.
3. Новые маршруты (`keyRoute`, логика — новый `apps/api/src/deals/labels.ts`, подключение — `apps/api/src/deals/deals.ts`):
   - `PUT /v1/deals/{id}/labels/{labelId}` — поставить; уже стоит — ответ тот же, без записи в историю;
   - `DELETE /v1/deals/{id}/labels/{labelId}` — снять; не стояла — `200` без записи;
   - ответ — сделка; 21-я метка — `422 DEAL_LABEL_LIMIT_REACHED`;
   - право — «сделки: изменять» и сделка в охвате изменения (`writableDeal`); закрытые и архивные сделки — по тем же правилам, что изменение полей.
4. История сделки (`change_log`): поле `labels`, «было → стало» списком id, автор — пользователь или ключ. Событий нет. «Час оновлення» сдвигается, как при любом изменении сделки.
5. Слияние сделок: новый элемент реестра `DEAL_MERGE_REGISTRY` (`apps/api/src/merge/deal-registry.ts:381`) — оставшаяся сделка получает объединение меток обеих (без дублей, не больше 20 — лишние в порядке `position` не переносятся и называются в итоге слияния); откат слияния возвращает метки как были. Образец — элемент `PRODUCTS` того же файла.

## Where in code

- `apps/api/src/deals/store.ts`, `deals.ts`, `openapi.ts`, `board.ts`
- `apps/api/src/deals/labels.ts` — новое
- `apps/api/src/merge/deal-registry.ts`, `apps/api/src/merge/deal-merge.test.ts`
- `apps/api/src/deals/labels.test.ts` — новое; тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест на embedded PostgreSQL: ключ ставит метку A, менеджер ставит метку B, ключ снимает A — у сделки остаётся B; повторная постановка и снятие ничего не пишут в историю.
- [ ] Тест: `labelIds` в `GET /v1/deals/{id}`, в строке `GET /v1/deals` и в выдаче канбана; `POST /v1/deals` с `labelIds` создаёт сделку с метками.
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; ключ с охватом «свои» на чужой сделке — `404`; метка другого проекта — `404 LABEL_NOT_FOUND`.
- [ ] Тест изоляции: ключ проекта B не ставит метку на сделку проекта A и не видит её `labelIds`.
- [ ] Тест слияния (`deal-merge.test.ts`): у сделок метки A и A, B — у оставшейся A, B; откат слияния возвращает обеим их метки.
- [ ] Тест истории: изменение меток видно в `GET /v1/deals/{id}/history` с автором-ключом.
- [ ] `GET /v1/openapi.json` описывает два маршрута, `labelIds` в ответах и в `POST /v1/deals`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — запись ключом, охват изменения.

## Результат
