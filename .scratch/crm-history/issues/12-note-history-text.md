# История заметок: прежний текст и удаление ключом в корзину

Type: task
Status: done 2026-12-02T17:31Z
PR: #87
Branch: crm-history/12
Risk: high
Blocked by: 11
Source: .scratch/crm-history/spec.md («Ответы владельца (2026-12-02)», ответ 2; «Корзина заметок и файлов»); .scratch/crm-history/issues/02-notes-files-trash.md; .scratch/crm-history/issues/05-api-key-period-undo.md («Результат»)

## Что сделать

Подготовка к откату правок и удалений заметок ключом (тикет 13). Владелец 2026-12-02 решил их откатывать; для этого история должна хранить прежний текст, а удалённая ключом заметка — оставаться в корзине. Сейчас правка ключом пишет в `change_log` только `updatedAt` «было → стало» без текста, а удаление ключом стирает заметку сразу и пишет `deleted` `false → true` (`apps/api/src/notes/notes.ts:219-259`).

- **Правка заметки ключом** пишет строку истории `text` «прежний текст → новый текст» (вид `note`) той же транзакцией. Строка `updatedAt` больше не пишется. Менять текст заметки может только её автор (`ownedBy`, `notes.ts:112-117`), поэтому правки по сессии в историю по-прежнему не пишутся.
- **Удаление заметки ключом** кладёт её в корзину заметок тикета 02 (`apps/api/src/trash/attached.ts:22-35`) вместо удаления сразу; ответ API тот же — `204`. Строка истории — `deletedAt` `null → время`. Кто положил — новый столбец `note.deleted_by_api_key_id` (ссылка на `api_key`; сейчас `deleted_by` ссылается только на пользователя, `packages/db/migrations/0033_note_file_trash.ts:22`); корзина показывает имя ключа как автора удаления (`apps/api/src/trash/routes.ts:247-260`). Удаление заметки по сессии не меняется — сразу.
- **Восстановление заметки из корзины** (`restoreNote`, `notes.ts:266-276`) пишет строку истории `deletedAt` «время → null» с автором запроса — любой заметки. Так возврат человеком того, что удалил ключ, становится правкой после операции, и откат его не трогает.
- **Текст не живёт дольше заметки.** У роли приложения нет `DELETE` на `change_log`, поэтому строки истории заметки стирает триггер базы после удаления строки `note` (окончательное удаление из корзины, удаление по сессии, каскад при окончательном удалении сделки, контакта, организации) — как `registration_history_purge` (`packages/db/migrations/0030_webinar_views.ts:54-73`). Строки `history_operation_record` остаются (тикет 01): откат покажет такую заметку «видалено остаточно» (`PURGED`).
- Прежние строки `updatedAt` и `deleted`, записанные до тикета, остаются как есть; откат показывает их «не відкочується», как сейчас.
- **Временное ожидание до тикета 13.** Движок тикет 12 не меняет. Заметка, которую ключ создал и удалил в периоде, после этого тикета лежит в корзине, а движок даёт любой созданной записи в корзине `TRASHED_AFTER` (`apps/api/src/history/undo/engine.ts:509-513`). Поэтому тест `apps/api/src/history/key-undo/key-undo.test.ts:684` для заметки `gone` временно ожидает одну строку `{ field: null, outcome: 'skipped', reason: 'TRASHED_AFTER' }` вместо «не відкочується», и заметка остаётся в корзине. Это не правильное поведение: ожидание помечается в тесте комментарием «временно, чинит тикет 13», и тикет 13 его заменяет.
- Новая миграция (номер — следующий на момент работы): столбец `deleted_by_api_key_id`, правило «в корзине — только с `deleted_at`», право `UPDATE` на столбец роли приложения, триггер стирания истории заметки; `down` — обратно. Тип в `packages/db/src/schema.ts`.

## Where in code

- `packages/db/migrations/` — новая миграция
- `packages/db/src/schema.ts` — `NoteTable` (`:601-…`)
- `apps/api/src/notes/notes.ts` — запись `text`, удаление ключом в корзину, история восстановления, комментарий в начале файла (`:40-49`)
- `apps/api/src/trash/attached.ts` — в корзину от имени ключа
- `apps/api/src/trash/routes.ts` — имя ключа как автора удаления
- `apps/api/src/change-log/record.ts` — комментарий о виде `note` (`:14-19`)
- `apps/api/src/deals/api-key.test.ts`, `apps/api/src/trash/attached.test.ts` — тесты маршрутов заметок и корзины
- `apps/api/src/history/key-undo/key-undo.test.ts` — ожидания раздела «правки и удаления заметок ключом» (`:628-745`), которые меняются от удаления в корзину; у `:684` — временное ожидание `TRASHED_AFTER` с пометкой «временно, чинит тикет 13»

## Done when

- [ ] Тест: ключ правит текст своей заметки — в истории строка `text` с прежним и новым текстом, автор — ключ, операция — запрос ключа; правка по сессии строку не пишет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест: ключ удаляет свою заметку — `204`, заметка в корзине записи (`deleted_at`, `deleted_by_api_key_id`), в ленте и списке не видна, в истории `deletedAt`; корзина показывает имя ключа.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест: восстановление заметки из корзины пишет `deletedAt` «время → null» с автором-пользователем.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест: окончательное удаление заметки из корзины, удаление по сессии и окончательное удаление сделки с заметкой стирают строки истории заметки (текста в `change_log` не остаётся); `history_operation_record` заметки остаётся.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест изоляции: строки истории заметки и `deleted_by_api_key_id` проекта A не видны в контексте B без фильтра в коде.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест миграции: `up` и `down` проходят на базе с данными; роль приложения по-прежнему не может `UPDATE` и `DELETE` на `change_log`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/migration.test.ts` exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест красный на мутанте: если правка ключом снова пишет `updatedAt` без текста, тест строки `text` падает (проверено один раз, результат записан в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/api-key.test.ts -t "прежний текст в истории"` exit 1 на мутанте updatedAt, без мутанта exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] Тест красный на мутанте: если новая миграция не создаёт триггер стирания истории заметки, тест «окончательное удаление … стирают строки истории заметки» падает — текст остаётся в `change_log` (проверено один раз, результат записан в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts -t "текст не живёт дольше заметки"` exit 1 на мутанте без триггера, без мутанта exit 0 · mac - · 7bc42bc
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 94baa22a0250f021cd30c272437458f8c2a8deda
  - evidence: review pass · PR #87 · - - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46931573278 · ci - · 377154103c3b6f1a73a7916f19bd8c8ccfdcc8e8

Проверка: нужна линза безопасности (`security`) — текст заметок в истории, стирание истории триггером базы.

## Результат

- Миграция `packages/db/migrations/0034_note_history_text.ts`. Она добавляет столбец `note.deleted_by_api_key_id`: составной внешний ключ на `api_key (project_id, id)`. Проверка `note_deleted_by_api_key_in_trash` пускает значение в столбец только у заметки в корзине и только без `deleted_by`. Это строже тикета: решено без владельца — подтвердить. Роль приложения получает `UPDATE` на столбец. Триггер `note_history_purge` (`after delete on note`) стирает строки `change_log` вида `note`. `down` убирает триггер, функцию и столбец и стирает строки истории `text`, чтобы после отката текст не пережил заметку.
- `apps/api/src/notes/notes.ts`:
  - правка ключом пишет `text` «прежний → новый»; если текст не изменился, строки нет;
  - удаление ключом кладёт заметку в корзину через `trashAttached(…, { apiKeyId })` и пишет `deletedAt` `null → время`;
  - восстановление пишет `deletedAt` «время → null» от автора запроса и обнуляет `deleted_by_api_key_id`.
- `apps/api/src/trash/routes.ts`: для заметки, которую удалил ключ, `deletedByName` — название ключа.
- Движок отката не менялся. В `apps/api/src/history/key-undo/key-undo.test.ts` заметка, которую ключ создал и удалил, пока ждёт `TRASHED_AFTER` с пометкой «временно, чинит тикет 13».
- Комментарий `NOTE_UNDO_BASE` в `apps/api/src/history/key-undo/parts.ts` («прежний текст не хранится») устарел. Файл не в списке тикета, его правит тикет 13.
- Мутант пункта 7: в `updateNote` вместо строки `text` снова пишется `updatedAt` без текста. Тест `apps/api/src/deals/api-key.test.ts` «ключ правит текст своей заметки…» падает: `expected [ { field: 'updatedAt', … } ] to deeply equal [ { field: 'text', … } ]`, exit 1. Без мутанта — exit 0.
- Мутант пункта 8: из миграции 0034 убраны `create trigger note_history_purge` и его `drop`. Падают все три теста «текст не живёт дольше заметки» в `apps/api/src/trash/attached.test.ts` — окончательное удаление из корзины, удаление по сессии, окончательное удаление сделки: `expected [ { field: 'text', … } ] to deeply equal []`, exit 1. Без мутанта — exit 0.
