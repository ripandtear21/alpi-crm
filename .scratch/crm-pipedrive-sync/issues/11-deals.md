# Сделки: запись 1:1 с датами Pipedrive, правила CRM как проблемы синхронизации

Type: task
Status: done 2026-12-13T21:58Z
PR: #336
Branch: crm-pipedrive-sync/11
Risk: high
Blocked by: 07, 09
Source: решения владельца 2026-12-04 (полный перенос сделок; правило одной открытой сделки человека в воронке остаётся; ADR 0008); .scratch/crm-pipedrive-sync/spec.md («Запись», «Конфликты»; решения владельца 2026-12-04 по вопросам В11 — сделки без контакта, В12 — вторые открытые сделки, В13 — валюты); docs/research/pipedrive-sync.md (разделы 2, 4.1)

## Что сделать

Решения владельца 2026-12-04 по вопросам В11, В12, В13 (`spec.md`): В11 — контакт-заглушка «з Pipedrive без контакту», если таких сделок немного по пробному прогону (иначе новый тикет «сделка без контакта» до первичной загрузки); В12 — пишется последняя изменённая, остальные — блокирующая проблема; В13 — блокирующая проблема. Каждое — один параметр в коде, а не ветка логики.

`apps/api/src/pipedrive-sync/deals.ts`:

1. Преобразование сделки (`/api/v2/deals`, с архивными `/api/v2/deals/archived`): проект и воронка — по маршруту (тикет 07), этап, статус, `won_at`/`lost_at`, причина проигрыша (по тексту; пустая — «Без причини»), сумма и валюта, ответственный (`ensureMember`), основной контакт и организация (по ссылкам в проекте, тикет 09), ожидаемая дата закрытия, `archived_at`; `created_at`, `updated_at`, `stage_changed_at` из Pipedrive — функцией `pipedrive_apply_source_times` (тикет 02), потому что роль приложения не может вставить эти столбцы, `created_by`, пользовательские поля (`mapCustomValues`, тикет 08). Номер сделки — внешняя ссылка `deal`.
2. `upsertDeal` — по ссылке; `update_time` не новее `updated_at` в CRM — без изменений. Запись — `withSyncProject` (тикет 02); `emitDealCreated`/`emitDealChanges`, проверки этапа (`stage-requirements.ts`) и `guardedWrite` не вызываются.
3. Правила CRM — проблемы, запись не пишется частично, прежняя версия в CRM остаётся (`spec.md`, «Конфликты»):
   - вторая открытая сделка того же контакта в воронке (индекс `deal_one_open_per_contact`, `0010_deals.ts:175`) — `OPEN_DEAL_CONFLICT`, блокирующая (В12, вариант а: пишется последняя изменённая, остальные — проблема);
   - нет контакта — контакт-заглушка (В11; параметр, другое значение — `NO_CONTACT`; отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/35);
   - валюта вне `EUR|UAH|USD` — `UNKNOWN_CURRENCY` (В13);
   - воронка без маршрута — `NO_ROUTE`; контакт ещё не пришёл — `PENDING_LINK` (досвязывается следующим проходом).
   Проблема снимается, когда следующая запись прошла.
4. Сделку перенесли в воронку другого проекта — в старом проекте в корзину, в новом создаётся; ссылки в обоих проектах корректны.
5. `trashLinked`/`mergeLinked` для сделок — для тикета 16.
6. Записи `change_log` этот тикет не пишет (историю переносит тикет 19). Время входа в этап: при вставке сделки триггер `deal_stage_entry` записывает «сейчас» (`0043_deal_stage_entry.ts:74`), и `pipedrive_apply_source_times` в той же транзакции ставит ему `stage_changed_at` из Pipedrive; при смене этапа в обновлении `stage_id` и `stage_changed_at` пишутся одним `UPDATE`, и триггер берёт время Pipedrive из строки.

## Where in code

- `apps/api/src/pipedrive-sync/deals.ts` (новое) и тест
- читает: `links.ts`, `context.ts`, `users.ts`, `fields.ts`, `contacts.ts`, `dictionaries.ts`, `routes.ts` — не правит

## Done when

- [ ] Тест (поддельный Pipedrive): открытая, выигранная, проигранная и архивная сделки — статус, даты, причина, сумма, валюта, ответственный, контакт, организация, поля — как в Pipedrive; `updated_at` и `stage_changed_at` — из Pipedrive, не «сейчас».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: две открытые сделки одного контакта в одной воронке — в CRM одна открытая (последняя изменённая), проблема `OPEN_DEAL_CONFLICT` блокирующая; вторую закрыли в Pipedrive — следующий проход пишет её, проблема снята.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: сделка без контакта, валюта `PLN`, воронка без маршрута — проблемы с кодами, строк в `deal` нет; прежняя версия сделки при новой ошибке не меняется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: у новой и у сменившей этап сделки строка `deal_stage_entry` текущего этапа — со временем `stage_change_time` из Pipedrive, не «сейчас».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: смена воронки на воронку другого проекта — старая в корзине, новая создана.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: повтор — без дублей; старое `update_time` не перезаписывает.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест: `webhook_event` пуст; обязательные поля этапа не мешают записи.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] Тест изоляции: сделка проекта A не видна из B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · c1548d5ebbb5ecb8dca7143df4599ae81984596e
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 8465a861ce6198d69df5c027080d73786bd41d07
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 3443a903b7859bd8fe16a2063e53bbd57b5db585
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 44951671d2458d3a28b61c2b6929a4ef71e62b50
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-sync/deals.test.ts` exit 0 · mac - · 21768c76157c1cc8342dc245b1c013decf0e8f87
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/49168851203 · ci - · 429b1e8d6c1542a1142bb01b530bd0b630790e49

Проверка: max-review и линза безопасности (`security`) — потеря данных при ошибке записи, корзина, перенос между проектами.

## Результат

- `apps/api/src/pipedrive-sync/deals.ts`: `toDeal` (преобразование v2), `fetchDeals` (`/api/v2/deals` и `/api/v2/deals/archived`), `upsertDeal`, `trashLinked` и `mergeLinked` для тикета 16. Тест — `deals.test.ts`. Валюты, статусы и пределы столбцов — из `apps/api/src/deals/store.ts`.
- Проект сделки выбирает сам `upsertDeal` — по маршруту её воронки (`findRoute`); проектов от вызывающего он не принимает. Ответственный — участник проекта сделки через `ensureMember` (это проект её воронки, участие там заводить можно). Ответственного нельзя сопоставить — `UNKNOWN_USER`, сделка не пишется, прежняя версия с прежним ответственным остаётся.
- Изменение применяется, только если `update_time` новее `updated_at` сделки. `created_at`, `updated_at`, `stage_changed_at` — `applySourceTimes`; при смене этапа `stage_id` и `stage_changed_at` пишутся одним `UPDATE`. Записи `change_log`, `webhook_event`, проверок этапа нет.
- Проблемы сделки (`entity = 'deal'`, id сделки Pipedrive): `NO_ROUTE` — проблема аккаунта (без проекта); `UNKNOWN_CURRENCY`, `NO_CONTACT`, `OPEN_DEAL_CONFLICT` — блокирующие в проекте маршрута; `PENDING_LINK` — одна на сделку: блокирующая, когда нет связи, без которой сделку не записать (воронка, этап, причина проигрыша, контакт), и не блокирующая, когда нет только организации (сделка пишется без неё и досвязывается той же версией живой сделки; более старая версия и сделка в корзине организацию не получают). Копия контакта или организации в корзине связью не считается (`PENDING_LINK`): живая сделка снова показала бы её через охват контактов. Проверки идут до первой записи: заблокированная сделка не меняет ни себя, ни соседние сделки, и участие ответственному не заводится. `OPEN_DEAL_CONFLICT` снимает только состоявшаяся запись сделки: если запись заблокировало другое, вытесненная сделка остаётся под проверкой. Остальные проблемы снимаются, когда их проверка прошла, сделку удалили или слили. При удалении и объединении (у проигравшей) — во всех проектах, и там, где копии сделки нет. При переносе копия, которую синхронизация убрала в корзину сейчас, закрывает свои не блокирующие проблемы — так повтор прерванного переноса закрывает их в старом проекте; блокирующую могла поднять более новая версия, которую не записали, и её закрывает только состоявшаяся запись (`deals.ts:465`). Проблемы проекта без копии и копии, уже лежащей в корзине, закрывает только запись, которая прошла в проекте маршрута (`created`/`updated`, `deals.ts:1002`): повтор версии без записи (`unchanged`) не закрывает проблемы более новой версии, заблокированной там. Проект без копии и без открытых проблем сделки запись не трогает.
- Перенос в воронку другого проекта: в новом проекте сделка пишется (своя ссылка), копия в старом — в корзину с `updated_at` = `update_time` переноса; ссылки в обоих проектах остаются. Копии в других проектах кладутся в корзину, когда в проекте маршрута живая копия этой версии или новее — и при повторе той же версии, так что прерванный перенос доделывается (`deals.ts:991`). Версия старше копии в другом проекте ничего не пишет (`deals.ts:983`): опоздавшая старая версия не заводит вторую живую копию.
- Удаление в Pipedrive (`is_deleted` или `status = deleted`) и `trashLinked`/`mergeLinked` — как у контактов (тикет 09): основной id — в корзину с `update_time` удаления, перенесённые ссылки снимаются; удалён перенесённый id — снимается только его ссылка; удаление старше копии её не трогает. (уточнено 2026-12-24, тикет crm-pipedrive-sync/39: копию, которую убрала синхронизация, возвращает та же версия, а более старая — когда её прочитали по id)
- Строка `pipedrive_unmapped` сделки (`mapCustomValues`, `writeStandardUnmapped`) пишется в той же транзакции, что и ссылка сделки (`relink` новой копии или ссылка, по которой копия найдена), — при создании, обновлении, восстановлении и переносе (в новом проекте). Очистка корзины тикета 28 её не стирает (тест).
- (отменено 2026-12-24, 13.0.5, тикет crm-pipedrive-sync/35) Решено без владельца, подтвердить: В11 — `NO_CONTACT_MODE = 'stub'` (`deals.ts:64`), то есть вариант (а) до цифр пробного прогона. Заглушка — своя у каждой сделки (контакт «з Pipedrive без контакту», ссылка `contact` с ключом `no-person:<id сделки>`, `deals.ts:508`): одна заглушка на проект столкнула бы открытые сделки без контакта на `deal_one_open_per_contact`. Заглушка уходит в корзину, когда у сделки появился другой контакт и когда копия сделки уходит из проекта (удаление, перенос, проигрыш объединения) — и если копию раньше убрал в корзину пользователь CRM. Заглушка ищется по контакту копии, а не по id Pipedrive: после объединения копия победителя держит заглушку проигравшей; восстановление сделки без контакта возвращает её. Ключ не число, поэтому номер Pipedrive в карточке у заглушки не показывается.
- Решено без владельца, подтвердить: В12 — более ранняя открытая сделка, уже записанная в CRM, уходит в архив CRM (`archived_at`, не в корзину: очистка корзины через 30 дней её бы стёрла) с блокирующей `OPEN_DEAL_CONFLICT`. При равном `update_time` открыта сделка с большим id Pipedrive (`deals.ts:685`), чтобы итог не зависел от порядка прохода. Сделку, созданную в CRM без ссылки Pipedrive, синхронизация не вытесняет. Вытесненная сделка снова открывается, когда её перечитали после закрытия соперницы, даже той же версией (`deals.ts:647`).
- Решено без владельца, подтвердить: автор (`created_by`) — учётная запись создателя Pipedrive без нового участия в проекте: столбец без внешнего ключа и на видимость сделки не влияет (`apps/api/src/deals/scope.ts` его не читает).
- Открытую архивную сделку роль приложения не может вставить сразу архивной (`archived_at` не в правах вставки, `0010_deals.ts:42-58`), а открытой — может не пустить `deal_one_open_per_contact`. Такая сделка вставляется выигранной и в той же транзакции становится открытой архивной (`deals.ts:911`).
- Название длиннее 200, сумма вне `numeric(14, 2)` и неверная ожидаемая дата — в `pipedrive_unmapped` под `standard_fields`, сделка пишется.
- Долг для тикета 16: вытесненная сделка сама не открывается, когда соперницу закрыли, — опрос `updated_since` её не перечитает, нужна полная сверка или перечитывание сделок с открытой `OPEN_DEAL_CONFLICT`. Сделка новой воронки, чьего контакта в её проекте ещё нет, при опросе остаётся `PENDING_LINK`: без указателя сделок (`indexDeals`) контакт новую копию не получает. Ссылки заглушек (`no-person:<id>`) сверка удалений контактов должна пропускать.
- Долг для тикета 16: у `pipedrive_issue` нет версии сделки, поэтому (а) опоздавшая записанная версия T2 закрывает проблему версии T3, заблокированной в другом проекте; (б) при `unchanged` в проекте маршрута проблемы другого проекта без копии не закрываются, пока не пройдёт настоящая запись; (в) `deleteDeal` и `trashLinked` вызывают `retireIn` в каждом проекте (по транзакции на проект). (г) T1 в ALPI, перенос T2 во «Франч» прервался (копия ALPI жива), T3 приходит в ALPI с PLN и заблокирована (`UNKNOWN_CURRENCY`), повтор T2 кладёт копию ALPI в корзину. Сейчас повтор закрывает только не блокирующие проблемы этой копии (`deals.ts:465`), поэтому `UNKNOWN_CURRENCY` версии T3 остаётся. Но не блокирующую проблему, поднятую T3 (организация не пришла), он закроет, а блокирующую проблему самой T1 оставит до следующей записи. Требование к тикету 16: хранить версию Pipedrive (`update_time`) в `pipedrive_issue` и закрывать проблему только версией не старее — тогда (а), (б) и (г) закрываются одним способом.
- Долг: причина проигрыша в архиве CRM при записи даёт ошибку базы (`deal_lost_reason_active`); в зеркале причины не архивируются (`409 PROJECT_MIRROR_READ_ONLY`, `apps/api/src/middleware/mirror-mode.ts:34`), поэтому отдельной проблемы нет.
- Долг: каждая сделка читает копии и закрывает проблемы по транзакции на проект (`shortcut:` у `projectIds`); общие с `contacts.ts` помощники (удаление, объединение, ответственный, проблемы) вынесет тикет 29 (`29-sync-shared-helpers.md`).
