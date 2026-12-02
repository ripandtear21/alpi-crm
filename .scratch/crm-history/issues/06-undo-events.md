# События отката для внешней автоматизации

Type: task
Status: claimed 2026-12-02T04:51Z
Branch: crm-history/06
Blocked by: 03
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункт 8); docs/adr/0004-dostavka-sobytiy-vebhukami.md; .scratch/crm-history/spec.md («API и события»)

## Что сделать

Внешняя автоматизация должна понять, что изменения пришли от отката, а не от человека, и когда откат закончился (пункт 8).

- **Причина в обычных событиях.** События сделок и контактов, которые пишутся изменениями отката (`deal.stage_changed`, `deal.owner_changed`, `deal.archived`, `deal.unarchived` и др.), получают в `data` поле `reason: { type: "undo", operation_id }` — id откатываемой операции. `emitEvent` (`apps/api/src/events/emit.ts:43-80`) берёт его из операции текущей транзакции (тикет 01): операция вида `undo` — значит, событие с причиной. У остальных событий поля нет. Тело меняется только добавлением поля, как требует каталог (`packages/shared/src/events/index.ts:1-12`).
- **Событие `operation.undone`** — одно в конце отката, той же транзакцией, что закрывает откат: id откатываемой операции (для ключа — id ключа и период), id отката, вид (`bulk`, `api_key`), число вернувшихся и пропущенных. Новая сущность события `operation` (сейчас `deal | contact | registration`, `index.ts:34`) и новый вид факта — число (решено без владельца — подтвердить). Тело тонкое (ADR 0004).
- Каталог, описание в `/api/v1/openapi.json` (раздел `webhooks`) и выбор типа события на экране вебхуков — из одного каталога; подписи uk и ru.
- Откат, упавший целиком, `operation.undone` не пишет.

## Where in code

- `packages/shared/src/events/**` — поле причины, тип события «операция откачена», сущность `operation`, вид факта «число»
- `apps/api/src/events/**` — причина из операции транзакции, запись события «операция откачена»
- `apps/api/src/history/undo/**` — вызов события «операция откачена» в конце отката
- `apps/web/src/locales/{uk,ru}/webhooks.json` — подпись нового типа события

## Done when

- [ ] Тест: откат массового архива пишет `deal.unarchived` по каждой вернувшейся сделке с `reason.operation_id` откатываемой операции и одно `operation.undone` с числами; тела проходят схему каталога.
- [ ] Тест: обычное снятие архива руками — событие без поля `reason`.
- [ ] Тест: откат ключа за период — одно `operation.undone` с id ключа и периодом.
- [ ] Тест: вебхук, подписанный на `operation.undone`, получает его доставкой (`apps/api/src/events/deliver.ts`).
- [ ] `/api/v1/openapi.json` описывает `operation.undone` и поле `reason`.
- [ ] `pnpm verify` зелёный.
