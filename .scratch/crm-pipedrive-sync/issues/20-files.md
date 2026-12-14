# Файлы Pipedrive: перенос фоном в пределах бюджета

Type: task
Status: open
Risk: high
Blocked by: 14, 19
Source: решение владельца 2026-12-04 (полный перенос, в том числе файлов; ADR 0008); .scratch/crm-pipedrive-sync/spec.md (решения владельца 2026-12-04 по вопросам В3 — сами файлы, В5 — доля бюджета 50 %); docs/research/pipedrive-sync.md (разделы 2 — `GET /v1/files`, скачивание 20 токенов; 3.2 — 0,2–1 млн токенов, 1–2 ночи); после 19 — общий `apps/api/src/jobs/jobs.ts`; после 14 — `convertNote` для картинок заметок; решение владельца 2026-12-04 «как в Pipedrive» — картинки в заметках превью из файлов CRM, без внешних адресов

## Что сделать

Решение владельца 2026-12-04 по вопросу В3 (`spec.md`): переносятся сами файлы, фоном до перехода (вариант а).

`apps/api/src/pipedrive-sync/files.ts`:

1. Список файлов (`/v1/files`, по 100, `sort=update_time`) — строка `file` (`packages/db/migrations/0012_notes_files.ts:65`): имя, тип, размер, сделка/контакт/организация (по ссылкам), автор, `created_at`; ссылка `file`. Файлы Google Drive и другие ссылки — записью-ссылкой без скачивания.
2. Скачивание (`/v1/files/{id}/download`) — в хранилище CRM (`storage.put`, `apps/api/src/storage/storage.ts:36`); размер больше предела загрузки CRM — проблема `FILE_TOO_LARGE` (не блокирующая), файл остаётся ссылкой.
3. Фоновая задача pg-boss (`apps/api/src/jobs/jobs.ts`) ночью после истории (тикет 19): от новых файлов к старым, место остановки — `pipedrive_cursor.backfill_state`, стоп по доле бюджета (`PIPEDRIVE_SYNC_BACKGROUND_SHARE`, В5); новые файлы во время зеркала — через `/v1/recents?items=file` в опросе этого же задания.
4. Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at`; событий нет.
5. Имя файла из Pipedrive не попадает в путь на диске (путь — по id CRM).
6. **Картинки заметок** (решение владельца 2026-12-04). Картинки, вставленные в заметки Pipedrive, переносятся так же, файлами записи заметки; после скачивания файла заметки, чей исходный HTML ждёт его в `pipedrive_unmapped` (тикет 14), пересобираются `convertNote` — в тексте появляется `img` с путём файла CRM, строка `pipedrive_unmapped` снимается, когда все картинки заметки на месте. Картинки заметок скачиваются раньше остальных файлов (их мало, а без них заметка неполная). Файл-ссылка (Google Drive) или `FILE_TOO_LARGE` — картинка в заметке не показывается, исходный HTML остаётся в `pipedrive_unmapped`.

## Where in code

- `apps/api/src/pipedrive-sync/files.ts` (новое) и тест
- `apps/api/src/jobs/jobs.ts`
- читает: `apps/api/src/pipedrive-sync/notes.ts` (`convertNote`, тикет 14); `apps/api/src/files/files.ts`, `apps/api/src/storage/storage.ts` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive и временная папка хранилища): файл сделки скачан, байты совпадают, строка `file` с автором и датой из Pipedrive; ссылка Google Drive — запись без скачивания.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] Тест: имя `../../etc/passwd` не выходит за папку хранилища.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] Тест: предел бюджета — остановка и продолжение со следующего файла; повтор — без дублей и без повторного скачивания.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] Тест: файл больше предела — `FILE_TOO_LARGE`, ссылка вместо файла.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] Тест: картинка заметки Pipedrive скачана — заметка пересобрана, в `note.text` `img` с путём файла CRM того же проекта, `pipedrive_unmapped` для заметки снят; запросов к внешним адресам картинок нет (поддельный `fetch` видит только адреса Pipedrive API).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — файлы клиентов на диске, путь файла.

## Результат

Сделано (`apps/api/src/pipedrive-sync/files.ts`, задача истории в `apps/api/src/jobs/jobs.ts`):

- Ночная задача истории (тикет 19) после истории переносит файлы. Ошибка истории не отменяет файлы; первая ошибка пробрасывается задаче. Порядок внутри запуска: картинки заметок, ждущих в `pipedrive_unmapped` → повтор оборванных и отказавших → `/v1/recents?items=file` с прошлого запуска (с запасом 5 минут; первый запуск его пропускает) → проход `/v1/files` с `sort=update_time DESC` по 100. Место прохода — `pipedrive_cursor.backfill_state` (сущность `file`); продолжение начинается на страницу раньше, чтобы удаления в Pipedrive не сдвинули список мимо файлов.
- Бюджет: доля суток `PIPEDRIVE_SYNC_BACKGROUND_SHARE` общая с историей — файлам остаётся доля минус потраченное сегодня историей и файлами.
- Путь на диске — только `objectKey(<id проекта>, <новый uuid файла CRM>)`; имя из Pipedrive идёт только в `file.name` (`readFileName` загрузки CRM, иначе `pipedrive-<id>`).
- Предел — `MAX_FILE_BYTES` загрузки CRM: по размеру из списка (без скачивания), по `Content-Length` и по прочитанным байтам. Больше предела — проблема `FILE_TOO_LARGE` (не блокирующая) и запись-ссылка.
- Тип — по содержимому (`detectContentType` загрузки CRM), заголовку Pipedrive не верим.
- Скачивание: клиент (`pipedrive-filters/client.ts`) получил `getPage` и `download`. Перенаправления — не больше 3, только https на `*.pipedrive.com`, без логина в адресе; токен уходит только на адрес API. Кусок тела не пришёл за таймаут клиента — `PipedriveTimeout`.
- Запись — `withSyncProject`: проверка зеркала и живой записи (FOR SHARE) в транзакции, `created_at` из Pipedrive, автор — участник проекта по пользователю Pipedrive; `deal.updated_at` не сдвигается, событий нет.
- Отказ по одному файлу — код и число попыток в `failures` (не больше `HISTORY_MAX_ATTEMPTS`); запуск обрывают только остановка расхода, 401, 429, сеть и база. Серия отказов «Pipedrive не отвечает» — проверка последнего удачного файла (или `/users`); не ответил — попытки серии отменяются, запуск обрывается.
- Картинки заметок: файл скачивается к записи заметки в проекте заметки, затем `convertNote` (только по проектам зеркала) пересобирает заметку — в тексте `img` с путём файла CRM, строка `pipedrive_unmapped` снимается, когда все картинки на месте. Запросов к внешним адресам картинок нет.
- Страница состояния (тикет 21): `BACKFILL_ENTITIES.files` читает ход файлов.

Изменены общие помощники (поведение прежних вызовов то же, тесты прежних модулей зелёные):
- `client.ts`: `getAll` переписан поверх общего `page()`; `request()` разделён на `respond()` и `request()`.
- `history.ts`: экспортированы `isFatal`, `failureCode`, `PIPEDRIVE_DOWN_CODE`, `pipedriveAnswers(probe)` (теперь принимает проверочный запрос), `authorMember` (было внутреннее `member`).
- `history-state.ts`: общие `readBackfillState` и `updateBackfillState` для любой сущности.
- `notes.ts`: экспортированы `noteImageFileIds`, `liveRecord`; `convertNote` принимает необязательный список проектов.
- `status.ts`: константа сущности файлов; `index.ts` передаёт хранилище в задачи Pipedrive.

Решено без владельца, подтвердить:
1. Записи-ссылки (Google Drive и другие внешние, больше предела, пустой файл) лежат в `pipedrive_unmapped` записи CRM, к которой относится файл, раздел `files`: id файла Pipedrive → имя, причина, адрес (только https). Причина: строка `file` требует `storage_key` и размер больше нуля. Очистка корзины удаляет такие строки вместе с записью.
2. Тип не определён по содержимому — файл хранится как `application/octet-stream` (выдаётся всегда вложением, с `nosniff` и `sandbox`), а не отклоняется.
3. К чему привязан файл: сделка → сделка лида → контакт → организация (первая указанная ссылка; копии ещё нет — отказ `PENDING_LINK`, повтор позже); иначе запись заметки, если у файла есть `note_id`. Сделка в нескольких проектах — проект выбирает общее правило зеркала (ALPI).
4. Перенаправление скачивания на хост вне `*.pipedrive.com` (например, S3) — отказ `PD_REDIRECT`. Куда реально перенаправляет `/v1/files/{id}/download`, не проверено без настоящего токена.
5. `total` хода — не меньше `done` + отказов; до конца прохода это не полное число файлов Pipedrive, а прочитанное.

Долг (не сделано в этом тикете):
- Файл, удалённый в Pipedrive, не уходит в корзину CRM; переименованный — не переименовывается.
- Файлы сделки, перенесённой в другой проект, остаются у прежней копии.
- Проблема `FILE_TOO_LARGE` не снимается сама.
- Файлы проекта, вышедшего из зеркала (`no_mirror`), не повторяются; после выхода проекта его файлы дают отказы `PENDING_LINK`.
