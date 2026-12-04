# Code story — crm-filters 22: Фильтры контактов и организаций: условия по сделкам, задачам, товарам и связанным людям и организациям

Kind: pr · Epic: crm-filters · Ticket: 22 · PR: - · Language: ru

## 1. Что было не так

Фильтры контактов и организаций ставили условия только по своим полям. В Pipedrive фильтр контактов ставит условия по сделке, задаче, организации, товару, а фильтр организаций — ещё и по людям. Владелец попросил то же (ответ 2026-12-03). Перенос фильтров `people` и `org` из Pipedrive отправлял такие условия в отчёт как несопоставленные. Префиксы и форма `exists` уже были у фильтра сделок (тикеты 03, 16) и задач (тикет 17).
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Поля фильтров контактов и организаций — свои поля и четыре префикса

Code: `packages/shared/src/filters/index.ts:380-399` · key lines: 386, 387, 388, 389, 393, 394
```ts
  // ---- Связанные записи контакта и организации (тикет crm-filters/22) ----
  // Сделки — поля самой сделки (без условий по её задачам, товарам и связанным записям); товары
  // сделок — своим префиксом `product`, как у фильтра сделок.
  contacts: {
    ...CONTACT_FILTER_FIELDS,
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
    ...prefixed('product', PRODUCT_LINE_FIELDS),
  },
  organizations: {
    ...ORGANIZATION_FILTER_FIELDS,
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
    ...prefixed('product', PRODUCT_LINE_FIELDS),
  },
  tasks: {
```
- Что делает: фильтр контактов принимает поля организации контакта (`organization.`), сделок контакта (`deal.`), его задач (`task.`) и строк товаров его сделок (`product`, `product.`). Фильтр организаций — людей (`contact.`), сделок, задач и товаров. `deal.` берёт `DEAL_RECORD_FIELDS`: собственные поля сделки, без сводных полей задач и вложенных префиксов, поэтому `deal.task.type` и `deal.product` — неизвестное поле (400). Поля задачи и строки товара вынесены в `TASK_LINK_FIELDS` и `PRODUCT_LINE_FIELDS` и общие с фильтром сделок. В `parseFilter` «час неактивності» разрешён у полей сделки, а у контактов и организаций — у `deal.*`.
- Почему здесь: тикет называет `packages/shared/src/filters/**`; набор полей `deal.*` записан в тикете (пункт 1). Почему у `deal.*` разрешён «час неактивності» — решение (г) ранней проверки, записано в «Результат» тикета и в дополнении ADR 0007.
- Без него: `parseFilter` отвечал бы 400 на любое условие по связанной записи у контактов и организаций.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункты 1–3
- Риски и пробелы test-ов: точный набор ключей и операторов проверяет `packages/shared/src/filters/index.test.ts`; два старых теста сужены — сводные поля задач и `product` есть только у фильтра сделок, а `contact.*` и `organization.*` фильтра задач проверяются по собственным полям контакта и организации.

## 3. Задачи и товары контакта и организации — только в охвате смотрящего

Code: `apps/api/src/filters/compile.ts:159-194` · key lines: 165, 174, 175, 177, 187
```ts
/** Строки товаров не удалённых и не слитых сделок `link` в охвате сделок того, кто смотрит. */
function productRowsOf(link: RawBuilder<SqlBool>, viewer: FilterViewer): RawBuilder<unknown> {
  return sql`from deal
    join deal_product dp on dp.project_id = deal.project_id and dp.deal_id = deal.id
    join product pr on pr.project_id = dp.project_id and pr.id = dp.product_id
    where ${link} and deal.deleted_at is null and deal.merged_into_id is null
      and ${dealScopeSql(viewer)}`
}

/** Строки задач и товаров строки списка контактов и организаций: `from … where …`. */
const LIST_RELATED_ROWS: Record<
  'contacts' | 'organizations',
  Partial<Record<Related, (viewer: FilterViewer) => RawBuilder<unknown>>>
> = {
  contacts: {
    task: (viewer) => sql`from task_contact tc
      join task t on t.project_id = tc.project_id and t.id = tc.task_id
      where tc.project_id = contact.project_id and tc.contact_id = contact.id
        and t.deleted_at is null and ${taskScopeSql(viewer)}`,
    product: (viewer) =>
      productRowsOf(
        sql<SqlBool>`deal.project_id = contact.project_id and deal.primary_contact_id = contact.id`,
        viewer,
      ),
  },
  organizations: {
    task: (viewer) => sql`from task t
      where t.project_id = organization.project_id and t.organization_id = organization.id
        and t.deleted_at is null and ${taskScopeSql(viewer)}`,
    product: (viewer) =>
      productRowsOf(
        sql<SqlBool>`deal.project_id = organization.project_id and deal.organization_id = organization.id`,
        viewer,
      ),
  },
}
```
- Что делает: строки задач контакта (`task_contact`) и организации (`task.organization_id`) и строки товаров их сделок. Задачи — не удалённые и только в охвате чтения задач того, кто смотрит. Товары — только не удалённых, не слитых сделок в охвате чтения сделок и при праве смотреть сделки. Условия `task.*` и `product*` уходят в `exists` по этим строкам, как у фильтра сделок.
- Почему здесь: тикет называет `apps/api/src/filters/compile.ts`. Охват задач для всех полей `task.*` — решение (б) ранней проверки; это отличие от фильтра сделок записано в дополнении ADR 0007. Товары в охвате сделок — решение (в).
- Без него: условие «Задача: тема починається з …» по счётчику списка контактов раскрывало бы чужие задачи, а «Товар = START» — сделки вне охвата.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункты 1–4
- Риски и пробелы test-ов: мутанты «охват задач убран» и «охват сделок у товаров убран» — красные (тесты «задача вне охвата задач…» и «товар сделки вне охвата сделок «свои» не считается»). Без прав (`viewer.tasks` не передан) — ни одной строки; это проверено только через тест без права смотреть сделки.

## 4. Организация, сделки и люди — строки записи без корзины и слитых

Code: `apps/api/src/filters/compile.ts:651-670` · key lines: 659, 666, 669
```ts
  // Контакт (тикет crm-filters/22): его организация не в корзине; сделки, где он основной
  // (участие в сделке не считается), не в корзине и не слитые.
  contacts: {
    organization: sql`from organization
      where organization.project_id = contact.project_id
        and organization.id = contact.organization_id and organization.deleted_at is null`,
    deal: sql`from deal
      where deal.project_id = contact.project_id and deal.primary_contact_id = contact.id
        and deal.deleted_at is null and deal.merged_into_id is null`,
  },
  // Организация (тикет crm-filters/22): её люди не в корзине (слитые отсекает охват контактов),
  // её сделки не в корзине и не слитые.
  organizations: {
    contact: sql`from contact
      where contact.project_id = organization.project_id
        and contact.organization_id = organization.id and contact.deleted_at is null`,
    deal: sql`from deal
      where deal.project_id = organization.project_id and deal.organization_id = organization.id
        and deal.deleted_at is null and deal.merged_into_id is null`,
  },
```
- Что делает: для `organization.*` контакта — его организация не в корзине. Для `deal.*` — сделки, где контакт основной (`primary_contact_id`), не удалённые и не слитые; участие в сделке не считается. Для организации — её люди не в корзине и её сделки не в корзине и не слитые. Условие по полю такой записи строится как условие её собственного списка внутри `exists`.
- Почему здесь: тикет требует не считать удалённые сделки, задачи и контакты и считать только основной контакт (пункты 1 и 3).
- Без него: удалённая или слитая сделка добавляла бы контакт в выдачу «Угода: сума більше 1000».
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункты 1–3; [Done when](../issues/22-contact-organization-related-conditions.md#done-when), мутант
- Риски и пробелы test-ов: мутант пункта «Тест красный на мутанте» (убрано `deal.deleted_at is null` в строке 659) — красный, `contact-organization.test.ts:514`. Мутанты «слитая сделка считается» и «удалённый человек считается» — тоже красные. Слитых людей организации отсекает охват контактов (`contactScopePredicate`), а не эта строка.

## 5. Сделка и человек вне охвата — как их нет; «порожньо» — ни у одной записи

Code: `apps/api/src/filters/compile.ts:753-762` · key lines: 756, 757, 758, 759
```ts
  // Контакт и сделка вне охвата не отвечают ни одним оператором, и «порожньо» тоже: у контакта и
  // организации (тикет 22) такая запись — как будто её нет.
  if (via === 'contact' || via === 'deal') {
    const scope = via === 'contact' ? contactScopeSql(viewer) : dealScopeSql(viewer)
    const inScope = (op: FilterOperator) => exists(sql<SqlBool>`(${scope} and ${inner(op)})`)
    if (condition.op === 'empty' && (entity === 'contacts' || entity === 'organizations')) {
      return sql<SqlBool>`(not ${inScope('not_empty')})`
    }
    return inScope(condition.op)
  }
```
- Что делает: условие по сделке или человеку проверяет охват внутри `exists`, поэтому запись вне охвата не подходит ни под один оператор. У контактов и организаций «порожньо» — нет ни одной записи в охвате со значением; запись без сделок тоже подходит. У фильтра сделок смысл «порожньо» прежний.
- Почему здесь: тикет (пункт 4) требует, чтобы условие по сделке вне охвата не раскрывало её. Смысл «порожньо» — решение (а) ранней проверки, записано в «Результат» и в ADR 0007.
- Без него: менеджер с охватом «свои» перебором «сума більше 1000, 2000, …» узнал бы сумму чужой сделки по счётчику контактов.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункты 3 и 4
- Риски и пробелы test-ов: мутанты «охват не проверяется» и «„порожньо“ как у сделок» — красные. Ответ списка по-прежнему ограничен охватом контактов; `GET` чужой сделки — 404 (тест охвата).

## 6. Список организаций передаёт права роли в построитель

Code: `apps/api/src/organizations/list.ts:152-159` · key lines: 153, 157, 158
```ts
  const combined = bothFilters(filter.filter, applied?.value.filter)
  const role: TaskScopeRole | undefined =
    combined === undefined
      ? undefined
      : {
          permissions: c.get('access').permissions,
          viewer: await requestViewer(c.get('db'), c.get('actor')),
        }
```
- Что делает: когда в запросе есть фильтр, список организаций берёт права роли и смотрящего и передаёт их построителю (`tasks: role`) — в выдачу и счётчик. Список контактов делает то же из своего контекста (`apps/api/src/contacts/list.ts:291`).
- Почему здесь: ранняя проверка нашла, что списки вызывали построитель без прав; trail дополнен этими файлами решением оркестратора волны 2026-12-04.
- Без него: построитель закрыт по умолчанию — все условия по сделкам, задачам, товарам и людям ложны при любых данных.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункт 4
- Риски и пробелы test-ов: HTTP-тесты `/v1/contacts/list` и `/v1/organizations/list` в `contact-organization.test.ts` идут через эти пути; запрос без фильтра смотрящего не загружает.

## 7. Редактор: группы полей контактов и организаций

Code: `apps/web/src/components/filter-menu/condition-row.tsx:77-95` · key lines: 79, 80, 93, 94
```tsx
const GROUPS: Record<FilterEntity, readonly Group[]> = {
  deals: ['deal', 'contact', 'organization', 'product', 'task', 'registration'],
  contacts: ['person', 'organization', 'deal', 'task', 'product'],
  organizations: ['organization', 'person', 'deal', 'task', 'product'],
}

/** Группа собственных полей списка. */
const OWN_GROUP: Record<FilterEntity, Group> = {
  deals: 'deal',
  contacts: 'person',
  organizations: 'organization',
}

/** Запись, к которой относится системное поле условия. */
function groupOf(entity: FilterEntity, field: string): Group {
  const prefix = field.includes('.') ? (field.split('.')[0] ?? field) : null
  if (prefix === null) return field === 'product' ? 'product' : OWN_GROUP[entity]
  return prefix === 'contact' && entity !== 'deals' ? 'person' : (prefix as Group)
}
```
- Что делает: у контактов группы «Людина», «Організація», «Угода», «Задача», «Товар»; у организаций «Організація», «Людина», «Угода», «Задача», «Товар». Поле без префикса — своя группа списка, `product` — «Товар», `contact.` вне фильтра сделок — «Людина». Страницы контактов и организаций передают варианты значений через `relatedFilterOptions`: воронки и этапы, людей, команды.
- Почему здесь: тикет (пункт 5) задаёт группы и их порядок; `condition-row.tsx` добавлен в trail на ранней проверке, группы живут там с тикета 07.
- Без него: поля `deal.*` у контактов попали бы в группу «Угода» с неверными названиями или вовсе без группы.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункт 5
- Риски и пробелы test-ов: `filter-editor.test.tsx` проверяет порядок групп, подписи и дерево, которое принимает `parseFilter`. Варианты «Товар» и «Задача: тип» на страницах не загружаются: у `ListsApi` нет таких методов, файл вне trail.

## 8. Перенос из Pipedrive: префиксы для `people` и `org`

Code: `apps/api/src/pipedrive-filters/codes.ts:258-274` · key lines: 268, 269, 270, 271, 273
```ts
export const RELATED_PREFIX: Readonly<
  Record<FilterEntity, Readonly<Partial<Record<PdObject, string>>>>
> = {
  deals: {
    person: 'contact.',
    organization: 'organization.',
    activity: 'task.',
    product: 'product.',
  },
  contacts: {
    organization: 'organization.',
    deal: 'deal.',
    activity: 'task.',
    product: 'product.',
  },
  organizations: { person: 'contact.', deal: 'deal.', activity: 'task.', product: 'product.' },
}
```
- Что делает: для каждого фильтра Pipedrive (`deals`, `people`, `org`) задаёт префикс полей связанного объекта. `map.ts` берёт префикс отсюда; товар (`product`) во всех трёх фильтрах переносится без префикса.
- Почему здесь: тикет называет `apps/api/src/pipedrive-filters/**` (пункт 6).
- Без него: условие фильтра `people` по сделке или активности уходило в отчёт как несопоставленное.
- Требование: [Что сделать](../issues/22-contact-organization-related-conditions.md#что-сделать), пункт 6
- Риски и пробелы test-ов: `map.test.ts` проверяет выдуманные выгрузки `people` и `org`. Прежде поле товара фильтра сделок под объектом `product` давало `product.product` — неизвестное поле; теперь `product`.

## 9. Что сознательно не меняли

- `ListsApi` (`apps/web/src/routes/deals/list/lists-api.ts`) — вне trail; загрузки товаров и типов задач для вариантов значений нет ни у контактов, ни у организаций, ни у сделок.
- Миграций нет: подзапросы идут по существующим таблицам и индексам.
- Ответ списков контактов и организаций — прежние правила охвата.

## 10. Как проверено

- `pnpm vitest run apps/api/src/filters/ apps/api/src/pipedrive-filters/ apps/api/src/contacts/ apps/web/src/components/filter-menu/ apps/web/src/routes/deals/list/ packages/shared/src/filters/` — exit 0, 458 тестов.
- `pnpm vitest run apps/api/src/fields/access.test.ts apps/api/src/fields/values.test.ts` — exit 0.
- `pnpm lint`, `pnpm typecheck` — exit 0; gate fast — exit 0, `[gate] green (fast)`.
- Семь мутантов `compile.ts` — все красные (шаги 3–5).

## Проверить себя

1. Менеджер видит только свои сделки. Попадёт ли контакт, у которого есть только чужая сделка, под условие «Угода: сума — порожньо»?
   - Ответ: да. Сделка вне охвата для условия — как её нет, а «порожньо» у контактов — ни одной сделки в охвате со значением.
   - Строки: `apps/api/src/filters/compile.ts:755-759`
2. Почему у фильтра контактов условия `task.*` смотрят только задачи в охвате, а у фильтра сделок — все задачи сделки?
   - Ответ: задачи контакта могут принадлежать чужим сделкам; у сделки задачи — её часть, и охват сделки уже ограничивает выдачу.
   - Строки: `apps/api/src/filters/compile.ts:174-177`
3. Что увидит пользователь списка организаций, если список не передаст права роли в построитель?
   - Ответ: ни одной организации под условиями по сделкам, задачам, товарам и людям — построитель закрыт по умолчанию.
   - Строки: `apps/api/src/organizations/list.ts:152-159`

## 11. Что нашёл review и что осталось

> VERIFIED
> Consider: apps/api/src/filters/compile.ts вырос до 1016 строк (gate предупреждает о файле больше 1000) — вынести подзапросы связанных записей в отдельный модуль отдельным тикетом.
> Noted: варианты значений «Товар» и «Задача: тип» на страницах контактов и организаций не загружаются — в apps/web/src/routes/deals/list/lists-api.ts нет методов загрузки товаров и типов задач (вне trail), то же в списке сделок; нужен отдельный тикет.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 86302
> could not verify: варианты значений «Товар» и «Задача: тип» на страницах контактов и организаций (нет методов загрузки в lists-api.ts, файл вне trail); полный pnpm verify и e2e — только CI; вид раскрытого системного списка полей не снимается page.screenshot().
