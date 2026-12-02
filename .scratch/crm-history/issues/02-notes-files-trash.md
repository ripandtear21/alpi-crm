# Корзина заметок и файлов

Type: task
Status: done 2026-12-02T06:26Z
PR: #62
Branch: crm-history/02
Blocked by: 03
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункт 13); GLOSSARY.md («Корзина»); .scratch/crm-history/spec.md («Откат изменений ключа за период»); docs/product/critic/crm-history-2026-12-02.md (возражение 1)

## Что сделать

Пункт 13: заметки и файлы, созданные ключом за период, откат отправляет в корзину. Сейчас у них корзины нет — удаление стирает сразу (`packages/db/migrations/0012_notes_files.ts:89`), корзина знает только сделки, контакты и организации (`apps/api/src/trash/routes.ts:27`). Тикет делает корзину для заметок и файлов; сам откат, который их туда кладёт, — тикет 05.

- Миграция (следующий номер на момент работы): `deleted_at`, `deleted_by` у `note` и `file`; право роли приложения менять эти столбцы.
- Заметки и файлы в корзине не видны в ленте записи, в списках заметок (и ключу API), не скачиваются; запрос по id — `404`.
- Корзина (`GET /api/v1/trash`) получает типы `note` и `file`: видны тому, кто видит их запись (сделку, контакт, организацию); восстановить — «корзина: изменять», удалить окончательно — «корзина: удалять».
- Окончательное удаление через 30 дней (`TRASH_RETENTION_DAYS`, `apps/api/src/trash/purge.ts:12`) — фоновой задачей очистки корзины; у файла — вместе с объектом в хранилище. Запись, к которой привязана заметка, ушла в корзину или окончательно удалена — заметка и файл следуют существующему поведению записи.
- Функция «положить заметку или файл в корзину» — для движка отката (тикеты 03 и 05). Обычное удаление заметки и файла руками и ключом не меняется: стирает сразу (решено без владельца — подтвердить: в корзину они попадают только откатом).
- Экран корзины показывает заметки и файлы со ссылкой на их запись.

Ключу API сейчас закрыто создание файлов (в `apps/api/src/files/` нет `keyRoute`): откат ключа за период файлов пока не встретит. Корзина файлов делается по решению владельца (пункт 13) на будущее — когда эпик платежей или задач откроет файлы ключу, откат сработает без новой работы.

Тикет идёт в волне 3, после тикетов 01 и 03: с тикетом 01 он делит `packages/db/src/schema.ts` и номер миграции, с движком 03 — функции «в корзину», которыми движок пользуется. С тикетами своей волны (04, 06) общих файлов нет.

## Where in code

- `packages/db/migrations/*_note_file_trash.ts` — новая миграция: корзина заметок и файлов. Окончательное удаление — обычный `DELETE` роли приложения (право с `0012`), веток `note` и `file` в `purge_from_trash` нет: истории «было → стало», которую стирает эта функция, у заметок и файлов нет
- `packages/db/src/schema.ts` — `deleted_at`, `deleted_by` в `NoteTable` и `FileTable`
- `apps/api/src/notes/**` — заметки в корзине не видны, функция «в корзину»
- `apps/api/src/files/**` — файлы в корзине не видны и не отдаются, функция «в корзину»
- `apps/api/src/timeline/**` — лента без заметок и файлов из корзины
- `apps/api/src/trash/**` — типы `note` и `file`, восстановление, окончательное удаление с объектом хранилища
- `apps/web/src/routes/settings/trash-page.tsx` — заметки и файлы в корзине
- `apps/web/src/locales/{uk,ru}/lists.json` — подписи корзины
- `apps/api/src/index.ts` — хранилище в переменной; задаче очистки корзины — `trashPurgers(storage)` (решение оркестратора, early review)
- `apps/web/src/routes/deals/list/lists-api.ts` — типы `note` и `file` корзины, ссылка на запись, пути восстановления и удаления внутри записи (решение оркестратора)
- `apps/web/src/routes/deals/list/fake-lists-api.ts` — тестовая заглушка клиента списков под новую подпись `restore` и `purge` (решение оркестратора)
- `apps/web/src/routes/deals/list/lists.test.tsx` — тест экрана корзины с заметками и файлами (решение оркестратора)
- `packages/db/src/project-isolation.test.ts` — миграция 0033 в списке миграций и в откате до 0021 (разрешено брифом)
- `apps/api/src/history/undo/migration.test.ts` — одна строка: 0033 первой в ожидаемом откате до 0031 (решение оркестратора)

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/migration.test.ts packages/db/src/project-isolation.test.ts apps/api/src/history/undo/migration.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Тест изоляции: заметки и файлы корзины проекта A не видны в корзине и ленте B без фильтра в коде; восстановить заметку проекта A из контекста B — `404`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Тест: заметка в корзине не видна в ленте и списке ключа, восстанавливается и снова видна; через 30 дней удаляется окончательно.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts apps/api/src/trash/wiring.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Тест: файл в корзине не скачивается; окончательное удаление убирает и объект хранилища.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts apps/api/src/trash/wiring.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Тест прав: без «корзина: изменять» восстановить нельзя; заметка сделки вне охвата не видна в корзине.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Тест: обычное удаление заметки руками и ключом стирает сразу, как раньше.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/trash/attached.test.ts` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] Экран корзины показывает заметки и файлы; тексты uk и ru; работает на 375 px.
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · 32ff7d44a32e28809efa37ba58686af532353dd1
  - evidence: review pass · PR #62 · - - · f65998834653cdf8cdf1258986c5c030e40a0a66
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46816633186 · ci - · f65998834653cdf8cdf1258986c5c030e40a0a66
