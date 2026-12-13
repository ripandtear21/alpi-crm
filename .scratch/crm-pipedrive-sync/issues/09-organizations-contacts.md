# Организации и контакты: копия в каждом проекте со сделками

Type: task
Status: claimed 2026-12-13T19:47Z
Branch: crm-pipedrive-sync/09
Risk: high
Blocked by: 06, 07, 08
Source: решение владельца 2026-12-04 (полный перенос контактов и организаций; история контактов не переносится; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»; решение владельца 2026-12-04 по вопросу В8 — контакт без сделок в ALPI; решение владельца 2026-12-04 «как в Pipedrive» — владелец у организаций: поле, колонка, перенос); ответ владельца D 2026-12-04 — поле «Власник» у контактов, как в Pipedrive; владелец контакта и организации — после `crm-pipedrive-look/46` (`contact.owner_id`, `organization.owner_id`, `ownerId`; номер другого эпика — здесь, а не в `Blocked by`); docs/research/pipedrive-sync.md (раздел 4.1, п. 2)

## Что сделать

Решение владельца 2026-12-04 по вопросу В8 (`spec.md`): контакт без сделок — в ALPI (один параметр в коде). Владелец контакта и владелец организации — модель `crm-pipedrive-look/46` (`contact.owner_id`, `organization.owner_id`), к началу этого эпика она в `main`.

`apps/api/src/pipedrive-sync/contacts.ts`:

1. Преобразование организации (`/api/v2/organizations`) и контакта (`/api/v2/persons`): имя, телефоны и email (нормализованные, как в `apps/api/src/contacts/`), адрес, организация контакта; ответственный контакта Pipedrive (`owner_id` персоны) → владелец контакта CRM `contact.owner_id` (`ensureMember`, тикет 06; ответ владельца D); ответственный организации Pipedrive (`owner_id` организации) → владелец организации CRM `organization.owner_id` так же (решение владельца 2026-12-04: «как в Pipedrive»), в `pipedrive_unmapped` не пишется; пользовательские поля (`mapCustomValues`, тикет 08), `created_at` и `updated_at` из Pipedrive.
2. `projectsOf(pdRecord)` — проекты, где у записи есть сделки (по маршруту воронок сделок из архива или из CRM); нет сделок — проект по умолчанию (В8).
3. `upsertOrganization`, `upsertContact` в каждом проекте из `projectsOf` — по ссылке; `update_time` не новее сохранённого — без изменений.
4. Поиск дублей CRM при записи не вызывается: пометку «возможный дубль» ставит только приём регистраций; синхронизация переносит записи как в Pipedrive.
5. Удаление и объединение — функции `trashLinked` и `mergeLinked` (переводят ссылку, проигравшая — в корзину) для тикета 16.
6. Без исходящих событий и записей `change_log`.

## Where in code

- `apps/api/src/pipedrive-sync/contacts.ts` (новое) и тест
- читает: `links.ts`, `context.ts`, `users.ts`, `fields.ts` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): контакт со сделками в воронках ALPI и «Франч» — по копии в каждом проекте, обе со ссылкой на один id; контакт без сделок — в проекте по умолчанию.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] Тест: телефоны, email, организация, пользовательские поля и даты — как в Pipedrive; `contact.owner_id` — участник проекта, соответствующий ответственному персоны Pipedrive (отключённый — отключённым участником); `organization.owner_id` — участник, соответствующий ответственному организации Pipedrive, в `pipedrive_unmapped` его нет; копия организации в проекте «Франч» получает владельца-участника «Франча».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] Тест: повтор — без дублей; запись со старым `update_time` не перезаписывает новую.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] Тест: `mergeLinked` — ссылка у победителя, проигравшая в корзине; `trashLinked` — в корзине, не стёрта (окончательно её сотрёт обычная очистка корзины через 30 дней, `apps/api/src/jobs/jobs.ts:52`, — см. `spec.md`, «Конфликты»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] Тест: исходящих событий нет, `change_log` пуст, пометок «возможный дубль» нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] Тест изоляции: копия в проекте A не видна из B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — персональные данные, корзина, проекты.

## Результат

- `apps/api/src/pipedrive-sync/contacts.ts`: `toOrganization`, `toPerson` (преобразование v2), `indexDeals` (воронки сделок из архива), `projectsOf`, `upsertOrganization`, `upsertContact`, `trashLinked`, `mergeLinked`; проект по умолчанию — `DEFAULT_PROJECT_CODE = 'alpi'`.
- Проекты записи: проекты маршрутов воронок её сделок (удалённые сделки не в счёт, воронка без маршрута — тоже) и проекты, где копия уже есть; ничего — ALPI. Организация — ещё и в проектах своих персон (иначе у копии контакта не было бы организации). Без указателя сделок (опрос, тикет 16) — только по копиям в CRM.
- Уже существующая копия обновляется, даже если сделок в её проекте больше нет: в корзину копию переводят только удаление и объединение в Pipedrive.
- Ответственный не сопоставлен (`UNKNOWN_USER`, блокирующая) — копия в проекте не пишется и не меняется (`blocked`), как «блокирующая для его записей» тикета 06. После успешного `ensureMember` закрываются проектные `UNKNOWN_USER` и `MEMBER_NOT_DISABLED` этого пользователя; `MEMBER_NEEDS_REVIEW` не закрывается — доступ решает администратор.
- Организации контакта в проекте нет — контакт без организации и проблема `PENDING_LINK` (не блокирующая); следующий проход досвязывает и при том же `update_time`.
- Телефон или email, который не разбирается, имя или адрес длиннее предела столбца — в `pipedrive_unmapped` записи под ключом `standard_fields` (рядом с `custom_fields` тикета 08).
- `is_deleted` в записи Pipedrive — копия в корзину (`trashed`), новая не создаётся; живая и более новая запись Pipedrive возвращает копию из корзины.
- `mergeLinked`: копии победителя в проекте нет — копия проигравшей становится его копией (ссылка победителя на неё) и остаётся живой. Номер Pipedrive у такой копии показывается по самой ранней ссылке — останется номер проигравшей (`shortcut:` в коде).
- `created_by` у копий не ставится (автора записи Pipedrive тикет не переносит): контакт без сделок виден только охвату «все». Нужно ли ставить автора или владельца — вопрос владельцу.
