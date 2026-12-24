# Владелец контакта и организации, как в Pipedrive: поле «Власник», API, условие фильтра, колонка в списке организаций

Type: task
Status: done 2026-12-06T11:35Z
PR: #241
Branch: crm-pipedrive-look/46
Risk: high
Blocked by: 30, 44
Source: решение владельца 2026-12-04 (ответ D: «поле и колонка „Власник“ у контактов — делаем, как в Pipedrive»; закрывает вопрос 6 spec.md вариантом В); .scratch/crm-pipedrive-look/spec.md («Модель данных» — владелец контакта; «Списки»; «Решения при внесении ответов — подтверждены владельцем 2026-12-04» — владелец при приёме заявок); решение владельца 2026-12-04 «как в Pipedrive» — владелец у организаций: поле «Владелец» организации, колонка в списке организаций, перенос из Pipedrive; docs/research/pipedrive-parity.md (строки 11.3, 11.7, 12.2, 12.3); экран Pipedrive — docs/research/pipedrive-screens.md (§4.2 «Список контактов», колонка «Владелец»; §4.4 «Список организаций», колонка «Владелец»); после 30 (тот же `contact-card-page.tsx`) и 44 (тот же язык условий `packages/shared/src/filters/**` и компилятор); колонку «Власник» в списке контактов делает тикет 19; колонку «Власник» в списке организаций — этот тикет (отдельного тикета колонок организаций нет); перенос владельца контакта и организации из Pipedrive — `crm-pipedrive-sync/09` (эпик идёт после этого)

## Что сделать

1. Миграция (следующий свободный номер): `contact.owner_id text null` и `organization.owner_id text null` — пользователь-участник проекта (как `deal.owner_id`, проверка участия — так же, как у сделки). Тип — `packages/db/src/schema.ts`.
2. API контактов (`apps/api/src/contacts/**`): `ownerId` в ответе контакта и строки списка; `POST /v1/contacts` и `PATCH /v1/contacts/{id}` принимают `ownerId` (участник проекта, иначе `422`); по умолчанию при создании пользователем — он сам, ключом API — `ownerId` из запроса или пусто. Сессией и ключом, как остальные поля контакта; OpenAPI. Право — «контакты: изменять». Изменение владельца пишется в историю контакта (`change_log`, поле `owner`). Охват видимости контактов владелец не меняет. (**отменено 2026-12-24, 13.0.5, тикет crm-deals/30**: владелец видит и меняет свой контакт.)
3. Слияние контактов: у оставшегося контакта владелец сохраняется, пустой заполняется из второго (правило слияния `GLOSSARY.md`).
4. Условие фильтра контактов «Власник» (`packages/shared/src/filters/**`, `apps/api/src/filters/compile.ts`): операторы поля «пользователь», как у ответственного сделки, включая «я»; поле в редакторе фильтра контактов.
5. Карточка контакта (`apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`): поле «Власник» с правкой на месте (выбор участника проекта, компонент тикета 30).
6. `GLOSSARY.md` — термины «Владелец контакта» и «Владелец организации»: менеджер, за которым числится запись, как «Владелец» персоны и организации в Pipedrive; на видимость не влияет; ответственный сделки — отдельно. (**отменено 2026-12-24, 13.0.5, тикет crm-deals/30** — в части «на видимость не влияет», для контакта; у организаций охвата нет, для них всё прежнее.)
7. **Организации — то же, что у контактов** (решение владельца 2026-12-04: «как в Pipedrive»): API организаций (`apps/api/src/organizations/organizations.ts`) — `ownerId` в ответе, `POST /v1/organizations` и `PATCH /v1/organizations/{id}` с проверкой участия (`422`), по умолчанию при создании пользователем — он сам, ключом — из запроса или пусто; право — «организации: изменять»; история организации (`change_log`, поле `owner`); OpenAPI. Условие фильтра организаций «Власник» (`ORGANIZATION_FILTER_FIELDS`, `packages/shared/src/filters/index.ts`) с теми же операторами. Поле «Власник» в карточке организации (`apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx`) с правкой на месте. Слияния организаций в CRM нет — правила слияния не нужно. На охват видимости не влияет.
8. **Колонка «Власник» в списке организаций:** ключ `owner` в `LIST_COLUMNS.organizations` (`packages/shared/src/filters/index.ts`), выдача имени владельца в `apps/api/src/organizations/list.ts` без N+1, сортировка по имени, колонка в экспорте CSV; добавляется в конец колонок списка организаций по умолчанию, как «Владелец» в Pipedrive (остальной состав колонок по Pipedrive — строка сверки 12.2, после запуска).
9. Переводы — `contact-card`, `organization-card`, `filters`, `lists`.

## Where in code

- новая миграция в `packages/db/migrations/`, `packages/db/src/schema.ts`
- `apps/api/src/contacts/**` (кроме `list.ts` — колонки, тикет 19)
- `apps/api/src/organizations/organizations.ts`, `apps/api/src/organizations/list.ts` (колонка «Власник»)
- `apps/api/src/merge/**` — реестр слияния контактов
- `packages/shared/src/filters/**`, `apps/api/src/filters/**`
- `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx`, `apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx`, `apps/web/src/routes/organizations/organizations-list-page.tsx`, `apps/web/src/routes/deals/list/filter-options.ts`, `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/locales/{uk,ru}/contact-card.json`, `organization-card.json`, `filters.json`, `lists.json`
- `GLOSSARY.md`
- `apps/web/src/components/contact-form/contacts-api.ts`, `apps/web/src/components/contact-form/fake-contacts-api.ts` — `ownerId` в типах клиента и фейке (разрешение оркестратора 2026-12-06)
- `apps/web/src/components/record-fields/record-fields.tsx` — строка «Власник» через существующий EditableRow (разрешение оркестратора 2026-12-06)
- тесты рядом

## Done when

- [ ] Тест на embedded PostgreSQL: контакт, созданный менеджером, — его владелец; `PATCH` с `ownerId` участника меняет владельца и пишет историю; не участник — `422`; без права «контакты: изменять» — `403`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест ключом (образец — `apps/api/src/deals/api-key.test.ts`): `ownerId` в ответе, `POST` с `ownerId`; ключ проекта B не меняет контакт проекта A.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест изоляции: участник проекта A не ставится владельцем контакта проекта B.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест фильтра: «Власник = я», «Власник — будь-який з A, B», «порожньо» дают верных людей.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест слияния: пустой владелец заполняется из второго контакта, заполненный не меняется.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест карточки: «Власник» виден и правится на месте; без права — только чтение.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест организаций на embedded PostgreSQL: организация, созданная менеджером, — его владелец; `PATCH` с `ownerId` участника меняет владельца и пишет историю; не участник и участник проекта B — `422`; ключом — `ownerId` в ответе и в `POST`; без права «организации: изменять» — `403`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест фильтра и списка организаций: «Власник = я» и «порожньо» дают верные организации; колонка «Власник» показывает имя, пустая — пустая ячейка; запрос на 50 строк — фиксированное число запросов к базе; CSV содержит колонку.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/contacts/owner.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/organizations/organizations-list-page.test.tsx` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Тест карточки организации: «Власник» виден и правится на месте; без права — только чтение.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/organizations/$organizationId/organization-card-page.test.tsx` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · a548fff96b2ca09956b781fd3ed691ab9809e89c
  - evidence: review pass · PR #241 · - - · 48a644004d13b2de4ae81f748f729cd39159c28a
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47641745718 · ci - · 48a644004d13b2de4ae81f748f729cd39159c28a

Проверка: max-review и линза безопасности (`security`) — новые столбцы с пользователем у контакта и организации, проверка участия, условие компилятора.

## Результат

- История пишет владельца полем `ownerId`, а не `owner`, как сказано в пункте 2: так история сделки пишет ответственного (`deals/deals.ts`), так `diffFields` берёт имена из ответа API (`LOGGED_FIELDS`), и так же пишет историю слияние (принято ранней проверкой 2026-12-06).
- Подпись поля `ownerId` в ленте истории — после слияния crm-pipedrive-look/45 (сейчас лента показывает сырые id): `components/timeline/timeline.tsx` правит открытый PR #237.
- `ownerId` в строке списка контактов — тикет 19: строка списка (`apps/api/src/contacts/list.ts`, вне трассы) собирается своим отображением, не из `ContactView`.
