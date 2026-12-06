# Метки на сделке: labelIds в ответах, поставить и снять метку по одной — сессией и ключом

Type: task
Status: done 2026-12-06T09:34Z
PR: #236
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] Тест: `labelIds` в `GET /v1/deals/{id}`, в строке `GET /v1/deals` и в выдаче канбана; `POST /v1/deals` с `labelIds` создаёт сделку с метками.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; ключ с охватом «свои» на чужой сделке — `404`; метка другого проекта — `404 LABEL_NOT_FOUND`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] Тест изоляции: ключ проекта B не ставит метку на сделку проекта A и не видит её `labelIds`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] Тест слияния (`deal-merge.test.ts`): у сделок метки A и A, B — у оставшейся A, B; откат слияния возвращает обеим их метки.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/merge/deal-merge.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] Тест истории: изменение меток видно в `GET /v1/deals/{id}/history` с автором-ключом.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] `GET /v1/openapi.json` описывает два маршрута, `labelIds` в ответах и в `POST /v1/deals`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/labels.test.ts` exit 0 · mac - · 6612dd273d03db0a7d7d3004ef1ae4b034c6d7c5
  - evidence: review pass · PR #236 · - - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47626334435 · ci - · 8e6a78cdf801ab4a3d6c791de0c66590815f50aa

Проверка: max-review и линза безопасности (`security`) — запись ключом, охват изменения.

## Результат

- Метки на сделке — `apps/api/src/deals/labels.ts`: `PUT` и `DELETE /v1/deals/{id}/labels/{labelId}` (`putDealLabel`, `deleteDealLabel`); описание — `putDealLabelRoute` и `deleteDealLabelRoute` в `apps/api/src/deals/openapi.ts`. Порядок проверок: сделка (`writableDeal`: вне охвата чтения — 404, вне охвата изменения — 403), потом метка (`404 LABEL_NOT_FOUND`), потом предел `MAX_LABELS_PER_DEAL` = 20 (`422 DEAL_LABEL_LIMIT_REACHED`). Строка сделки — FOR UPDATE, метка — FOR KEY SHARE.
- `labelIds` в ответах: `DealView` и `BoardDeal`, загрузка одним запросом на страницу — `dealLabelIds` в `apps/api/src/deals/store.ts`; порядок — `deal_label.position`, затем время создания и id.
- `POST /v1/deals` с `labelIds`: повтор id считается один раз; метки проверяются до новой сделки и нового контакта; больше 20 — `422 DEAL_LABEL_LIMIT_REACHED`; строки истории `labels` при создании нет (создание историю полей не пишет).
- История: поле `labels` («было → стало» списками id), автор — пользователь или ключ. В запись `GET /v1/deals/{id}/history` добавлено `actorApiKeyId`.
- Слияние: строка `LABELS` реестра `apps/api/src/merge/deal-registry.ts` — метки слитой, которых нет у оставшейся, переходят новыми строками от имени сливающего; не поместившиеся (по порядку справочника) — вид `deal_label_over_limit`, они названы в `overLimitLabelIds` итога слияния (`DealMergeResult`, `merge/deal-core.ts`) и предпросмотра (`DealMergePreview`, `merge/deals.ts`; там же `labels` — сколько перейдёт). У слитой метки остаются. Откат снимает перенесённые; снятую после слияния пропускает (`changed`), удалённую из справочника — (`gone`). История `labels` пишется и при слиянии, и при откате.
- Вне перечня файлов, с разрешения оркестратора по ранней проверке: `apps/api/src/deals/api-key.test.ts` (два маршрута в `OPEN_DEAL_ROUTES`), `apps/api/src/merge/deals.ts`, `apps/api/src/merge/deal-core.ts`.
- Долг: откат изменений ключа за период (`history/undo`, `history/key-undo`) поле `labels` сделки не откатывает — движок отмечает его `NOT_UNDOABLE`. Решение оркестратора: вне тикета.
- Долг (`shortcut:` в `restore` строки `LABELS`): у строки метки на сделке нет своего id, поэтому метку, перенесённую слиянием, которую сняли и снова поставили после слияния, откат снимет как перенесённую.
