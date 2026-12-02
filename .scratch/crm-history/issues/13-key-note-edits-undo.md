# Откат правок и удалений заметок ключом за период

Type: task
Status: done 2026-12-02T19:22Z
PR: #89
Branch: crm-history/13
Risk: high
Blocked by: 11, 12
Source: .scratch/crm-history/spec.md («Ответы владельца (2026-12-02)», ответ 2; «Откат изменений ключа за период»); .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 3, 13)

## Что сделать

Откат ключа за период возвращает заметки, которые ключ в периоде переписал или удалил (ответ владельца 2026-12-02). Сейчас такая заметка — одна строка «не відкочується» на всю заметку: у обработчика заметки отметка `wholeRecord` (`apps/api/src/history/key-undo/parts.ts:142-146`), движок по ней не смотрит поля (`apps/api/src/history/undo/engine.ts:541-544`). История с прежним текстом и удаление ключом в корзину — тикет 12; правило «после меняли — не трогаем» для созданного — тикет 11.

- **Поля заметки** в обработчике отката: `text` — вернуть текст до первой правки ключом в периоде; `deletedAt` — вернуть из корзины заметку, которую туда положил ключ (`trash/attached.ts`; снять `deleted_at`, `deleted_by`, `deleted_by_api_key_id`). Изменения отката пишутся в историю заметки с автором «кто откатил» и `operation_id` отката (`recordChanges`).
- **После меняли — не трогаем**, по полям, как у сделок (`engine.ts:445-466`, `:546-556`): поле, у которого после последней правки откатываемых операций есть строка истории от кого угодно ещё (тот же ключ после периода, человек, вернувший заметку из корзины, другой откат), не возвращается — «змінено після операції» (`CHANGED_AFTER`) с автором и временем. Заметка в корзине не из-за откатываемых операций — «видалено після операції» (`TRASHED_AFTER`), стёртая окончательно — «видалено остаточно» (`PURGED`), как сейчас в движке.
- **Созданное и убранное в корзину самими откатываемыми операциями.** Сейчас любая созданная запись в корзине получает `TRASHED_AFTER` (`apps/api/src/history/undo/engine.ts:509-513`), а повторное «в корзину» обработчика заметки — отказ (`trashAttached` возвращает `false`, `parts.ts:123-124`). Созданная запись, которую в корзину положили сами откатываемые операции (поле `deletedAt` есть в их строках истории, и после них по `deletedAt` нет конфликта), — `reverted` без действия: она уже там, куда её убрал бы откат. С конфликтом по `deletedAt` (например, человек вернул заметку из корзины, а ключ потом удалил снова вне периода) — `TRASHED_AFTER`, как сейчас. Убрать временное ожидание тикета 12 в `key-undo.test.ts:684`.
- Прежние строки `updatedAt` и `deleted` (записаны до тикета 12, текста нет) — «не відкочується» на поле, как сейчас.
- Отметку `wholeRecord` убрать из обработчика заметки, реестра и движка (`apps/api/src/history/undo/registry.ts:111-115`, `:134-135`, `:195`): других видов с ней нет.
- **Права** — откатывающего на запись, к которой прикреплена заметка: «изменять» в охвате (как `revert` у записи-родителя, `parts.ts:112-122`); вне прав — «немає прав» (`NO_PERMISSION`). Откат ключа — только администратор (пункт 4).
- Отчёт на экране: название поля «текст» для `text` в переводах uk и ru (`undo.fields`).

## Where in code

- `apps/api/src/history/key-undo/parts.ts` — `NOTE_UNDO_BASE`: поля `text` и `deletedAt`, `revert`; комментарий в начале файла (`:23-40`)
- `apps/api/src/history/undo/engine.ts` — без `wholeRecord` (`:541-544`); созданная запись, убранная в корзину самими откатываемыми операциями, — `reverted` без действия (`:509-513`, `:516-538`); комментарий в начале файла (`:36-42`)
- `apps/api/src/history/undo/registry.ts`, `apps/api/src/history/undo/registry.test.ts` — без `wholeRecord`
- `apps/api/src/history/key-undo/key-undo.test.ts` — раздел «правки и удаления заметок ключом» (`:628-745`)
- `apps/web/src/locales/uk/history.json`, `apps/web/src/locales/ru/history.json` — `undo.fields.text`

## Done when

- [ ] Тест: ключ в периоде дважды переписал свою старую заметку — после отката текст до первой правки, в истории заметки строка `text` с автором-администратором и `operation_id` отката.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест: ключ в периоде удалил свою старую заметку — после отката она снова в ленте записи, не в корзине; в истории `deletedAt` от отката.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест «после меняли — не трогаем»: (а) заметку, которую ключ удалил в периоде, человек вернул из корзины — `deletedAt` «змінено після операції» с автором-пользователем; (б) заметку, которую ключ переписал в периоде, тот же ключ переписал после конца периода — текст не тронут, «змінено після операції»; (в) переписанную ключом заметку потом удалили по сессии — «видалено остаточно».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест: заметку ключ создал и потом переписал в периоде — откат кладёт её в корзину, одна строка `reverted` без строк полей; созданную в периоде и переписанную после периода — «змінено після створення» (правило тикета 11).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест (`key-undo.test.ts:684` без временного ожидания тикета 12): заметку ключ создал и удалил в периоде — одна строка `{ field: null, outcome: 'reverted', reason: null }`, заметка в корзине, отказа обработчика нет; в предпросмотре и итоге она среди вернувшихся, не среди пропущенных. Красный на мутанте: если вернуть условие `createdAt ||` в проверке корзины (`engine.ts:509-513`), тест даёт `TRASHED_AFTER` и падает (проверено один раз, результат записан в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0, на мутанте createdAt exit 1 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест прав: у откатывающего нет права на запись заметки — `NO_PERMISSION`, текст и корзина не тронуты.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0 · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] Тест красный на мутанте защиты: если откат перестаёт проверять правки после операции у заметки (конфликт поля не учитывается), тест (а) и (б) падают (проверено один раз, результат записан в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/history/key-undo/key-undo.test.ts` exit 0, на мутанте конфликта поля exit 1 на (а) и (б) · mac - · 55082f5
  - evidence: review pass · PR #89 · - - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm test` exit 0 (1581 tests), `biome check .` exit 0, `gate fast` (lint, typecheck) exit 0 · mac - · 55082f5
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46947955093 · ci - · 5d5b9bebf0d012830195d6a0022d2b9d1471acb5

Проверка: нужна линза безопасности (`security`) — откат меняет текст чужих заметок по выбору периода.

## Результат

- `apps/api/src/history/key-undo/parts.ts`, `NOTE_UNDO_BASE`: у обработчика заметки есть поля `text` и `deletedAt` и метод `revert`. `text` — текст возвращается к `before` первой строки ключа в периоде; если текст уже такой, ничего не пишется. `deletedAt` — заметка возвращается из корзины: `deleted_at`, `deleted_by`, `deleted_by_api_key_id` обнуляются. Значение `deletedAt`, отличное от `null`, — отказ `INVALID_VALUE`: ключ заметку только кладёт в корзину. Обе правки пишутся в историю заметки через `recordChanges` от имени того, кто откатывает; `operation_id` отката ставит триггер базы. Корзина возвращается раньше текста.
- Права. «Изменять» запись, к которой прикреплена заметка, в охвате — как раньше, через `inScope` с целью `revert`; вне прав — `NO_PERMISSION`. Для возврата из корзины нужно ещё право «корзина: изменять», как у маршрута `…/notes/:noteId/restore` и у возврата сделки в `undo/records.ts`; без него — отказ `PERMISSION_DENIED`, в отчёте `NO_PERMISSION`. Решено без владельца — подтверждено владельцем 2026-12-02 (owner-check crm-history 14, пункт 6).
- `apps/api/src/history/undo/engine.ts`: отметки `wholeRecord` больше нет, изменённая заметка идёт по полям. Прежние строки `updatedAt` дают `NOT_UNDOABLE` на поле, прежняя строка `deleted` у стёртой заметки — `NOT_UNDOABLE` на запись, как раньше. Созданная запись в корзине, у которой `deletedAt` есть в строках откатываемых операций и нет конфликта по нему, получает одну строку «повернуто» без действия. С конфликтом или без `deletedAt` в их строках — `TRASHED_AFTER`, как раньше. Это касается всех видов записей, не только заметки.
- `apps/api/src/history/undo/registry.ts`: `wholeRecord` убран из `UndoEntityHandler`, `UndoHandlerPart` и сборки частей.
- Переводы: `dialog.fields.text` — «текст» в `apps/web/src/locales/uk/history.json` и `ru/history.json`. В тикете ключ назван `undo.fields`; на деле подписи полей отчёта лежат в `dialog.fields` (`undo-dialog.tsx`).
- Временное ожидание тикета 12 (`TRASHED_AFTER` для заметки, которую ключ создал и удалил) из `key-undo.test.ts` убрано. Тест «обе „не відкочується“» заменён тестами раздела «правки и удаления заметок ключом».
- Мутант пункта 5: в `engine.ts` проверка корзины снова `state.kind === 'trashed' && (createdAt || !trashedByOps)`. Тест «заметку ключ создал и удалил в периоде…» падает в предпросмотре: `expected { reverted: +0, skipped: 1 } to deeply equal { reverted: 1, skipped: +0 }` (запись ушла в `TRASHED_AFTER`), exit 1. Без мутанта — exit 0.
- Мутант пункта 7: в `engine.ts` конфликт поля не учитывается (`const conflict = undefined`). Тест «после меняли — не трогаем, по полям…» падает на (а) — строка `deletedAt` (`key-undo.test.ts:1110`) — и на (б) — строка `text` (`:1124`) и текст заметки: `expected { text: 'Дзвінок 7', … } to deeply equal { text: 'Правка після періоду', … }` (`:1137`), exit 1. Проверки (а) и (б) — `expect.soft`, чтобы были видны обе. Без мутанта — exit 0.
- Мутант права «корзина: изменять»: проверка в `NOTE_UNDO_BASE.revert` выключена. Тест «вернуть заметку из корзины без права „корзина: изменять“…» падает: `promise resolved "undefined" instead of rejecting`, exit 1.
