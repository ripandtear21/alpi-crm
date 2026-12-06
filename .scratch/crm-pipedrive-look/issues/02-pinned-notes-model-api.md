# Закреплённые заметки: столбец pinned_at, закрепить и открепить, отбор закреплённых — сессией и ключом

Type: task
Status: done 2026-12-06T07:13Z
PR: #233
Branch: crm-pipedrive-look/02
Risk: high
Blocked by: 41
Source: перенесён из `crm-integrations-api/10` (решение оркестратора 2026-12-04 по новому порядку эпиков; номер 10 в том эпике свободен; номер 02 этого эпика, снятый раньше, восстановлен — это та же работа, модель закреплённых заметок); решение владельца 2026-12-04 (пункт 2 — «закреплённые заметки»; эпик `crm-integrations-api`, пункт 2 — закрепления для сервисов); .scratch/crm-pipedrive-look/spec.md («Модель данных» — закреплённые заметки; «Подтверждено владельцем 2026-12-04» — чужие заметки и предел); docs/research/integrations/webhooks-leads.md и analytics-kwiga.md на ветке `docs/crm-integrations-api` (webhooks закрепляет заметку встречи и открепляет при отмене; support-form читает закреплённые); после 41 — у него миграция, `packages/db/src/schema.ts`, коды журнала и `GLOSSARY.md`

## Что сделать

1. Миграция (следующий свободный номер): `note.pinned_at timestamptz null`; частичный индекс `(project_id, deal_id) where pinned_at is not null` (и так же для `contact_id`, `organization_id`). Тип — в `packages/db/src/schema.ts`.
2. Маршруты заметок (`apps/api/src/notes/openapi.ts:66`, `apps/api/src/notes/notes.ts:321`) для сделок, контактов и организаций:
   - `PUT /v1/{deals|contacts|organizations}/{id}/notes/{noteId}/pin` — закрепить, `DELETE .../pin` — открепить; оба идемпотентны, ответ — заметка;
   - `POST .../notes` — необязательный `pinned: true`;
   - `GET .../notes?pinned=true|false` — отбор; порядок и курсор прежние;
   - в ответе заметки — `pinnedAt` (момент или `null`).
3. Права: закрепить и открепить — право изменять запись (`deals`/`contacts`/`organizations`: изменять) и запись в охвате изменения; любую заметку записи, не только свою, и пользователем, и ключом. Заметка в корзине — `404 NOTE_NOT_FOUND`. Не больше 100 закреплённых на запись, как в Pipedrive; 101-я — `422 PIN_LIMIT_REACHED`. Кто закрепил, не хранится (видно в журнале). Интерфейс («Фокус», «Закріпити» в «Історії») — тикет 32. Правка текста по-прежнему — только своей заметки у ключа.
4. Закрепление и открепление не сдвигают «Час оновлення» сделки (триггер `crm-filters/21` — только на новую заметку) и не шлют событий; пишутся в журнал проекта с автором (`recordInRequest`, `apps/api/src/audit/record.ts`): коды `note.pinned` и `note.unpinned` в `PROJECT_AUDIT_ACTIONS` (`packages/shared/src/audit.ts`) и их подписи на экране журнала (`apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/locales/{uk,ru}/audit.json`).
5. `GLOSSARY.md` — термин «Закреплённая заметка» (текст — spec.md, «Термины»).

## Where in code

- новая миграция в `packages/db/migrations/`, `packages/db/src/schema.ts`
- `apps/api/src/notes/**`
- `packages/shared/src/audit.ts`, `apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/routes/settings/audit-page.test.tsx`, `apps/web/src/locales/uk/audit.json`, `apps/web/src/locales/ru/audit.json` — коды журнала `note.pinned|unpinned`
- `GLOSSARY.md`
- тест ключом — по образцу `apps/api/src/deals/api-key.test.ts`

## Done when

- [ ] Тест на embedded PostgreSQL: ключ создаёт заметку с `pinned: true`, `GET ?pinned=true` отдаёт её; менеджер открепляет; ключ закрепляет заметку менеджера — `200`; ключ меняет текст заметки менеджера — `403`, как раньше.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; сделка вне охвата изменения — `404`; заметка в корзине — `404`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] Тест: закрепление не меняет `deal.updated_at`; 101-я закреплённая заметка сделки — `422 PIN_LIMIT_REACHED`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] Тест изоляции: ключ проекта B не закрепляет заметку проекта A и не видит её в `?pinned=true`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] Тест для контакта и организации: закрепить, открепить, отбор.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] Тест журнала: закрепление ключом пишет `note.pinned` с автором-ключом; экран журнала показывает подпись uk и ru.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts apps/web/src/routes/settings/audit-page.test.tsx` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] `GET /v1/openapi.json` описывает `pin`, `pinned` и `pinnedAt`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/notes/pinned.test.ts` exit 0 · mac - · 011f65b7cebb38b1df7fbc76cfefd20297ca7418
  - evidence: review pass · PR #233 · - - · 8a8cd531b02676440db46b610d2e72ad17a9288b
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47618865751 · ci - · 8a8cd531b02676440db46b610d2e72ad17a9288b

Проверка: max-review и линза безопасности (`security`) — изменение чужих заметок ключом.

## Результат

- Миграция `packages/db/migrations/0051_note_pinned.ts`: `note.pinned_at timestamptz null`, частичные индексы `note_pinned_{deal,contact,organization}_idx` на `(project_id, <запись>) where pinned_at is not null`, роли приложения — `insert (pinned_at)` и `update (pinned_at)`. Тип — `NoteTable.pinned_at` в `packages/db/src/schema.ts`. Список миграций в `packages/db/src/project-isolation.test.ts` дополнен `0051_note_pinned` (тест перечисляет все миграции; файла нет в «Where in code», правка механическая).
- `apps/api/src/notes/notes.ts`: `pinNote` — `PUT` и `DELETE /v1/{deals|contacts|organizations}/:id/notes/:noteId/pin`, идемпотентны, ответ — заметка; `pinned: true` при создании (`readPinned`); отбор `?pinned=true|false` в `listNotes` с прежним порядком и курсором; `pinnedAt` в `NoteView`. Описание OpenAPI — `apps/api/src/notes/openapi.ts` (`pin`, `unpin`, `CreateNoteBody`, `NotesQuery`, `pinnedAt` в схеме `Note`).
- Права: право «изменять» запись (маршрут) и запись в охвате изменения (`entityFor(..., 'write')`); любая заметка записи — и пользователем, и ключом. Текст чужой заметки ключ по-прежнему не меняет (403).
- Предел `MAX_PINNED_NOTES = 100` живых закреплённых на запись (заметки в корзине не считаются) — `422 PIN_LIMIT_REACHED`, счёт под рекомендательной блокировкой записи (`pinAllowed`). Повтор закрепления уже закреплённой при пределе — 200.
- Журнал: `note.pinned` и `note.unpinned` (`packages/shared/src/audit.ts`), entity — `note`, details — `recordType`, `recordId`; пишутся только при изменении, создание с `pinned: true` пишет `note.pinned`. Подписи — `apps/web/src/routes/settings/audit-page.tsx`, `apps/web/src/locales/{uk,ru}/audit.json`.
- «Час оновлення» сделки: триггер `deal_touch` (0040) — только `after insert on note`; закрепление и открепление — update, тест подтверждает, что `deal.updated_at` не меняется.
- Термин «Закреплённая заметка» — `GLOSSARY.md`.
- Решено без владельца, подтвердить: сделка, видимая ключу или пользователю, но вне охвата изменения, — `403 PERMISSION_DENIED`, вне охвата чтения — `404 DEAL_NOT_FOUND`, как у `POST .../notes` (решение оркестратора 2026-12-06).
- Долг (вне тикета):
  - восстановление заметки из корзины (`restoreNote`) возвращает её закреплённой и пределом не ограничено — у записи может стать больше 100 закреплённых;
  - слияние контактов и сделок (`apps/api/src/merge`) переносит заметки вместе с `pinned_at` — у оставшейся записи может стать больше 100 закреплённых;
  - откат операций ключа (`crm-history/13`) не возвращает закрепление: оно не пишется в историю записи (`change_log`), только в журнал проекта.
