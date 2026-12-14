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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] Тест: имя `../../etc/passwd` не выходит за папку хранилища.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] Тест: предел бюджета — остановка и продолжение со следующего файла; повтор — без дублей и без повторного скачивания.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] Тест: файл больше предела — `FILE_TOO_LARGE`, ссылка вместо файла.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] Тест: картинка заметки Pipedrive скачана — заметка пересобрана, в `note.text` `img` с путём файла CRM того же проекта, `pipedrive_unmapped` для заметки снят; запросов к внешним адресам картинок нет (поддельный `fetch` видит только адреса Pipedrive API).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 01caaefb
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · 520a7d57
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/files.test.ts` exit 0 · mac - · edcce951
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — файлы клиентов на диске, путь файла.

## Результат

Сделано (`apps/api/src/pipedrive-sync/files.ts`, задача истории в `apps/api/src/jobs/jobs.ts`):

- Ночная задача истории (тикет 19) после истории переносит файлы. Ошибка истории не отменяет файлы; первая ошибка пробрасывается задаче. Порядок внутри запуска: картинки заметок, ждущих в `pipedrive_unmapped` → повтор оборванных и отказавших → `/v1/recents?items=file` с прошлого запуска (с запасом 5 минут; первый запуск его пропускает) → проход `/v1/files` с `sort=update_time DESC` по 100. Место прохода — `pipedrive_cursor.backfill_state` (сущность `file`). Каждая следующая страница читается с перекрытием в полстраницы, продолжение следующим запуском — на страницу раньше: файлы, удалённые в Pipedrive во время запуска или между запусками, не сдвигают список мимо непройденных.
- Бюджет: доля суток `PIPEDRIVE_SYNC_BACKGROUND_SHARE` общая с историей — файлам остаётся доля минус потраченное сегодня историей и файлами.
- Путь на диске — только `objectKey(<id проекта>, <новый uuid файла CRM>)`; имя из Pipedrive идёт только в `file.name` (`readFileName` загрузки CRM, иначе `pipedrive-<id>`).
- Предел — `MAX_FILE_BYTES` загрузки CRM: по размеру из списка (без скачивания), по `Content-Length` и по прочитанным байтам. Больше предела — проблема `FILE_TOO_LARGE` (не блокирующая) и запись-ссылка.
- Тип — по содержимому (`detectContentType` загрузки CRM), заголовку Pipedrive не верим.
- Скачивание: клиент (`pipedrive-filters/client.ts`) получил `getPage` и `download`. Перенаправления — не больше 3, только https на хосты списка `DOWNLOAD_HOSTS` (сейчас `pipedrive.com` и поддомены), без логина в адресе; токен уходит только на адрес API. Кусок тела не пришёл за таймаут клиента — `PipedriveTimeout`.
- Перенаправление скачивания на хост не из `DOWNLOAD_HOSTS` — общий отказ, а не отказ одного файла: запуск останавливается (статус `redirect`), попытки не засчитываются, файл возвращается в начало повтора, открывается блокирующая проблема аккаунта `FILES_REDIRECT`, где `pipedrive_id` — имя хоста (без пути и подписи адреса). Хост дописывают в `DOWNLOAD_HOSTS` после пробного запуска с настоящим токеном; первое удачное скачивание закрывает проблему. Проверка Pipedrive после серии отказов перенаправление не глотает, у него свой код `PD_REDIRECT`.
- Запись — `withSyncProject`: проверка зеркала и живой записи (FOR SHARE) в транзакции, `created_at` из Pipedrive, автор — участник проекта по пользователю Pipedrive; `deal.updated_at` не сдвигается, событий нет. Запись ушла в корзину за время скачивания — объект удаляется, отказ `PENDING_LINK` с попыткой и повтор: запись, возвращённая из корзины, файл получает.
- Отказ по одному файлу — код и число попыток в `failures` (не больше `HISTORY_MAX_ATTEMPTS`); запуск обрывают только остановка расхода, 401, 429, сеть и база. Серия отказов «Pipedrive не отвечает» — проверка последнего удачного файла (или `/users`); не ответил — попытки серии отменяются, файлы серии из повтора возвращаются в начало очереди, место прохода — к странице первого файла серии (общий `undoStreak` с историей, `history-state.ts`), запуск обрывается. Запись списка не той формы с id — отказ `PD_BAD_RECORD`.
- Картинки заметок: файл скачивается к записи заметки в проекте заметки (заметка в двух проектах зеркала — в оба), затем `convertNote` (только по проектам зеркала) один раз пересобирает заметку — в тексте `img` с путём файла CRM, раздел исходного HTML снимается, когда все картинки на месте. Принимается только файл самой заметки (`note_id`) или файл той же записи Pipedrive (сделка, лид, контакт, организация), что и заметка: копия записи файла в проекте заметки — это запись заметки. Id чужого файла в `<img>` (другого проекта или другой записи того же проекта) — исход `not_note_file` до скачивания: файл к записи заметки не попадает, пара `<проект>:<id>` запоминается (`foreignImages`) и в этом проекте больше не запрашивается; в другом проекте той же заметки картинка решается заново, отказы скачивания самого файла (`failures`) это не трогает. Картинка, которой в Pipedrive больше нет (404, удалена), запрашивается один раз; исходный HTML остаётся. Запросов к внешним адресам картинок нет.
- Записи-ссылки файлов заметки (раздел `files` строки заметки в `pipedrive_unmapped`) переживают пересборку заметки и запись заметки опросом: `notes.ts` снимает только раздел исходного HTML, строку — только пустую.
- Ход для страницы состояния (тикет 21, `BACKFILL_ENTITIES.files`): `done` — перенесённые (скачанные и записи-ссылки в проектах зеркала) и пройденные без переноса, которые не повторяются (`deleted`, `not_found`, `no_target` — только файл задачи или товара); файл, перенесённый и потом удалённый в Pipedrive, считается один раз; отказы в `done` не входят. `total` — не меньше прочитанного списка и `done` с отказами: законченный проход без отказов даёт `done = total`.

Изменены общие помощники (поведение прежних вызовов то же, тесты прежних модулей зелёные):
- `client.ts`: `getAll` переписан поверх общего `page()`; `request()` разделён на `respond()` и `request()`; `PipedriveRedirect` несёт имя хоста; константа `DOWNLOAD_HOSTS`.
- `history.ts`: экспортированы `isFatal`, `failureCode` (новый код `PD_REDIRECT`), `PIPEDRIVE_DOWN_CODE`, `pipedriveAnswers(probe)` (принимает проверочный запрос, перенаправление бросает), `authorMember` (было внутреннее `member`). Отмена серии — через общий `undoStreak`.
- `history-state.ts`: общие `readBackfillState`, `updateBackfillState`, `undoStreak`, `failureSchema`, `utcDay`.
- `notes.ts`: экспортированы `noteImageFileIds`, `liveRecord`, `noteRow`; `convertNote` принимает необязательный список проектов; `writeSourceHtml` снимает только свой раздел.
- `status.ts`: константа сущности файлов; `index.ts` передаёт хранилище в задачи Pipedrive.

Решено без владельца, подтвердить:
1. Записи-ссылки (Google Drive и другие внешние, больше предела, пустой файл) лежат в `pipedrive_unmapped` записи CRM, к которой относится файл, раздел `files`: id файла Pipedrive → имя, причина, адрес (только https). Причина: строка `file` требует `storage_key` и размер больше нуля. Очистка корзины удаляет такие строки вместе с записью. Файл уже записан ссылкой у любой записи проекта — второй записи-ссылки нет.
2. Тип не определён по содержимому — файл хранится как `application/octet-stream` (выдаётся всегда вложением, с `nosniff` и `sandbox`), а не отклоняется.
3. К чему привязан файл: сделка → сделка лида → контакт → организация (первая указанная ссылка; копии ещё нет — отказ `PENDING_LINK`, повтор позже); иначе запись заметки, если у файла есть `note_id`. Сделка в нескольких проектах — проект выбирает общее правило зеркала (ALPI).
4. Файл только задачи или товара (без сделки, лида, контакта, организации и заметки) не переносится: в CRM файлы есть только у сделок, контактов и организаций. Исход `no_target`, без проблемы для администратора; в ходе он считается пройденным.
5. Перенаправление скачивания разрешено только на хосты `DOWNLOAD_HOSTS` (сейчас `pipedrive.com`); на любой другой хост — остановка переноса и блокирующая проблема `FILES_REDIRECT` с именем хоста. Любой https-хост не разрешается: сервер CRM не должен ходить по адресу из ответа (в том числе во внутреннюю сеть). Куда реально перенаправляет `/v1/files/{id}/download`, не проверено без настоящего токена: если на хранилище вне `pipedrive.com`, перенос встанет на первом файле до того, как хост допишут в `DOWNLOAD_HOSTS`.
6. Картинка заметки принимается, если файл прикреплён к этой заметке (`note_id`) или его своя запись Pipedrive — та же, что у заметки (первая ссылка файла: сделка, лид, контакт, организация — против записи заметки). Второе условие нужно на случай, если у вставленных картинок в Pipedrive нет `note_id` (не проверено на настоящих данных). Файл другой записи того же проекта не принимается: сделки проекта видны по охвату владельца. Цена: картинка заметки контакта, которая на деле файл сделки этого контакта (без `note_id`), в заметке не покажется.
7. `total` хода — не меньше `done` + отказов; до конца прохода это не полное число файлов Pipedrive, а прочитанное.

Долг (не сделано в этом тикете):
- Файл, удалённый в Pipedrive, не уходит в корзину CRM; переименованный — не переименовывается.
- Файлы сделки, перенесённой в другой проект, остаются у прежней копии.
- Проблема `FILE_TOO_LARGE` не снимается сама.
- Файлы проекта, вышедшего из зеркала (`no_mirror`), не повторяются; после выхода проекта его файлы дают отказы `PENDING_LINK` (и тратят на них три попытки).
- Общий механизм «попытка → отказ → серия → проверка → откат» для истории и файлов, общие с загрузкой CRM `limitedBody`/`TooLarge`, общая блокировка синхронизации для переноса файлов, объект-сирота при падении между записью в хранилище и фиксацией транзакции — в новый тикет (решение оркестратора, круг 1 ревью).
