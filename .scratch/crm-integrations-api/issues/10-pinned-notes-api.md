# Закреплённые заметки: столбец pinned_at, закрепить и открепить, отбор закреплённых — сессией и ключом

Type: task
Status: open
Risk: high
Blocked by: 03, 06
Source: решение владельца 2026-12-04 (эпик crm-integrations-api, пункт 2 — закреплённые заметки); .scratch/crm-integrations-api/spec.md («Термины», «API по пробелам», 10–11; «Решено без владельца — подтвердить» — чужие заметки и предел); docs/research/integrations/webhooks-leads.md и analytics-kwiga.md (webhooks закрепляет заметку встречи и открепляет при отмене; support-form читает закреплённые); после 03 и 06 — у них миграции и `packages/db/src/schema.ts`

## Что сделать

1. Миграция (следующий свободный номер): `note.pinned_at timestamptz null`; частичный индекс `(project_id, deal_id) where pinned_at is not null` (и так же для `contact_id`, `organization_id`). Тип — в `packages/db/src/schema.ts`.
2. Маршруты заметок (`apps/api/src/notes/openapi.ts:66`, `apps/api/src/notes/notes.ts:321`) для сделок, контактов и организаций:
   - `PUT /v1/{deals|contacts|organizations}/{id}/notes/{noteId}/pin` — закрепить, `DELETE .../pin` — открепить; оба идемпотентны, ответ — заметка;
   - `POST .../notes` — необязательный `pinned: true`;
   - `GET .../notes?pinned=true|false` — отбор; порядок и курсор прежние;
   - в ответе заметки — `pinnedAt` (момент или `null`).
3. Права: закрепить и открепить — право изменять запись (`deals`/`contacts`/`organizations`: изменять) и запись в охвате изменения; любую заметку записи, не только свою, и пользователем, и ключом. Заметка в корзине — `404 NOTE_NOT_FOUND`. Не больше 100 закреплённых на запись, как в Pipedrive; 101-я — `422 PIN_LIMIT_REACHED`. Интерфейс («Фокус», «Закріпити» в «Історії») — `crm-pipedrive-look/32`, не этот тикет. Правка текста по-прежнему — только своей заметки у ключа.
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
- [ ] Тест прав: ключ без «сделки: изменять» — `403`; сделка вне охвата изменения — `404`; заметка в корзине — `404`.
- [ ] Тест: закрепление не меняет `deal.updated_at`; 101-я закреплённая заметка сделки — `422 PIN_LIMIT_REACHED`.
- [ ] Тест изоляции: ключ проекта B не закрепляет заметку проекта A и не видит её в `?pinned=true`.
- [ ] Тест для контакта и организации: закрепить, открепить, отбор.
- [ ] Тест журнала: закрепление ключом пишет `note.pinned` с автором-ключом; экран журнала показывает подпись uk и ru.
- [ ] `GET /v1/openapi.json` описывает `pin`, `pinned` и `pinnedAt`.
- [ ] `pnpm verify` зелёный (CI).

Проверка: max-review и линза безопасности (`security`) — изменение чужих заметок ключом.

## Результат
