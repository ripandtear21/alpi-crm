# Организации и контакты: копия в каждом проекте со сделками

Type: task
Status: done 2026-12-13T20:39Z
PR: #332
Branch: crm-pipedrive-sync/09
Risk: high
Blocked by: 06, 07, 08
Source: решение владельца 2026-12-04 (полный перенос контактов и организаций; история контактов не переносится; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись»; решение владельца 2026-12-04 по вопросу В8 — контакт без сделок в ALPI; решение владельца 2026-12-04 «как в Pipedrive» — владелец у организаций: поле, колонка, перенос); ответ владельца D 2026-12-04 — поле «Власник» у контактов, как в Pipedrive; владелец контакта и организации — после `crm-pipedrive-look/46` (`contact.owner_id`, `organization.owner_id`, `ownerId`; номер другого эпика — здесь, а не в `Blocked by`); docs/research/pipedrive-sync.md (раздел 4.1, п. 2)

## Что сделать

Решение владельца 2026-12-04 по вопросу В8 (`spec.md`): контакт без сделок — в ALPI (один параметр в коде). Владелец контакта и владелец организации — модель `crm-pipedrive-look/46` (`contact.owner_id`, `organization.owner_id`), к началу этого эпика она в `main`.

`apps/api/src/pipedrive-sync/contacts.ts`:

1. Преобразование организации (`/api/v2/organizations`) и контакта (`/api/v2/persons`): имя, телефоны и email (нормализованные, как в `apps/api/src/contacts/`), адрес, организация контакта; ответственный контакта Pipedrive (`owner_id` персоны) → владелец контакта CRM `contact.owner_id` (`ensureMember`, тикет 06; ответ владельца D); ответственный организации Pipedrive (`owner_id` организации) → владелец организации CRM `organization.owner_id` так же (решение владельца 2026-12-04: «как в Pipedrive»), в `pipedrive_unmapped` не пишется; пользовательские поля (`mapCustomValues`, тикет 08), `created_at` и `updated_at` из Pipedrive.
2. `projectsOf(pdRecord)` — проекты, где у записи есть сделки (по маршруту воронок сделок из архива или из CRM); нет сделок — проект по умолчанию (В8).
3. `upsertOrganization`, `upsertContact` в каждом проекте из `projectTargets` — по ссылке; `update_time` не новее сохранённого — без изменений.
4. Поиск дублей CRM при записи не вызывается: пометку «возможный дубль» ставит только приём регистраций; синхронизация переносит записи как в Pipedrive.
5. Удаление и объединение — функции `trashLinked` и `mergeLinked` (переводят ссылку, проигравшая — в корзину) для тикета 16.
6. Без исходящих событий и записей `change_log`.

## Where in code

- `apps/api/src/pipedrive-sync/contacts.ts` (новое) и тест
- читает: `links.ts`, `context.ts`, `users.ts`, `fields.ts` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): контакт со сделками в воронках ALPI и «Франч» — по копии в каждом проекте, обе со ссылкой на один id; контакт без сделок — в проекте по умолчанию.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] Тест: телефоны, email, организация, пользовательские поля и даты — как в Pipedrive; `contact.owner_id` — участник проекта, соответствующий ответственному персоны Pipedrive (отключённый — отключённым участником); `organization.owner_id` — участник, соответствующий ответственному организации Pipedrive, в `pipedrive_unmapped` его нет; копия организации в проекте «Франч» получает владельца-участника «Франча».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] Тест: повтор — без дублей; запись со старым `update_time` не перезаписывает новую.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] Тест: `mergeLinked` — ссылка у победителя, проигравшая в корзине; `trashLinked` — в корзине, не стёрта (окончательно её сотрёт обычная очистка корзины через 30 дней, `apps/api/src/jobs/jobs.ts:52`, — см. `spec.md`, «Конфликты»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] Тест: исходящих событий нет, `change_log` пуст, пометок «возможный дубль» нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] Тест изоляции: копия в проекте A не видна из B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 338efdd15a0b256249fef7b9dbf01f944d4e343d
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · e99443d0dbb6d4cacd7f4095af1ea1b67031e29e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · f64058d21d046f7dcc0930b97ef0633c3245af08
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/contacts.test.ts` exit 0 · mac - · 4298d45bb5d0a2ac5e55b1d0820a2d48f404f158
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49160474542 · ci - · 0d6b7d8fd66b808a25d336543e95b0ae43126bdf

Проверка: max-review и линза безопасности (`security`) — персональные данные, корзина, проекты.

## Результат

- `apps/api/src/pipedrive-sync/contacts.ts`: `toOrganization`, `toPerson` (преобразование v2), `indexDeals` (воронки сделок из архива), `projectTargets` и `projectsOf`, `upsertOrganization`, `upsertContact`, `trashLinked`, `mergeLinked`; проект по умолчанию — `DEFAULT_PROJECT_CODE = 'alpi'`.
- Проекты записи: проекты маршрутов воронок её сделок (удалённые сделки не в счёт, воронка без маршрута — тоже) и проекты, где копия уже есть; ничего — ALPI. Организация — ещё и в проектах своих персон (иначе у копии контакта не было бы организации; удалённые персоны не в счёт). Без указателя сделок (опрос, тикет 16) — только по копиям в CRM.
- Участие владельцу (`ensureMember`) заводится только в проектах сделок записи и в проекте по умолчанию, когда запись больше никуда не попала (`ProjectTarget.addOwnerMember`); `upsertOrganization` и `upsertContact` принимают только `ProjectTarget[]`. В проекте, куда организация попала только через персон (в том числе в проект по умолчанию через персону без сделок), и в проекте, где копия уже есть, владелец ставится, только если ответственный уже участник этого проекта; иначе копия без владельца (`owner_id` null) и без проблемы `UNKNOWN_USER`. Ответственного там нельзя сопоставить (нет учётной записи, конфликт ссылки) — прежний владелец копии не меняется. Копия без владельца получает его и при той же версии Pipedrive, когда в проекте появилось право на участие (свои сделки), — `updated_at` не меняется; копия в корзине владельца так не получает. Если ответственного при этом сопоставить нельзя, `fillMissingOwner` поднимает блокирующую `UNKNOWN_USER`, а исход записи остаётся `unchanged`. Причина — ревью безопасности: новое участие дало бы менеджеру «Франча» общую очередь сделок ALPI (`apps/api/src/deals/scope.ts`). Следствие: при опросе (без указателя сделок) смена ответственного на пользователя, который ещё не участник проекта, оставляет копию без владельца.
- Уже существующая копия обновляется, даже если сделок в её проекте больше нет: в корзину копию переводят только удаление и объединение в Pipedrive.
- Ответственный не сопоставлен (`UNKNOWN_USER`, блокирующая) — копия в проекте не пишется и не меняется (`blocked`), как «блокирующая для его записей» тикета 06. После успешного `ensureMember` закрываются проектные `UNKNOWN_USER` и `MEMBER_NOT_DISABLED` этого пользователя; `MEMBER_NEEDS_REVIEW` не закрывается — доступ решает администратор.
- Организации контакта в проекте нет — контакт без организации и проблема `PENDING_LINK` (не блокирующая); следующий проход досвязывает и при том же `update_time`.
- Телефон или email, который не разбирается, имя или адрес длиннее предела столбца — в `pipedrive_unmapped` записи под ключом `standard_fields` (рядом с `custom_fields` тикета 08).
- `is_deleted` в записи Pipedrive — копия в корзину (`trashed`), её `updated_at` = `update_time` удаления, новая не создаётся; более старая живая версия копию из корзины не возвращает, более новая — возвращает. (уточнено 2026-12-24, тикет crm-pipedrive-sync/39: копию, которую убрала синхронизация, возвращает и та же версия, а более старая — когда её прочитали по id; удалённую в CRM и слитую — нет)
- `mergeLinked`: ссылка проигравшей (и id, слитые в неё раньше) переводится на копию победителя, контакты организации-проигравшей — на организацию-победителя, проигравшая — в корзину; `PENDING_LINK` проигравшей персоны закрывается. Копии победителя в проекте нет — копия проигравшей становится его копией и остаётся живой: ссылка победителя становится основной (ссылки проигравшей сдвигаются позже по `created_at`), и карточка показывает номер победителя.
- Удаление id Pipedrive (`trashLinked` или `is_deleted`): удалён перенесённый id копии (проигравший при объединении) — снимается только его ссылка (`unlinked`), живая копия победителя в корзину не уходит. Удалён основной id (самая ранняя ссылка, как номер в карточке, тикет 03) — копия в корзину, перенесённые ссылки её не спасают и снимаются: после восстановления основного id в Pipedrive возвращается та же копия, а сверка удаления проигравшего её уже не находит. `PENDING_LINK` удалённой персоны закрывается.
- `created_by` у копий не ставится: по решению владельца из эпика `crm-pipedrive-look` владелец контакта не влияет на видимость (`.scratch/crm-pipedrive-look/spec.md:30`), поэтому контакт без сделок виден только охвату «все».
- Долг: `pipedrive_unmapped` (`custom_fields` и `standard_fields`) не чистится при окончательном удалении из корзины (`apps/api/src/trash/purgers.ts:90-110`) — тикет 28 (`.scratch/crm-pipedrive-sync/issues/28-purge-pipedrive-unmapped.md`).
- Долг для тикета 16: при объединении организаций сделки, заметки и задачи с `organization_id` проигравшей остаются на её копии в корзине (переводятся только контакты) — Pipedrive присылает их перенос своими изменениями (`spec.md:128`); тикет 16 должен это проверить.
- Долг для тикета 16: у контакта без сделок, чья копия есть только в ALPI, проект по умолчанию приходит через существующую копию без права на участие (`apps/api/src/pipedrive-sync/contacts.ts:375-376`, `:405-409`). Смена ответственного на пользователя, который ещё не участник ALPI, оставляет копию без владельца.
