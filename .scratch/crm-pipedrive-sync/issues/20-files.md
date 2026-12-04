# Файлы Pipedrive: перенос фоном в пределах бюджета

Type: task
Status: open
Risk: high
Blocked by: 19
Source: решение владельца 2026-12-04 (полный перенос, в том числе файлов; ADR 0008); .scratch/crm-pipedrive-sync/spec.md (вопросы В3 — сами файлы или ссылки, В5 — доля бюджета); docs/research/pipedrive-sync.md (разделы 2 — `GET /v1/files`, скачивание 20 токенов; 3.2 — 0,2–1 млн токенов, 1–2 ночи); после 19 — общий `apps/api/src/jobs/jobs.ts`

## Что сделать

**Ждёт ответа владельца на вопрос В3 (`spec.md`).** Ниже — по рекомендации (вариант а: сами файлы); при ответе «только ссылки» пункты 2–3 заменяются записью ссылки без скачивания.

`apps/api/src/pipedrive-sync/files.ts`:

1. Список файлов (`/v1/files`, по 100, `sort=update_time`) — строка `file` (`packages/db/migrations/0012_notes_files.ts:65`): имя, тип, размер, сделка/контакт/организация (по ссылкам), автор, `created_at`; ссылка `file`. Файлы Google Drive и другие ссылки — записью-ссылкой без скачивания.
2. Скачивание (`/v1/files/{id}/download`) — в хранилище CRM (`storage.put`, `apps/api/src/storage/storage.ts:36`); размер больше предела загрузки CRM — проблема `FILE_TOO_LARGE` (не блокирующая), файл остаётся ссылкой.
3. Фоновая задача pg-boss (`apps/api/src/jobs/jobs.ts`) ночью после истории (тикет 19): от новых файлов к старым, место остановки — `pipedrive_cursor.backfill_state`, стоп по доле бюджета (`PIPEDRIVE_SYNC_BACKGROUND_SHARE`, В5); новые файлы во время зеркала — через `/v1/recents?items=file` в опросе этого же задания.
4. Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at`; событий нет.
5. Имя файла из Pipedrive не попадает в путь на диске (путь — по id CRM).

## Where in code

- `apps/api/src/pipedrive-sync/files.ts` (новое) и тест
- `apps/api/src/jobs/jobs.ts`
- читает: `apps/api/src/files/files.ts`, `apps/api/src/storage/storage.ts` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive и временная папка хранилища): файл сделки скачан, байты совпадают, строка `file` с автором и датой из Pipedrive; ссылка Google Drive — запись без скачивания.
- [ ] Тест: имя `../../etc/passwd` не выходит за папку хранилища.
- [ ] Тест: предел бюджета — остановка и продолжение со следующего файла; повтор — без дублей и без повторного скачивания.
- [ ] Тест: файл больше предела — `FILE_TOO_LARGE`, ссылка вместо файла.
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — файлы клиентов на диске, путь файла.

## Результат
