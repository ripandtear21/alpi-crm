# Заметки

Type: task
Status: open
Blocked by: 11
Source: решение владельца 2026-12-04 (перенос заметок; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»; «Решено без владельца»: комментарии к заметкам не переносятся); docs/research/pipedrive-sync.md (раздел 2: `GET /v1/notes`, `updated_since`)

## Что сделать

`apps/api/src/pipedrive-sync/notes.ts`:

1. Заметки (`/v1/notes`, страницы v1): текст (HTML Pipedrive → формат заметки CRM: допустимые теги или текст, без скриптов и внешних ресурсов), автор (`ensureMember`), сделка, контакт или организация (по ссылкам), закреплена ли (если в CRM есть отметка), `created_at` (функцией `pipedrive_apply_source_times`, тикет 02: у роли приложения нет права вставки `note.created_at`, `0012_notes_files.ts:90-94`), `updated_at`.
2. Заметка, привязанная к нескольким записям Pipedrive (сделка и контакт), — к сделке, если она есть, как в карточке Pipedrive.
3. Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at` сделки; событий нет.
4. Удалённые заметки списком не получить — их находит ночная сверка (тикет 16) по набору id.
5. Повтор и старое `update_time` — как у сделок.

## Where in code

- `apps/api/src/pipedrive-sync/notes.ts` (новое) и тест
- читает: `packages/db/migrations/0012_notes_files.ts`, `apps/api/src/notes/**` (очистка HTML, если есть) — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): заметки сделки, контакта, организации — текст, автор, даты, привязка как в Pipedrive.
- [ ] Тест: `<script>` и `onerror` в HTML заметки не попадают в CRM.
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
- [ ] Тест: повтор — без дублей; старое `update_time` не перезаписывает.
- [ ] `pnpm verify` зелёный.

## Результат
