# Закреплённые заметки из Pipedrive

Type: task
Status: open
Blocked by: 14, 15
Source: решение оркестратора 2026-12-04 — перенос закреплённых заметок передан сюда из эпиков `crm-integrations-api` и `crm-pipedrive-look`; модель — `crm-pipedrive-look/02` (столбец `note.pinned_at`; бывший `crm-integrations-api/10`, перенесён в `crm-pipedrive-look` по новому порядку эпиков — решение владельца 2026-12-04), формат заметок — `crm-pipedrive-look/45` (ответ владельца C); после `crm-pipedrive-look/02` и `crm-pipedrive-look/45` (номера другого эпика — здесь, а не в `Blocked by`); .scratch/crm-pipedrive-sync/spec.md («Метки, закреплённые заметки, личные настройки вида»; вопрос В14 — заменён новым порядком эпиков)

## Что сделать

**Начинать после слияния в `main` тикетов `crm-pipedrive-look/02` (столбец `note.pinned_at`) и `crm-pipedrive-look/45` (заметки с форматированием).** По новому порядку эпиков они в `main` до начала этого эпика, тикет идёт в своей волне 7. Номера тикетов другого эпика в `Blocked by` не читаются — зависимость записана здесь и в `Source:`.

1. Запись заметки (`apps/api/src/pipedrive-sync/notes.ts`, тикет 14): флаги заметки Pipedrive `pinned_to_deal_flag`, `pinned_to_person_flag`, `pinned_to_organization_flag` (**проверить** пробным прогоном) → `note.pinned_at` у заметки той записи, к которой она привязана в CRM; время закрепления — `update_time` заметки (точного времени Pipedrive не отдаёт).
2. Открепили в Pipedrive — `pinned_at = null`; больше 100 закреплённых у записи — первые 100 по времени, проблема не блокирующая.
3. Без событий, без сдвига «Час оновлення» сделки, без записи в журнал (запись синхронизации, `withSyncProject`).

## Where in code

- `apps/api/src/pipedrive-sync/notes.ts` и тест

## Done when

- [ ] Тест (поддельный Pipedrive): заметка, закреплённая на сделке, — `pinned_at` не пуст; на контакте — тоже; незакреплённая — `null`.
- [ ] Тест: открепили в Pipedrive — после опроса `pinned_at = null`; повтор — без изменений.
- [ ] Тест: `deal.updated_at` не сдвинулся, событий нет.
- [ ] Пункт приёмки `spec.md` 15 (закреплённые заметки старой сделки на месте) проходит.
- [ ] `pnpm verify` зелёный.

## Результат
