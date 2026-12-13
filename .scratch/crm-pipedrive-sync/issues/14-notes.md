# Заметки

Type: task
Status: claimed 2026-12-13T22:50Z
Branch: crm-pipedrive-sync/14
Risk: high
Blocked by: 11, 29
Source: решение владельца 2026-12-04 (перенос заметок; ADR 0008); ответ владельца C 2026-12-04 — заметки с форматированием, как в Pipedrive, перенесённые показываются с форматированием: после `crm-pipedrive-look/45` (хранение безопасного подмножества HTML в `note.text`, общая функция очистки в `packages/shared/src/notes/`; номер другого эпика — здесь, а не в `Blocked by`); .scratch/crm-pipedrive-sync/spec.md («Запись»; «Подтверждено владельцем 2026-12-04»: комментарии к заметкам не переносятся); решение владельца 2026-12-04 «как в Pipedrive» — картинки в заметках показываются превью, только из файлов CRM, внешние адреса картинок не загружаются (правило `img` — `crm-pipedrive-look/45`); docs/research/pipedrive-sync.md (раздел 2: `GET /v1/notes`, `updated_since`)

## Что сделать

`apps/api/src/pipedrive-sync/notes.ts`:

1. Заметки (`/v1/notes`, страницы v1): текст — HTML Pipedrive хранится форматированным (жирный, курсив, подчёркнутый, списки, ссылки, переносы строк — как в Pipedrive) после очистки **общей функцией** `crm-pipedrive-look/45` из `packages/shared/src/notes/` — своей очистки синхронизация не заводит; что функция вырезала, в `pipedrive_unmapped` не пишется (это не данные). Показ в «Історії» и «Фокусі» — форматированный, интерфейсом `crm-pipedrive-look/45`. Автор (`ensureMember`), сделка, контакт или организация (по ссылкам), закрепление — тикет 25, `created_at` (функцией `pipedrive_apply_source_times`, тикет 02: у роли приложения нет права вставки `note.created_at`, `0012_notes_files.ts:90-94`), `updated_at`.
2. **Картинки заметки** (решение владельца 2026-12-04). `img`, чей адрес указывает на файл Pipedrive (id файла берётся из адреса; вид адреса сверяет пробный прогон, тикет 05), до очистки переписывается на путь файла CRM `/v1/{deals|contacts|organizations}/<id>/files/<id>` по ссылке `file` (тикет 20) — тогда очистка его оставляет и заметка показывает превью. Файл ещё не перенесён — заметка сохраняется без этой картинки, исходный HTML заметки Pipedrive кладётся в `pipedrive_unmapped` (`entity_type` `note`, `data.html`), и тикет 20 после переноса файла пересобирает заметку функцией `convertNote` этого тикета. `img` с любым другим адресом (внешний сайт, `data:`) удаляется очисткой и не сохраняется: внешние адреса картинок браузер не запрашивает. Путь файла CRM в `img` проверяется функцией `filterNoteImages(trx, projectId, html)` из `apps/api/src/notes/` (заводит `crm-pipedrive-look/45`; этот тикет её вызывает, каталог не правит): файл из проекта заметки и это картинка (JPEG, PNG, WebP, GIF); иначе `img` удаляется — синхронизация пишет заметки мимо API, и без этой проверки она бы пропала.
3. Заметка, привязанная к нескольким записям Pipedrive (сделка и контакт), — к сделке, если она есть, как в карточке Pipedrive.
4. Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at` сделки; событий нет.
5. Удалённые заметки списком не получить — их находит ночная сверка (тикет 16) по набору id.
6. Повтор и старое `update_time` — как у сделок.

## Where in code

- `apps/api/src/pipedrive-sync/notes.ts` (новое; экспорт `convertNote` для тикета 20) и тест
- общие помощники удаления, объединения, владельца и проблем — из тикета 29, не копировать из contacts.ts/deals.ts
- читает: `packages/db/migrations/0012_notes_files.ts`, `packages/shared/src/notes/**` (функция очистки `crm-pipedrive-look/45`), `apps/api/src/notes/**` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): заметки сделки, контакта, организации — текст, автор, даты, привязка как в Pipedrive.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] Тест форматирования: заметка Pipedrive с `<b>`, `<i>`, `<u>`, списком `<ul><li>`, ссылкой `https://` и переносами строк хранится с той же разметкой (её видит `GET …/notes`).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] Тест очистки HTML (отдельно): `<script>`, обработчики `on*` (`onerror`, `onclick`), ссылки `javascript:` и `data:`, атрибут `style`, `<iframe>`, `<object>`, `<svg>`, `<img>` с внешним адресом — удаляются общей функцией `crm-pipedrive-look/45`; в коде синхронизации нет своей очистки (проверка — тест вызывает ту же функцию, что маршрут заметок).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] **Тест картинок:** заметка Pipedrive с картинкой из уже перенесённого файла — в `note.text` `img` с путём файла CRM; файл ещё не перенесён — заметка без `img`, исходный HTML в `pipedrive_unmapped`, после `convertNote` с перенесённым файлом — `img` на месте и строка `pipedrive_unmapped` снята; `img` с `https://example.com/a.png` — удалён, в `pipedrive_unmapped` не попал. `img` на файл CRM другого проекта или на файл-не-картинку (PDF) — удалён той же проверкой, что в маршруте заметок.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] Тест: повтор — без дублей; старое `update_time` не перезаписывает.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · fb496af3576c7a4bd1fd63adfd7f0a79bd9f55ce
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 · mac - · bef81119f1845f7421de9f78bfb9f1ada2c46c6d
- [ ] `pnpm verify` зелёный.

Проверка: линза безопасности (`security`) — HTML заметок клиентов, адреса картинок.

## Результат

- `apps/api/src/pipedrive-sync/notes.ts`: `toNote` (заметка `GET /v1/notes`), `fetchNotes` (страницы v1, отбор `query`), `upsertNote`, `trashLinked` (удаление по id — для ночной сверки тикета 16) и `convertNote` (пересборка заметки после переноса файла — для тикета 20). Тест — `notes.test.ts` (API-стенд: настоящий PostgreSQL, запись ролью приложения, ответ `GET /v1/deals/:id/notes`).
- Текст (`notes.ts:374`): HTML Pipedrive проходит те же функции, что запись заметки в API (`noteTextFromInput`, `apps/api/src/notes/note-text.ts`): разбор входа `readNoteInput` (предел вложенности), проверка картинок по файлам-картинкам проекта `findNoteImages` (та же, что в `filterNoteImages`), одна общая очистка `sanitizeNoteInput` (`crm-pipedrive-look/45`), затем предел 20 000 символов (`MAX_NOTE_LENGTH`) и пустота. Предела длины входа (`MAX_NOTE_INPUT_LENGTH`, 100 000) до очистки нет: заметка с большой картинкой `data:` пишется — картинку вырезает очистка. Общий модуль `apps/api/src/notes/` не правился. Своей очистки HTML в синхронизации нет; тест считает запуски `sanitizeNoteInput` и сравнивает сохранённый текст с ответом `noteTextFromInput` и с заметкой, записанной через `POST /v1/deals/:id/notes`. Что очистка вырезала, никуда не пишется.
- Картинки: в атрибуте `src` тега `img` адрес файла Pipedrive (id файла — `classifyImageUrl` пробного прогона, тикет 05) заменяется путём файла CRM по ссылке `file` в проекте заметки (`notes.ts:276`). Теги `img` находятся без разбора HTML (`notes.ts:323`): HTML режется по `>`, значение атрибута с `>` режет тег неверно — тогда адрес не меняется и картинку удаляет очистка. Файла ещё нет — адрес остаётся, очистка удаляет картинку, исходный HTML заметки как есть ложится в `pipedrive_unmapped` (`data.standard_fields.content`; в тикете было `data.html`, но общий помощник `writeUnmappedSection` пишет только разделы из списка `UnmappedSection` (`fields.ts`), раздела для HTML заметки там нет), если он не длиннее 100 000 символов (`MAX_NOTE_INPUT_LENGTH`); длиннее — не хранится, заметка записана без этих картинок и поднимается не блокирующая `NOTE_SOURCE_TOO_LONG` (`notes.ts:86`). `convertNote` после переноса файла ставит картинку и снимает строку целиком. Заметка, у которой после очистки пусто, но есть ждущие перенос картинки, пишется с текстом-заглушкой `PENDING_IMAGES_TEXT` (`notes.ts:95`); длинный или слишком вложенный текст — `NOTE_TEXT_INVALID`, без заглушки.
- Привязка и проект (`notes.ts:616`): сделка, иначе сделка лида (ссылка `lead`, тикет 17), иначе контакт, а если живой копии контакта нет ни в одном проекте — организация. Проект — где у этой записи живая копия; копия в корзине — не связь; копии в нескольких проектах — ALPI (`chooseProject`, проект по умолчанию `defaultProjectId`). Заметка сделки не уходит в проект её контакта, пока сделки нет: записи нет ни в одном проекте — `PENDING_LINK` (проблема аккаунта, блокирующая), заметка не пишется. Автор — `ensureOwner` в проекте заметки; не сопоставлен — `UNKNOWN_USER`, заметка не пишется.
- Версии: изменение применяется, только если `update_time` новее `updated_at` копии. Та же версия только доделывает перенос: запись заметки сменилась (сделку слили) — копия переходит; сделку перенесли в другой проект — там новая копия, прежняя в корзину; сделку вернули — копия той же версии в корзине возвращается (когда в другом проекте живая копия этой же версии: это перенос, а не удаление), другая копия — в корзину. Смена сделки или контакта — UPDATE той же копии (права `update (deal_id)` миграции 0026 и `update (contact_id)` миграции 0027; `notes.ts:544`): id, `pinned_at` и история правок остаются. Версия старше копии в другом проекте ничего не пишет. Удаление (`active_flag = false`, `trashLinked`) — копии в корзину с `updated_at` = время удаления; более старая живая версия не возвращает, новая — возвращает.
- Проблемы заметки (`entity = 'note'`): `PENDING_LINK` (без проекта), `NOTE_TEXT_INVALID` (блокирующая, в проекте: после очистки длиннее 20 000 символов, вложен глубже предела или пуст без ждущих картинок; заметка не пишется, прежняя версия остаётся) и `NOTE_SOURCE_TOO_LONG` (не блокирующая). Закрываются состоявшейся записью (и в других проектах) или удалением — после транзакции, своими транзакциями (`flushIssues`); без текста заметки — только id и код.
- Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at` сделки, событий и журнала нет (тест).
- Решено без владельца, подтвердить: заметка контакта или организации с копиями в двух проектах — в ALPI, как у задач (тикет 13, решение владельца там). Заметка с контактом и организацией — к контакту в его проекте, даже если организации там нет; живой копии контакта нет нигде — к организации, в её проект (как задачи тикета 13). Заметка лида — к сделке лида.
- Решено без владельца, подтвердить: смена организации или автора заметки в Pipedrive — у роли приложения нет права менять `organization_id` и `author_id` заметки, поэтому прежняя копия удаляется и вставляется новая. Последствия: у заметки новый id, `pinned_at` сбрасывается (его снова ставит тикет 25 из Pipedrive), а триггер `note_history_purge` (миграция 0034) стирает её историю правок в `change_log`.
- Решено без владельца, подтвердить: текст-заглушка «Зображення з Pipedrive ще переноситься» у заметки, в которой после очистки нет ничего, кроме ещё не перенесённых картинок.
- Вопрос владельцу: заметки Pipedrive длиннее 20 000 символов после очистки (предел `note.text`) сейчас не переносятся (`NOTE_TEXT_INVALID`); сколько их — покажет пробный прогон.
- Долг: корзина заметки — свой запрос в `retireCopy` (`notes.ts:448`, комментарий `shortcut:`), а не `trashRow` из `trash-links.ts`: тот принимает только организацию, контакт и сделку. Когда тикет 13 (PR #342) расширит его тип, вызвать `trashRow` с `'note'`.
- Закрепление (`pinned_*_flag`) — тикет 25, здесь не переносится.
