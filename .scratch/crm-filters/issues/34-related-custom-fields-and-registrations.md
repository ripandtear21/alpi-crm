# Пользовательские поля сделки и регистрации в «Угода: …» фильтров контактов и организаций; поля связанных записей в редакторе

Type: task
Status: done 2026-12-05T18:45Z
PR: #206
Branch: crm-filters/34
Risk: high
Blocked by: None — can start immediately
Source: owner-check fail 2026-12-05 of crm-filters 11, item 6 — 30-rework-11-item-6.md (дефект 4 «мешает»); .scratch/crm-filters/spec.md («Язык условий», фильтры контактов и организаций — «`deal.<поле>` … все поля фильтра сделок, кроме условий по задачам и товарам»; «Решено без владельца — подтвердить», «Сделка» в фильтре контактов; «Приёмка владельцем», шаг 13)

## Что сделать

Приоритет: **мешает** (шаг 13 сценария «Приёмка владельцем»).

Что видел владелец: в фильтре контактов группа «Угода: …» — воронка, этап, статус, суммы, даты, — но нет пользовательских полей сделки и регистраций (UTM, форма, страница, дата регистрации). По спецификации у `deal.<поле>` контактов — все поля фильтра сделок, кроме задач и товаров.

Причины в коде:

- **Пользовательские поля.** Язык условий уже принимает `deal.custom.<id|код>` у контактов и организаций (`packages/shared/src/filters/custom.ts:48-50`), API их компилирует (`apps/api/src/filters/compile.ts:731-775`, `relatedRecordCondition`). Но редактор получает пользовательские поля только своей сущности: `apps/web/src/routes/deals/list/list-view.tsx:274-279` (`api.fields(projectId, FILTER_FIELD_ENTITY[entity])`), а строка условия строит ключи только `custom.<id>` (`apps/web/src/components/filter-menu/condition-row.tsx:131-136`). Поэтому полей связанных записей нет ни у контактов (`deal.custom.…`, `organization.custom.…`), ни у организаций (`deal.custom.…`, `contact.custom.…`), ни у сделок (`contact.custom.…`, `organization.custom.…`).
- **Регистрации.** `FILTER_FIELDS.contacts` и `.organizations` берут у сделки `DEAL_RECORD_FIELDS` (`packages/shared/src/filters/index.ts:381-398`), а поля `registration.*` есть только у сделок (`index.ts:370-376`; SQL — `compile.ts:129-131`, `431-440`).

1. **Поля связанных записей в редакторе.** Списки сделок, контактов и организаций загружают пользовательские поля связанных сущностей (как сервер — `RELATED_CUSTOM_RECORDS` / таблица `custom.ts:46-51`) и передают их редактору с отметкой `via`; строка условия показывает их в группе связанной записи («Угода: …», «Організація: …», «Контакт: …» / «Людина: …») с ключом `deal.custom.<id>` и т. п., операторами и значениями по типу поля (`customOperators`). Поле, скрытое от роли, не показывается (сервер уже возвращает его в `unavailableConditions`).
2. **Регистрации сделок контакта и организации.** Новые поля `deal.registration.registeredAt|form|pageUrl|utmSource|utmMedium|utmCampaign` у `contacts` и `organizations`: верно, если подходит хотя бы одна регистрация хотя бы одной сделки контакта (сделки, где он основной) или организации; охват — как у `deal.*` (сделки вне охвата смотрящего не раскрываются) и как у регистраций сделки (`registrationContactScopeSql`, адрес страницы — только с контактом в охвате). Решено без владельца — подтвердить: два уровня префикса (`deal.registration.…`) — исключение из правила «Префиксы связанных записей — один уровень» (`spec.md`, «Решено без владельца — подтвердить»), потому что владелец ищет регистрации именно в «Угода: …». В редакторе — в группе «Угода: …» с подписями «Угода: Реєстрація: UTM source» и т. п.
3. **Spec.** В `spec.md`, «Язык условий», абзац фильтра контактов и организаций — дописать регистрации сделок и пользовательские поля связанных записей; в «Решено без владельца — подтвердить» — исключение п. 2.
4. Переводы — `filters` (uk, ru).

## Where in code

- `packages/shared/src/filters/index.ts` (`FILTER_FIELDS.contacts`, `.organizations`), `packages/shared/src/filters/custom.ts` — если нужен помощник ключей `via`; тесты `packages/shared/src/filters/index.test.ts`, `packages/shared/src/filters/custom.test.ts`
- `apps/api/src/filters/compile.ts` (регистрации сделок контакта и организации) и тесты `apps/api/src/filters/related.test.ts`, `custom-fields.test.ts`, `lists.test.ts`; описание полей в OpenAPI фильтров, если там перечислены поля
- `apps/web/src/routes/deals/list/list-view.tsx` (загрузка полей связанных сущностей — блок `fields`, строки 274-279), `lists-api.ts`, `fake-lists-api.ts`
- `apps/web/src/components/filter-menu/condition-row.tsx` (ключи и группы полей с `via`)
- `apps/web/src/locales/uk/filters.json`, `apps/web/src/locales/ru/filters.json`
- `.scratch/crm-filters/spec.md` — абзацы из п. 3
- Тесты, где уже живут проверки связанных записей контактов и организаций: `apps/api/src/filters/contact-organization.test.ts`, `packages/shared/src/filters/contact-organization.test.ts` (снято утверждение «нет `deal.registration.form`»), `apps/web/src/routes/deals/list/custom-fields.test.tsx`

## Done when

- [ ] Тест API: фильтр контактов `deal.custom.<код> eq …` и `deal.registration.utmSource eq facebook` находит только людей, у чьих сделок (где он основной) это есть; менеджер с охватом «свои» — только по сделкам своего охвата, чужие сделки не раскрываются (сравнение с выдачей администратора, как в `related.test.ts`); то же для организаций; изоляция проектов — регистрации проекта B не влияют на фильтр в A.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/contact-organization.test.ts --maxWorkers=1 --testTimeout=60000 --hookTimeout=400000` exit 0 · mac - · c9f8589d48852b704777ce80c3e74f42ecb65c6b
  - evidence: review pass · PR #206 · - - · 0806cd1331a2d598adda245a029448f5f3cbbfd5
- [ ] Тест редактора: в фильтре контактов в «Угода: …» есть пользовательские поля сделки и «Угода: Реєстрація: …»; в фильтре сделок — пользовательские поля контакта и организации; условие по пользовательскому полю сделки сохраняется с ключом `deal.custom.<id>` и снова открывается с подписью поля.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/custom-fields.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx --maxWorkers=1 --testTimeout=60000` exit 0 · mac - · c9f8589d48852b704777ce80c3e74f42ecb65c6b
  - evidence: review pass · PR #206 · - - · 0806cd1331a2d598adda245a029448f5f3cbbfd5
- [ ] Тест: поле, скрытое от роли, не предлагается в редакторе.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/custom-fields.test.tsx apps/web/src/routes/deals/list/list-menu.test.tsx --maxWorkers=1 --testTimeout=60000` exit 0 и `pnpm vitest run apps/api/src/filters/contact-organization.test.ts --maxWorkers=1 --testTimeout=60000 --hookTimeout=400000` exit 0 · mac - · c9f8589d48852b704777ce80c3e74f42ecb65c6b
  - evidence: review pass · PR #206 · - - · 0806cd1331a2d598adda245a029448f5f3cbbfd5
- [ ] `pnpm verify` зелёный.
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47552573098 · ci - · 0806cd1331a2d598adda245a029448f5f3cbbfd5

Проверка: линза безопасности (`security`) — условия по сделкам и регистрациям не раскрывают записи вне охвата.

## Результат
