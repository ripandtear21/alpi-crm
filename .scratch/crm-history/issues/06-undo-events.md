# События отката для внешней автоматизации

Type: task
Status: done 2026-12-02T06:26Z
PR: #61
Branch: crm-history/06
Blocked by: 03
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункт 8); docs/adr/0004-dostavka-sobytiy-vebhukami.md; .scratch/crm-history/spec.md («API и события»)

## Что сделать

Внешняя автоматизация должна понять, что изменения пришли от отката, а не от человека, и когда откат закончился (пункт 8).

- **Причина в обычных событиях.** События сделок и контактов, которые пишутся изменениями отката (`deal.stage_changed`, `deal.owner_changed`, `deal.archived`, `deal.unarchived` и др.), получают в `data` поле `reason: { type: "undo", operation_id }` — id откатываемой операции. `emitEvent` (`apps/api/src/events/emit.ts:43-80`) берёт его из операции текущей транзакции (тикет 01): операция вида `undo` — значит, событие с причиной. У остальных событий поля нет. Тело меняется только добавлением поля, как требует каталог (`packages/shared/src/events/index.ts:1-12`).
- **Событие `operation.undone`** — одно в конце отката, той же транзакцией, что закрывает откат: id откатываемой операции (для ключа — id ключа и период), id отката, вид (`bulk`, `api_key`), число вернувшихся и пропущенных. Новая сущность события `operation` (сейчас `deal | contact | registration`, `index.ts:34`) и новый вид факта — число (решено без владельца — подтвердить). Тело тонкое (ADR 0004).
- Каталог, описание в `/api/v1/openapi.json` (раздел `webhooks`) и выбор типа события на экране вебхуков — из одного каталога; подписи uk и ru.
- Откат, упавший целиком, `operation.undone` не пишет.

Решено при реализации, без владельца — подтвердить:

- **`reason` с `undo_id`.** Поле — `reason: { type: "undo", operation_id, undo_id }`: `undo_id` — сам откат, тот же, что в его `operation.undone`; по нему автоматизация связывает изменения отката с итогом. При откате изменений ключа за период `operation_id` — `null`: откатываются все операции ключа за период, одной откатываемой операции нет (ключ и период — в `operation.undone`). Отказались от `operation_id` каждой записи: поле могли менять несколько операций ключа.
- **Сущность `operation.undone` — сам откат.** `webhook_event.entity_id` — `undo_id` (в каталоге `entityFact: 'undo_id'`): при откате ключа за период `operation_id` — `null`, а `entity_id` обязателен.
- **`reason` есть и у `operation.undone`.** Правило одно: у каждого события, записанного транзакцией отката, есть `reason`.
- **Факты `operation.undone`:** `undo_id`, `operation_id` (null — откат ключа за период), `kind` (`bulk` — массовая операция, `api_key` — запрос ключа или изменения ключа за период), `api_key_id` (у `api_key`), `period_from` и `period_to` (у отката за период), `reverted` и `skipped` — числа записей (не полей) из отчёта отката.
- **Четыре новых вида факта:** `count` (целое от 0), `uuid_or_null`, `time_or_null` (ISO 8601 в UTC или null), `operation_kind` (`bulk` или `api_key`).

## Where in code

- `packages/shared/src/events/**` — поле причины, тип события «операция откачена», сущность `operation`, вид факта «число»
- `apps/api/src/events/**` — причина из операции транзакции, запись события «операция откачена»
- `apps/api/src/history/undo/**` — вызов события «операция откачена» в конце отката
- `apps/web/src/locales/{uk,ru}/webhooks.json` — подпись нового типа события

## Done when

- [ ] Тест: откат массового архива пишет `deal.unarchived` по каждой вернувшейся сделке с `reason.operation_id` откатываемой операции и одно `operation.undone` с числами; тела проходят схему каталога.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
- [ ] Тест: обычное снятие архива руками — событие без поля `reason`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
- [ ] Тест: откат ключа за период — одно `operation.undone` с id ключа и периодом.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
- [ ] Тест: вебхук, подписанный на `operation.undone`, получает его доставкой (`apps/api/src/events/deliver.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
- [ ] `/api/v1/openapi.json` описывает `operation.undone` и поле `reason`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/events apps/api/src/history packages/shared/src/events` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 324cb83e3b098ef94a1a81975e818c3592201354
  - evidence: review pass · PR #61 · - - · 816a40ed8e9aa704be77afb1d952d57f85bad705
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46823594691 · ci - · 816a40ed8e9aa704be77afb1d952d57f85bad705
