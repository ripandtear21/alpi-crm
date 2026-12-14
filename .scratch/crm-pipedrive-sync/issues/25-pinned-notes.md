# Закреплённые заметки из Pipedrive

Type: task
Status: claimed 2026-12-14T01:04Z
Branch: crm-pipedrive-sync/25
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
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 (закрепление: сделка, контакт, организация, лид, без флага) · mac - · cfbf99851a7cbe3ca7c3dde19e8bd2eb55e7accc
- [ ] Тест: открепили в Pipedrive — после опроса `pinned_at = null`; повтор — без изменений.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 (открепили — null, повтор unchanged; опрос — через upsertNote) · mac - · cfbf99851a7cbe3ca7c3dde19e8bd2eb55e7accc
- [ ] Тест: `deal.updated_at` не сдвинулся, событий нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 (deal.updated_at, webhook_event, change_log) · mac - · cfbf99851a7cbe3ca7c3dde19e8bd2eb55e7accc
- [ ] Пункт приёмки `spec.md` 15 (закреплённые заметки старой сделки на месте) проходит.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/notes.test.ts` exit 0 (GET /v1/deals/:id/notes?pinned=true отдаёт закреплённые в Pipedrive) · mac - · cfbf99851a7cbe3ca7c3dde19e8bd2eb55e7accc
- [ ] `pnpm verify` зелёный.

## Результат

- `apps/api/src/pipedrive-sync/notes.ts`: флаги `pinned_to_deal_flag`, `pinned_to_lead_flag`, `pinned_to_person_flag`, `pinned_to_organization_flag` (заметка v1, `PdNote.pinnedTo`) → `note.pinned_at` в записи заметки (`writeNote`), предел — `balancePins`. Тест — `notes.test.ts`, раздел «закрепление» (поддельные ответы Pipedrive, запись ролью приложения, ответ `GET /v1/deals/:id/notes?pinned=true`).
- Какой флаг: только флаг той записи, к которой заметка привязана в CRM (`pinWanted`): у заметки сделки — флаг сделки, у заметки лида (сделка лида по ссылке `lead`) — флаг лида, у контакта — флаг персоны, у организации — флаг организации. Заметка сделки, закреплённая в Pipedrive только на персоне, в CRM не закреплена (тест).
- Время закрепления — `update_time` версии, которая закрепила. Пока заметка закреплена, новые версии время не меняют; открепили — `null`; закрепили снова — время новой версии.
- Смена организации или автора (DELETE + INSERT, решение тикета 14): новая копия получает прежнее `pinned_at` той же записью, если заметка закреплена и на новой записи (тест). Перенос в другой проект — новая копия, время — `update_time` этой версии.
- Предел 100 (`MAX_PINNED_NOTES` из `apps/api/src/notes/openapi.ts`, тот же, что у API): у записи закреплены первые 100 живых по времени закрепления (при равном времени — по id заметки CRM). Остальные не закреплены и ждут с не блокирующей проблемой `NOTE_PIN_LIMIT` в проекте; ждущая с более ранним временем вытесняет самую позднюю. Открытая `NOTE_PIN_LIMIT` и есть признак «закреплена в Pipedrive, ждёт места»: место освободилось (открепили, удалили в Pipedrive, заметка ушла к другой записи) — его занимает самая ранняя ждущая (время — её `update_time`), проблема закрывается. Ждущую открепили или удалили — проблема закрывается. Счёт — под той же рекомендательной блокировкой записи (`note_pin:<id записи>`), что закрепление в API.
- Без событий, без сдвига «Час оновлення» сделки, без журнала: закрепление — update заметки в транзакции `withSyncProject` (тест).
- Решено без владельца, подтвердить: время закрепления не сдвигается новыми версиями закреплённой заметки (Pipedrive точного времени не отдаёт; иначе порядок «первые 100» менялся бы от правки текста).
- Решено без владельца, подтвердить: при равном времени закрепления порядок «первые 100» — по id заметки CRM (uuid), то есть произвольный, но устойчивый.
- Не проверено (нет токена Pipedrive): имена и тип флагов (`boolean` по документации v1 и данным `load-fake.ts`) и сдвигает ли Pipedrive `update_time` заметки при закреплении и откреплении. Если не сдвигает — опрос по `updated_since` и сверка по `update_time` (тикет 16) смену закрепления не увидят до следующей правки заметки. Проверить пробным прогоном; пробный прогон (`probe.ts`) флаги сейчас не снимает.
- Долг [low]: признак ожидания — открытая проблема `NOTE_PIN_LIMIT`; проблемы пишутся после коммита своей транзакцией (`flushIssues`). Сбой на этом шаге — заметка, вытесненная за предел, не закреплена и не ждёт: место ей не достанется до её следующей версии.
