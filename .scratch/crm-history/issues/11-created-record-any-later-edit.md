# Созданное ключом защищает любая правка после него

Type: task
Status: done 2026-12-02T16:11Z
PR: #85
Branch: crm-history/11
Risk: high
Blocked by: 05
Source: .scratch/crm-history/spec.md («Ответы владельца (2026-12-02)», ответ 1; «Как идёт откат»; «Откат изменений ключа за период»); .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 2, 13)

## Что сделать

Владелец 2026-12-02 уточнил пункт 2: запись, созданную ключом API за период, при откате ключа защищает **любая** правка после создания, а не только правка человеком. Сейчас движок отката ищет только правку пользователя по сессии вне операции (`apps/api/src/history/undo/engine.ts:470-486`, условие `c.actor_id is not null and c.operation_id is null`), а сделку, которую потом менял другой ключ, кладёт в корзину.

- **Правка после создания** — любая строка истории записи (`change_log`) после создания, которую записала не откатываемая операция: человек по сессии, другой ключ API, тот же ключ после конца периода, источник регистраций, массовая операция, другой откат, система. Такая запись не уходит в корзину и показывается в отчёте «змінено після створення» (`CHANGED_AFTER_CREATE`) с автором и временем самой поздней правки.
- **Правки сверх строк истории** (обработчик `humanEditAfter`, `apps/api/src/history/undo/registry.ts:101-110`) — тоже от любого автора, кроме откатываемых операций:
  - сделка — заметка или файл, добавленные к ней кем угодно, кроме откатываемых операций (`DEAL_HUMAN_EDITS`, `apps/api/src/history/key-undo/parts.ts:238-266`; сейчас — только автор-пользователь и только не созданные никакой операцией); регистрация, привязанная к сделке после её создания (`registration.deal_id`, создаётся в `apps/api/src/intake/process.ts:352-388` без строки истории сделки);
  - контакт — регистрация, привязанная к нему после создания (`registration.contact_id`);
  - строка товаров — строка истории `products` её сделки от любого автора, кроме откатываемых операций (`humanLinesEdit`, `apps/api/src/history/key-undo/parts.ts:172-200`).
- Обработчику нужны id откатываемых операций: сейчас `humanEditAfter(trx, id, since)` их не получает, а без них не отличить заметку другого ключа от заметки самого откатываемого ключа. Метод переименовать по смыслу (например, `editAfter`) — он больше не про человека.
- Поле, изменённое после операции, уже считается конфликтом от любого автора (`engine.ts:445-466`) — не меняется.
- Откат массовой операции не создаёт записей — правило касается только отката ключа за период.

## Where in code

- `apps/api/src/history/undo/engine.ts` — запрос правки после создания (`:470-486`), вызов обработчика с id операций (`:516-520`), комментарий в начале файла (`:36-42`)
- `apps/api/src/history/undo/registry.ts` — метод обработчика и его сборка из частей (`:101-110`, `:120-135`, `:189`, `:207-215`)
- `apps/api/src/history/key-undo/parts.ts` — правки сделки, контакта и строки товаров от любого автора, кроме откатываемых операций; регистрации; комментарий в начале файла (`:23-40`)
- `apps/api/src/history/undo/undo.test.ts`, `apps/api/src/history/key-undo/key-undo.test.ts` — новые тесты и перевёрнутые ожидания
- `apps/api/src/history/undo/registry.test.ts` — только переименование метода `humanEditAfter` → `editAfter` и новый аргумент вызова (добавлено с разрешения оркестратора)

## Done when

- [ ] Тест по каждому автору правки после создания: созданную ключом сделку потом поменял (а) человек, (б) другой ключ API, (в) тот же ключ после конца периода, (г) массовая операция (например, смена этапа), (д) к ней привязалась регистрация источника — каждая не в корзине, в отчёте `CHANGED_AFTER_CREATE` с автором (пользователь, ключ или источник) и временем; сделка без правок после создания — в корзине.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` exit 0 · mac - · 6d00bdf
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Тест: созданный ключом контакт, к которому потом привязалась регистрация или которого поменял источник регистраций, — `CHANGED_AFTER_CREATE`, контакт на месте.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` exit 0 · mac - · 6d00bdf
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Тест: к созданной ключом сделке другой ключ добавил заметку — `CHANGED_AFTER_CREATE`; заметка, созданная самим откатываемым ключом в периоде, сделку не защищает (сделка и заметка — в корзине).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` exit 0 · mac - · 6d00bdf
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Тест: строку товаров ключа защищает правка строк товаров сделки другим ключом или массовой операцией (на подготовленных строках, как в тикете 05).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` exit 0 · mac - · 6d00bdf
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Перевёрнуты прежние ожидания «менял только другой ключ — в корзине» (`apps/api/src/history/undo/undo.test.ts:815`, `apps/api/src/history/key-undo/key-undo.test.ts:365`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts apps/api/src/history/undo/registry.test.ts` exit 0 · mac - · 6d00bdf
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Тест красный на мутанте защиты строк истории: если вернуть в запросе `engine.ts` (`:470-486`) условие «только человек» (`c.actor_id is not null and c.operation_id is null`), тесты (б)–(г) падают (проверено один раз, результат записан в «Результат»). Тест (д) от этого мутанта не зависит: регистрация в сделке создаётся без строки истории сделки (`apps/api/src/intake/process.ts:352-388`), её видит обработчик сделки в `parts.ts`.
  - evidence: test-run pass · mutant 1 (engine.ts human-only): `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts` exit 1, (б)(в)(г) red · mac - · 40e84a8
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] Тест красный на мутанте обработчика: если обработчик сделки в `apps/api/src/history/key-undo/parts.ts` снова ищет только правки пользователя (только заметки и файлы с автором-пользователем, без регистраций и без заметок других ключей), тест (д) и тест с заметкой другого ключа падают (проверено один раз, результат записан в «Результат»).
  - evidence: test-run pass · mutant 2 (parts.ts human-only): `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 1, (д) and other-key note red · mac - · 40e84a8
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
- [ ] `pnpm verify` зелёный.
  - evidence: review pass · PR #85 · - - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46918702694 · ci - · bcb4e1db8e931fc3fe4e2972edceb2a0bc71fcca

Проверка: нужна линза безопасности (`security`) — правило, какие чужие записи откат кладёт в корзину.

## Результат

Ветка `crm-history/11`.

- Движок (`apps/api/src/history/undo/engine.ts:472-492`): правка созданной записи после создания — любая строка истории, у которой `operation_id` пуст или не из откатываемых операций и не сам откат (`ownIds = [...operationIds, ctx.undoId]`, `:476`). Сам откат исключён потому, что удаление строки товаров откатом пишет строку `products` в историю сделки ключа: без исключения сделка, созданная ключом вместе со строкой, защищала бы сама себя (тест строк товаров ниже это ловит).
- Обработчик: `humanEditAfter(trx, id, since)` → `editAfter(trx, id, since, operationIds)` (`apps/api/src/history/undo/registry.ts`); движок передаёт те же `ownIds` (`engine.ts:525`).
- Части (`apps/api/src/history/key-undo/parts.ts`): строка товаров — строка истории `products` её сделки от любого автора, кроме этих операций (`linesEdit`); сделка, контакт и организация — заметка или файл, не созданные этими операциями (любой автор: пользователь или ключ), у сделки и контакта ещё регистрация, привязанная к записи (`attachedEdits`, по части на вид). Заметки и файлы у контакта и организации прежде не проверялись вовсе — теперь проверяются так же, как у сделки (по тому же ответу владельца 1).
- Время правки в отчёте у вложений и регистраций — их `created_at`, без отсечки по времени создания записи (как было у заметок и файлов в тикете 05).

Мутанты (запускались по одному разу, файл восстанавливался из копии):

1. В запросе `engine.ts` возвращено условие «только человек» (`c.actor_id is not null and c.operation_id is null`): `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts` — exit 1, 3 теста красные: в тесте сделок падают (б) другой ключ, (в) тот же ключ после периода, (г) массовая операция; (д) регистрация, человек, заметка и файл человека — зелёные; в тесте контакта падает «правка источника»; в `undo.test.ts` падает тест «человек или другой ключ».
2. Обработчик в `parts.ts` снова ищет только заметки и файлы с автором-пользователем, не созданные никакой операцией, без регистраций: `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` — exit 1, 3 теста красные: (д) регистрация у сделки; у контакта — «регистрация» и «заметка другого ключа»; тест «к сделке ключа другой ключ добавил заметку».
3. Дополнительно: из исключаемых операций убран сам откат (`ownIds = [...operationIds]`): exit 1, красный тест строк товаров — сделка ключа со своей строкой не ушла в корзину.

Мутанты 1–3 запускались на коде коммита `40e84a8` (после rebase). Доработка после ревью (раунд 1, коммит `6d00bdf`): добавлены тест организации ключа (заметка другого ключа, файл человека, организация без правок — в корзине), файл человека у контакта ключа и две правки человека у сделки с проверкой времени самой поздней. Мутанты доработки:

4. Из частей убрана организация (`ENTITY_TYPES.filter((t) => t !== 'organization').map(attachedEdits)`): `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` — exit 1, красный тест организации («заметка другого ключа» и «файл человека»).
5. Файлы ищутся только по `f.deal_id`: та же команда — exit 1, красные тесты контакта и организации («файл человека»).
6. В запросе правки после создания (`engine.ts:489`) порядок `desc` заменён на `asc`: `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts apps/api/src/history/undo/undo.test.ts` — exit 1, красный тест сделок: в отчёте время первой правки человека вместо самой поздней.
