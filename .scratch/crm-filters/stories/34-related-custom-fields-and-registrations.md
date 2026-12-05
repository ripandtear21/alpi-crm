# Code story — crm-filters 34: Пользовательские поля сделки и регистрации в «Угода: …» фильтров контактов и организаций; поля связанных записей в редакторе

Kind: pr · Epic: crm-filters · Ticket: 34 · PR: - · Language: ru

## 1. Что было не так

Владелец на приёмке открыл фильтр контактов и в группе «Угода: …» нашёл воронку, этап, статус, суммы и даты, но не пользовательские поля сделки и не регистрации (UTM, форма, страница, дата регистрации). Сервер уже понимал `deal.custom.<id>` у контактов и организаций, но редактор загружал пользовательские поля только своей сущности. Поля `registration.*` были только у фильтра сделок.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать)

## 2. Регистрации сделок — поля контактов и организаций

Code: `packages/shared/src/filters/index.ts:394-409` · key lines: 398, 407
```ts
  contacts: {
    ...CONTACT_FILTER_FIELDS,
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('deal', prefixed('registration', REGISTRATION_FIELDS)),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
    ...prefixed('product', PRODUCT_LINE_FIELDS),
  },
  organizations: {
    ...ORGANIZATION_FILTER_FIELDS,
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('deal', prefixed('registration', REGISTRATION_FIELDS)),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
```
- Что делает: добавляет контактам и организациям поля `deal.registration.registeredAt|form|pageUrl|utmSource|utmMedium|utmCampaign`. Описание полей регистрации вынесено в `REGISTRATION_FIELDS`; фильтр сделок берёт его же с префиксом `registration`.
- Почему здесь: тикет называет `FILTER_FIELDS.contacts` и `.organizations`. Два уровня префикса — исключение из правила одного уровня, записано в spec.md («Решено без владельца — подтвердить»): владелец ищет регистрации в «Угода: …».
- Без него: `parseFilter` отвечает на `deal.registration.utmSource` «неизвестное поле», API — 400.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 2
- Риски и пробелы test-ов: построитель SQL не менялся. `deal.registration.*` идёт тем же путём, что и `deal.<поле>`: подзапрос по сделкам контакта, а в нём поле `registration.*` фильтра сделок. Таблица операторов и проверка на SQL-инъекцию (`lists.test.ts`) перебирают новые поля сами.

## 3. «Час неактивності» — не у даты регистрации

Code: `packages/shared/src/filters/index.ts:425-433` · key lines: 430, 432
```ts
/**
 * Поле самой сделки — с «часом неактивності» (срок этапа сделки): у фильтра сделок — без
 * префикса, у задач, контактов и организаций — `deal.<поле>` без вложенного префикса (не
 * `deal.registration.*`, тикет crm-filters/34).
 */
export function isOwnDealField(entity: ConditionEntity, field: string): boolean {
  const own = entity === 'deals' ? field : field.startsWith('deal.') ? field.slice(5) : null
  return own !== null && !own.includes('.')
}
```
- Что делает: одно правило для `parseFilter` и для выбора даты в редакторе. Срок неактивности этапа есть только у полей самой сделки, поэтому `deal.registration.registeredAt` его не получает, как и `registration.registeredAt` у сделок.
- Почему здесь: прежнее условие `field.startsWith('deal.')` пропустило бы вложенный префикс. Сама причина правила (срок этапа сделки) записана в комментарии `parseFilter` (тикет 13).
- Без него: фильтр контактов принял бы «дата регистрации раньше, чем срок неактивности», а построитель для регистрации такого сравнения не определяет.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 2
- Риски и пробелы test-ов: правило проверяет тест в `index.test.ts`; мутант без `!own.includes('.')` красный.

## 4. Список загружает поля связанных записей

Code: `apps/web/src/routes/deals/list/lists-api.ts:257-276` · key lines: 263, 268, 270
```ts
export async function relatedConditionFields(
  api: Pick<ListsApi, 'fields'>,
  projectId: string,
  entity: FilterEntity,
): Promise<RelatedFieldDefinition[]> {
  const lists = await Promise.all(
    CUSTOM_FIELD_VIAS[entity].map(async (via) => {
      try {
        const fields = await api.fields(projectId, via)
        return fields
          .filter((field) => field.archivedAt === null && field.purgeRequestedAt === null)
          .map((field) => ({ ...field, via }))
      } catch (error) {
        if (error instanceof ListsApiError) return []
        throw error
      }
    }),
  )
  return lists.flat()
}
```
- Что делает: для каждой связанной записи списка (тот же `CUSTOM_FIELD_VIAS`, по которому сервер строит каталог фильтра) запрашивает `GET /v1/fields?entity=<запись>` и помечает поля отметкой `via`. Отказ сервера (403 без права смотреть записи) — полей этой записи нет, остальные приходят.
- Почему здесь: тикет называет `list-view.tsx` (блок загрузки полей), `lists-api.ts` и `fake-lists-api.ts`. Поля скрытых от роли групп сервер не отдаёт (`apps/api/src/fields/fields.ts`, тикет crm-fields/03), поэтому редактор их и не видит.
- Без него: редактор знает только свои поля — то, что видел владелец.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 1; [Done when](../issues/34-related-custom-fields-and-registrations.md#done-when), п. 3
- Риски и пробелы test-ов: сетевой сбой (не ответ API) уводит запрос в ошибку, и связанных полей нет вовсе. Канбан сделок (`kanban-page.tsx`) поля связанных записей не загружает: файла нет в тикете.

## 5. Свои поля — в колонки, все — в условия

Code: `apps/web/src/routes/deals/list/list-view.tsx:292-298` · key lines: 295, 298
```tsx
  // Поля связанных записей (тикет crm-filters/34) — только в условиях фильтра, не в колонках.
  const related = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'fields', entity, 'related'),
    queryFn: () => relatedConditionFields(api, projectId, entity),
    retry: false,
  })
  const conditionFields = [...customFields, ...(related.data ?? [])]
```
- Что делает: свои поля (`customFields`) по-прежнему идут в колонки и сортировку; в редактор и строку «Додати умову» идёт `conditionFields` — свои плюс связанные.
- Почему здесь: тикет называет блок `fields` в `list-view.tsx`.
- Без него: колонки получили бы поля чужих записей, которых в строке списка нет.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 1
- Риски и пробелы test-ов: not recorded.

## 6. Строка условия: ключ с префиксом

Code: `apps/web/src/components/filter-menu/condition-row.tsx:138-147` · key lines: 142, 144
```tsx
export function customFieldOf(
  key: string,
  fields: readonly ConditionField[],
): { field: ConditionField; part?: DateRangePart } | null {
  const ref = parseAnyCustomRef(key)
  if (!ref) return null
  const field = findCustomField(fields, ref.key, ref.via)
  if (!field) return null
  return ref.part === undefined ? { field } : { field, part: ref.part }
}
```
- Что делает: разбирает и `custom.<id>`, и `deal.custom.<id>`; поле связанной записи находится только по ключу с её префиксом, своё — только без префикса. Это та же функция `findCustomField`, которой сервер проверяет условие.
- Почему здесь: тикет называет `condition-row.tsx` («ключи и группы полей с `via`»).
- Без него: поле сделки находилось бы и по `custom.<id>`, и по `organization.custom.<id>`, и редактор показывал бы условие, которое сервер отклонит.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 1
- Риски и пробелы test-ов: мутант «без `via`» красный только в отдельном тесте `customFieldOf`; сквозные тесты редактора его не ловят.

## 7. Строка условия: группа своей записи

Code: `apps/web/src/components/filter-menu/condition-row.tsx:747-760` · key lines: 747, 750, 758
```tsx
  const ownCustom = customFields.filter((field) => field.via === undefined)
  const customKeys = customConditionKeys(ownCustom)
  // Поля связанных записей — в конце группы своей записи.
  const relatedKeys = customConditionKeys(customFields.filter((field) => field.via !== undefined))
  const known =
    systemFields.includes(condition.field) ||
    customKeys.includes(condition.field) ||
    relatedKeys.includes(condition.field)
  const groups = GROUPS[entity]
    .map((group) => ({
      group,
      fields: [...systemFields, ...relatedKeys].filter((field) => groupOf(entity, field) === group),
    }))
    .filter(({ fields }) => fields.length > 0)
```
- Что делает: свои поля остаются в «Додаткові поля»; поля связанных записей встают в конец группы своей записи по тому же `groupOf`, что и системные: `deal.custom.…` — «Угода», `contact.custom.…` у контактов и организаций — «Людина», у сделок — «Контакт».
- Почему здесь: тикет — «в группе связанной записи».
- Без него: поля сделки оказались бы в «Додаткові поля» вперемешку со своими.
- Требование: [Что сделать](../issues/34-related-custom-fields-and-registrations.md#что-сделать), п. 1
- Риски и пробелы test-ов: подпись — «Угода: <название поля>» и «Угода: Реєстрація: UTM source» (`systemLabel` для вложенного префикса берёт подпись поля в фильтре сделок). Новых ключей переводов не понадобилось: подписи собраны из `groups.*` и `fields.registration.*`, которые уже есть в uk и ru.

## 8. Охват: сделка и контакт регистрации

Code: `apps/api/src/filters/compile.ts:757-764` · key lines: 758, 760
```ts
  if (via === 'contact' || via === 'deal') {
    const scope = via === 'contact' ? contactScopeSql(viewer) : dealScopeSql(viewer)
    const inScope = (op: FilterOperator) => exists(sql<SqlBool>`(${scope} and ${inner(op)})`)
    if (condition.op === 'empty' && (entity === 'contacts' || entity === 'organizations')) {
      return sql<SqlBool>`(not ${inScope('not_empty')})`
    }
    return inScope(condition.op)
  }
```
- Что делает: код не менялся (тикет 22). Условие `deal.registration.*` контакта проходит здесь: только сделки в охвате чтения сделок смотрящего, «порожньо» — ни у одной сделки в охвате нет значения. Внутри `registration.pageUrl` дополнительно требует контакт регистрации в охвате контактов (`compile.ts:809-811`).
- Почему здесь: тикет — «охват — как у `deal.*` … и как у регистраций сделки (`registrationContactScopeSql`)».
- Без него: перебор «UTM містить …» по счётчику списка контактов раскрыл бы регистрации чужих сделок.
- Требование: [Done when](../issues/34-related-custom-fields-and-registrations.md#done-when), п. 1
- Риски и пробелы test-ов: мутанты «без охвата сделок» и «адрес страницы без охвата контакта» красные в `contact-organization.test.ts`.

## 9. Что сознательно не меняли

- Построитель SQL (`compile.ts`): только комментарий; регистрации контакта идут через существующие `relatedRecordCondition` и `FIELD_SQL.deals`.
- `filters.json` (uk, ru): новых ключей нет.
- Канбан сделок: поля контакта и организации в его редактор не загружаются — файла нет в тикете.

## 10. Как проверено

- `pnpm vitest run packages/shared/src/filters/` — exit 0 (64 теста); до правки новые тесты красные.
- `pnpm vitest run apps/api/src/filters/contact-organization.test.ts` — exit 0 (17 тестов); `lists.test.ts` и `deal-records.test.ts` — exit 0.
- `pnpm vitest run apps/web/src/routes/deals/list/custom-fields.test.tsx` — exit 0 (9 тестов); с `list-view.tsx` из `main` три новых теста красные.
- `apps/web/src/routes/deals/list/` и `apps/web/src/components/filter-menu/` — exit 0 по одному файлу (`--maxWorkers=1`); `contacts-list-page.test.tsx`, `organizations-list-page.test.tsx`, `project-links.test.tsx` — exit 0.
- `gate fast` — exit 0, `[gate] green`. Семь мутантов правил тикета красные.

## Проверить себя

1. Почему у контакта условие `deal.registration.registeredAt` не принимает «час неактивності», хотя `deal.updatedAt` принимает?
   - Ответ: срок неактивности — срок этапа самой сделки; `isOwnDealField` считает полем сделки только `deal.<поле>` без вложенного префикса.
   - Строки: `packages/shared/src/filters/index.ts:430-433`
2. Менеджер с охватом сделок «свои» фильтрует контакты по «Угода: Реєстрація: UTM source = facebook». Попадёт ли контакт, у которого такая регистрация есть только у чужой сделки?
   - Ответ: нет — подзапрос по сделкам контакта берёт только сделки в охвате сделок смотрящего; чужая сделка для условия как будто не существует, и «порожньо» для такого контакта верно.
   - Строки: `apps/api/src/filters/compile.ts:757-764`
3. Откуда редактор узнаёт, что поле сделки скрыто от роли, и почему ему не нужна своя проверка?
   - Ответ: `GET /v1/fields?entity=deal` не отдаёт поля скрытых групп, а без права смотреть сделки отвечает 403; редактор показывает только то, что пришло, и отказ превращает в пустой список.
   - Строки: `apps/web/src/routes/deals/list/lists-api.ts:265-271`

## 11. Что нашёл review и что осталось

> VERIFIED (8809c1b)
>
> Линза: правильность и доступ к данным. Находок нет.
> - compile.ts изменён только в комментарии (457-459): `deal.registration.*` и `deal.custom.<id>` идут через существующую `relatedRecordCondition` (733-776) — только основной контакт (`primary_contact_id`) и `organization_id`, без удалённых, слитых и чужого проекта (659-671); охват сделок роли `dealScopeSql` (758-763); «Порожньо» — по сделкам в охвате; регистрации привязаны к проекту сделки (130-131), адрес страницы — только по регистрациям с контактом в охвате (441-446, 809-810). Ключ поля в текст SQL не попадает (`FIELD_SQL`, значения параметрами). Мутант: `dealScopeSql` → `TRUE` в compile.ts:758 — оба теста охвата красные.
> - Скрытое поле: каталог фильтра выбрасывает поля скрытых групп (filters/custom.ts:118-123), прямой запрос — 422; веб берёт поля из `GET /v1/fields`, который их не отдаёт и отвечает 403 без права (fields.ts:988-994).
> - `FILTER_FIELDS.deals` — те же 61 ключ; `isOwnDealField` (index.ts:430-433) не даёт «Час неактивності» регистрации; `customFieldOf` → `findCustomField` различает `via`.
> - Evidence на e5b9562 — предок HEAD; в «Where in code» нет glob.
>
> vitest shared/filters EXIT=0 (64), contact-organization.test.ts EXIT=0 (17), custom-fields.test.tsx EXIT=0 (9). CI зелёный.
> Не проверено: полный verify и e2e локально (правило проекта) — закрывает CI.
