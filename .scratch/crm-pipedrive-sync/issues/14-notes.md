# Заметки

Type: task
Status: open
Risk: high
Blocked by: 11
Source: решение владельца 2026-12-04 (перенос заметок; ADR 0008); ответ владельца C 2026-12-04 — заметки с форматированием, как в Pipedrive, перенесённые показываются с форматированием: после `crm-pipedrive-look/45` (хранение безопасного подмножества HTML в `note.text`, общая функция очистки в `packages/shared/src/notes/`; номер другого эпика — здесь, а не в `Blocked by`); .scratch/crm-pipedrive-sync/spec.md («Запись»; «Подтверждено владельцем 2026-12-04»: комментарии к заметкам не переносятся); docs/research/pipedrive-sync.md (раздел 2: `GET /v1/notes`, `updated_since`)

## Что сделать

`apps/api/src/pipedrive-sync/notes.ts`:

1. Заметки (`/v1/notes`, страницы v1): текст — HTML Pipedrive хранится форматированным (жирный, курсив, подчёркнутый, списки, ссылки, переносы строк — как в Pipedrive) после очистки **общей функцией** `crm-pipedrive-look/45` из `packages/shared/src/notes/` — своей очистки синхронизация не заводит; что функция вырезала, в `pipedrive_unmapped` не пишется (это не данные). Показ в «Історії» и «Фокусі» — форматированный, интерфейсом `crm-pipedrive-look/45`. Автор (`ensureMember`), сделка, контакт или организация (по ссылкам), закрепление — тикет 25, `created_at` (функцией `pipedrive_apply_source_times`, тикет 02: у роли приложения нет права вставки `note.created_at`, `0012_notes_files.ts:90-94`), `updated_at`.
2. Заметка, привязанная к нескольким записям Pipedrive (сделка и контакт), — к сделке, если она есть, как в карточке Pipedrive.
3. Запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at` сделки; событий нет.
4. Удалённые заметки списком не получить — их находит ночная сверка (тикет 16) по набору id.
5. Повтор и старое `update_time` — как у сделок.

## Where in code

- `apps/api/src/pipedrive-sync/notes.ts` (новое) и тест
- читает: `packages/db/migrations/0012_notes_files.ts`, `packages/shared/src/notes/**` (функция очистки `crm-pipedrive-look/45`), `apps/api/src/notes/**` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): заметки сделки, контакта, организации — текст, автор, даты, привязка как в Pipedrive.
- [ ] Тест форматирования: заметка Pipedrive с `<b>`, `<i>`, `<u>`, списком `<ul><li>`, ссылкой `https://` и переносами строк хранится с той же разметкой (её видит `GET …/notes`).
- [ ] Тест очистки HTML (отдельно): `<script>`, обработчики `on*` (`onerror`, `onclick`), ссылки `javascript:` и `data:`, атрибут `style`, `<iframe>`, `<object>`, `<svg>`, `<img>` с внешним адресом — удаляются общей функцией `crm-pipedrive-look/45`; в коде синхронизации нет своей очистки (проверка — тест вызывает ту же функцию, что маршрут заметок).
- [ ] Тест: `deal.updated_at` не сдвинулся на «сейчас»; событий нет.
- [ ] Тест: повтор — без дублей; старое `update_time` не перезаписывает.
- [ ] `pnpm verify` зелёный.

Проверка: линза безопасности (`security`) — HTML заметок клиентов.

## Результат
