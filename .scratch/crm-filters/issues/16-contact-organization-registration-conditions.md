# Условия сделок по полям контакта, организации и регистраций

Type: task
Status: done 2026-12-04T10:37Z
PR: #159
Branch: crm-filters/16
Blocked by: 03
Source: решения владельца 2026-12-03 (ответ на вопросы спецификации 4 — условия по полям контакта и организации; справка владельца о частых полях — Дата реєстрації, Форма, URL, UTM Source/Medium; регистрации — из прежнего тикета 03); .scratch/crm-filters/spec.md («Язык условий» — «Контакт, организация и регистрации сделки»); docs/research/pipedrive-filters.md («По каким записям ставятся условия в фильтре сделок»)

## Что сделать

Новые поля фильтра сделок в `packages/shared/src/filters/**` и их SQL в `apps/api/src/filters/compile.ts`, `custom.ts`; операторы — тикета 02, относительные даты — тикета 13. Идёт после 03: оба правят одни файлы.

1. `contact.<поле>` — поля основного контакта сделки (`deal.primary_contact_id`): все системные поля `FILTER_FIELDS.contacts` и пользовательские поля контактов. Участники сделки не считаются.
2. `organization.<поле>` — поля организации сделки (`deal.organization_id`): системные `FILTER_FIELDS.organizations` и пользовательские поля организаций. Сделка без организации — под любое условие, кроме «порожньо», не подходит.
3. Пользовательское поле контакта или организации, скрытое от смотрящего (скрытая группа, архив), — как сейчас у полей сделки: не применяется и считается в `unavailableConditions` (`apps/api/src/filters/saved.ts:21-34` — логика переезжает в тикете 04, правило то же); неизвестный код — `422 CUSTOM_FIELD_UNKNOWN`.
4. Регистрации (таблица `registration`, `packages/db/migrations/0028_registration_intake.ts:67-84`): `registration.registeredAt` (дата), `registration.form`, `registration.pageUrl`, `registration.utmSource`, `registration.utmMedium`, `registration.utmCampaign` (текст, `empty`/`not_empty`). Верно, если подходит любая регистрация сделки: `exists` по `registration_deal_idx`.
5. Условие по контакту не раскрывает контакт вне охвата: оно отвечает «да/нет» про сделку («чужой клиент» не показывается в ответе списка, как сейчас).
6. Префиксы `contact.`, `organization.`, `registration.` — дополнение ADR тикета 13.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/compile.ts`, `apps/api/src/filters/custom.ts`
- `apps/api/src/filters/lists.test.ts`, `apps/api/src/filters/custom-fields.test.ts` и новые тесты рядом
- `docs/adr/**` — дополнение ADR тикета 13

## Done when

- [ ] Тест контакта на embedded PostgreSQL: «Контакт: мова = uk», «Контакт: створено — цей місяць», пользовательское поле контакта — верные сделки; участник сделки с тем же значением сделку не добавляет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` exit 0 · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts` exit 0 (14 тестов, после доработки 1) · mac - · 41412c956c87b5c01138cea33d98297d5da0c364
- [ ] Тест организации: «Організація: назва містить …», пользовательское поле организации; сделка без организации — только под «порожньо».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` exit 0 · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts` exit 0 (14 тестов, после доработки 1) · mac - · 41412c956c87b5c01138cea33d98297d5da0c364
- [ ] Тест скрытого поля: условие по пользовательскому полю контакта из скрытой от роли группы не применяется и есть в `unavailableConditions`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` exit 0 · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts` exit 0 (14 тестов, после доработки 1) · mac - · 41412c956c87b5c01138cea33d98297d5da0c364
- [ ] Тест регистраций: сделка с двумя регистрациями (`utm_source` facebook и google) попадает в «UTM Source = google»; сделка без регистраций — в «Форма — порожньо»; «Дата реєстрації — цей тиждень» по поясу проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` exit 0 · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts` exit 0 (14 тестов, после доработки 1) · mac - · 41412c956c87b5c01138cea33d98297d5da0c364
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts apps/api/src/filters/related.test.ts apps/api/src/filters/custom-fields.test.ts apps/api/src/filters/lists.test.ts` exit 0 (73 теста; узкий раунд — URL сторінки только при контакте в охвате) · mac - · e853b09bbc19e26b8c1e8141d4f0d3166e3ee5cd
  - evidence: review pass · PR #159 · - - · 6bbbceb5b049836e585743249920a7174b1c9363
- [ ] Тест изоляции: условие по контакту, организации и регистрациям не видит строк другого проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` exit 0 · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts` exit 0 (14 тестов, после доработки 1) · mac - · 41412c956c87b5c01138cea33d98297d5da0c364
  - evidence: review pass · PR #159 · - - · 6bbbceb5b049836e585743249920a7174b1c9363
- [ ] Тест красный на мутанте: если скрытое пользовательское поле контакта применяется, тест скрытого поля падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/deal-records.test.ts -t "скрытой группы"` exit 1 на мутанте loadFilterCatalog (скрытая группа контакта в каталоге), exit 0 после возврата · mac - · eb6bb8cb7a6c6b7dd801c3f17f2e3dbad34777c7
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47314790401 · ci - · 6bbbceb5b049836e585743249920a7174b1c9363

Проверка: линза безопасности (`security`) — скрытые от роли поля связанных записей, охват контактов.

## Результат

Решения оркестратора по ранней проверке, 2026-12-04 (решено без владельца — подтвердить):

- (а) Условия `contact.*` смотрят основной контакт сделки только в охвате чтения контактов того, кто смотрит (`contactScopePredicate`, права и смотрящий — из `FilterViewer.tasks`). Без прав на контакты, а также если права не переданы, — ни одного контакта, при любом операторе («не …» и «порожньо» тоже). Тест — `apps/api/src/filters/deal-records.test.ts`, «охват контактов смотрящего».
- (б) «Порожньо» у `organization.*` и `registration.*` включает сделки без организации (организация в корзине — как её нет) и без регистраций.
- (в) `apps/api/src/saved-filters/store.ts` (`pathOfMe`) находит «я» и в пользовательском поле контакта и организации: ключ API получает 400, а не 500. Тест — «значение «я» у ключа API».

Мутант (проверено один раз, 2026-12-04): `loadFilterCatalog` пропускает поля контакта и организации из скрытой от роли группы (`row.entity !== entity || fieldGroupAccess(…) !== 'hidden'`). Тест «условие по полю контакта из скрытой группы не применяется…» падает: `expected 200 to be 422` — прямой запрос по скрытому полю применился. После возврата кода тест зелёный.

Дополнение ADR 0007 — «Контакт, организация и регистрации сделки — префиксы `contact.`, `organization.`, `registration.`».

Доработка 1 (проверка PR #159, REJECTED, 2026-12-04): без права смотреть организации (или без переданных прав) условия `organization.*` ложны при любом операторе, «порожньо» тоже; без права смотреть контакты (организации) их пользовательских полей нет в каталоге фильтра сделок — прямой запрос `422 CUSTOM_FIELD_UNKNOWN`, сохранённый фильтр — `unavailableConditions`. Тесты — `apps/api/src/filters/deal-records.test.ts`, «без права смотреть организации…» и «роль без права смотреть контакты или организации»; мутанты (проверка права у организации убрана, каталог без отбора по праву) — тесты красные.

Доработка 2 — узкий раунд по решению владельца (проверка PR #159, NARROW, 2026-12-04): условие `registration.pageUrl` проверяется только у регистраций, чей контакт в охвате чтения контактов того, кто смотрит, и только с правом смотреть контакты (`apps/api/src/filters/compile.ts`, `registrationContactScopeSql` и отметка `inContactScope` у поля) — как `/v1/registrations` отдаёт адрес страницы (`apps/api/src/registrations/registrations.ts`, `toView`). Регистрация вне охвата для этого условия — как её нет при любом операторе; «порожньо» её не отличает. Остальные поля регистрации (`registeredAt`, `form`, `utm*`) — как прежде. Тест — `apps/api/src/filters/deal-records.test.ts`, «„URL сторінки“ регистрации проверяется только у регистраций, чей контакт в охвате…»: роль «Угоди всі, контакти свої» не находит сделку по адресу регистрации чужого контакта (ни в `/v1/deals`, ни в `/v1/deals/count`) и находит по адресу регистрации своего. До правки тест красный: `expected [ Array(1) ] to deeply equal []` на «URL містить chuzhyj». Мутанты, каждый красный: отметка `inContactScope` убрана; «порожньо» без охвата; охват контакта регистрации всегда «да».
