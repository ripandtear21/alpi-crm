# Code story — crm-filters 16: Условия сделок по полям контакта, организации и регистраций

Kind: pr · Epic: crm-filters · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

Фильтр сделок не умел условий по основному контакту сделки, её организации и регистрациям. Владелец просил частые поля Pipedrive: язык и дату создания контакта, название организации, «Дата реєстрації», «Форма», UTM. Пользовательские поля контакта и организации тоже были недоступны. При этом скрытое от роли поле контакта не должно применяться, а условие по контакту не должно раскрывать «чужого клієнта».
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), [Язык условий](../spec.md#язык-условий-тикеты-02-13-03-16-15-17-22)

## 2. Пользовательские поля контакта и организации — в каталоге сделок, с отметкой `via`

Code: `apps/api/src/filters/custom.ts:77-110` · key lines: 84, 89, 98, 108
```ts
export async function loadFilterCatalog(
  db: Kysely<Database>,
  permissions: RolePermissions,
  entity: FieldEntity,
): Promise<CatalogField[]> {
  const related =
    entity === 'deal'
      ? RELATED_CUSTOM_RECORDS.filter((via) => relatedRecordVisible(permissions, via))
      : []
  const rows = await db
    .selectFrom('field_definition')
    .select(['id', 'entity', 'code', 'type', 'group_id', 'name_uk', 'name_ru', 'index_state'])
    .where('entity', 'in', [entity, ...related])
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    .orderBy('position')
    .orderBy('id')
    .execute()
  return rows
    .filter(
      (row) =>
        fieldGroupAccess(permissions, { id: row.group_id, entity: row.entity as FieldEntity }) !==
        'hidden',
    )
    .map((row) => ({
      id: row.id,
      code: row.code,
      type: row.type as FieldType,
      nameUk: row.name_uk,
      nameRu: row.name_ru,
      indexReady: row.index_state === 'ready',
      ...(row.entity === entity ? {} : { via: row.entity as RelatedCustomRecord }),
    }))
}
```
- Что делает: каталог фильтра сделок теперь содержит и поля контактов и организаций, видимые роли. Поля записи берутся, только если роль может смотреть контакты (организации); видимость каждого поля считается по группе его сущности. Поля связанных записей помечены `via: 'contact' | 'organization'`.
- Почему здесь: тикет называет `apps/api/src/filters/custom.ts`. Через один каталог поля доходят до выдачи, канбана, массовой операции и сохранённых фильтров без правки вызывающих: они передают тот же массив `custom`.
- Без него: условие `contact.custom.<код>` было бы неизвестным полем у всех, а скрытое поле нечем было бы отличить от видимого. Без отбора по праву роль без права смотреть организации фильтровала бы по их полям: `fieldGroupAccess` даёт группе без явной записи право чтения (находка проверки PR #159).
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункты 1–3
- Риски и пробелы test-ов: каталог сделок стал длиннее. Колонки, сортировка и выгрузка берут только поля без `via` (шаг 3). Тест копии «часто фильтруют» в `custom-fields.test.ts` теперь проверяет только свои поля. Ускорение через `custom_value` у полей контакта собрано тем же кодом, но отдельным тестом не проверено.

## 3. Поле другой записи не находится по чужой ссылке

Code: `packages/shared/src/filters/custom.ts:84-100` · key lines: 94, 97, 99
```ts
/**
 * Поле каталога по ссылке: по id (без учёта регистра) или коду; нет — undefined. `via` — поле
 * связанной записи сделки; без него — только поля самого списка.
 */
export function findCustomField<F extends CustomFilterField>(
  catalog: readonly F[],
  key: string,
  via?: RelatedCustomRecord,
): F | undefined {
  // Поле другой записи (или своё — по ссылке на связанную) не подходит, даже с тем же id.
  const fields = catalog.filter((field) => field.via === via)
  if (UUID.test(key)) {
    const id = key.toLowerCase()
    return fields.find((field) => field.id === id)
  }
  return fields.find((field) => field.code === key)
}
```
- Что делает: `findCustomField` ищет только среди полей с той же отметкой `via`. `custom.<id поля контакта>` не находит поле контакта. `contact.custom.<код поля сделки>` не находит поле сделки.
- Почему здесь: `findCustomField` вызывают разбор фильтра, сортировка, колонки и `withoutUnavailable`; одно правило закрывает их все. Причина правила в тикете не записана, она следует из того, что каталог сделок теперь общий.
- Без него: сортировка или выгрузка по id поля контакта прошла бы как по полю сделки, а поле контакта применилось бы к самой сделке.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункт 3
- Риски и пробелы test-ов: разбор, сортировка, колонки и недоступные условия проверены в `packages/shared/src/filters/custom.test.ts`.

## 4. Строки контакта, организации и регистраций; «порожньо» без записей

Code: `apps/api/src/filters/compile.ts:126-145` · key lines: 127, 128, 131, 134, 145
```ts
  // Регистрации сделки — по индексу registration_deal_idx (project_id, deal_id); r — регистрация.
  registration: sql`from registration r
    where r.project_id = deal.project_id and r.deal_id = deal.id`,
  // Основной контакт и организация сделки не в корзине — под именами своих таблиц: условия по их
  // полям — те же выражения, что у фильтров контактов и организаций (FIELD_SQL ниже).
  contact: sql`from contact
    where contact.project_id = deal.project_id and contact.id = deal.primary_contact_id
      and contact.deleted_at is null`,
  organization: sql`from organization
    where organization.project_id = deal.project_id and organization.id = deal.organization_id
      and organization.deleted_at is null`,
}

/**
 * Связанные записи, у которых «порожньо» — ни у одной записи нет значения, и сделка без записей
 * тоже (тикет crm-filters/16): «Організація: … — порожньо» у сделки без организации, «Форма —
 * порожньо» у сделки без регистраций. Остальные операторы — «есть запись, для которой верно».
 * У задач и строк товаров «порожньо» — по-прежнему «есть запись с пустым значением» (тикет 03).
 */
const EMPTY_WITHOUT_ROWS: ReadonlySet<Related> = new Set(['registration', 'organization'])
```
- Что делает: условия по связанной записи становятся подзапросами `exists`. Регистрации берутся по `project_id` и `deal_id` — по индексу `registration_deal_idx`. Основной контакт и организация не в корзине; их таблицы идут под своими именами, поэтому подходят выражения фильтров контактов и организаций. У организации и регистраций «порожньо» значит «нет записи со значением».
- Почему здесь: тикет называет `apps/api/src/filters/compile.ts` и требует `exists` по `registration_deal_idx`. Смысл «порожньо» — решение оркестратора по ранней проверке (решено без владельца, подтвердить; записано в «Результат» тикета и в ADR 0007).
- Без него: сделка без организации не попала бы под «порожньо», а сделка без регистраций — под «Форма — порожньо».
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: равенство `project_id` дублирует row-level security; тест изоляции проверяет обе защиты вместе. План запроса с индексом проверен только при запрете последовательного чтения.

## 5. `contact.*` и `organization.*` — поля списка в подзапросе по записи сделки

Code: `apps/api/src/filters/compile.ts:439-479` · key lines: 444, 452, 458, 465, 468, 470, 479
```ts
function relatedRecordCondition(
  via: RelatedCustomRecord,
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const inner = (op: FilterOperator) =>
    compileCondition(
      RELATED_LIST[via],
      { ...condition, op, field: condition.field.slice(via.length + 1) },
      {
        ...viewer,
        // Пользовательские поля этой записи — как поля самого списка.
        custom: (viewer.custom ?? [])
          .filter((field) => field.via === via)
          .map(({ via: _via, ...field }) => field),
      },
    )
  if (via === 'contact') {
    const own = inner(condition.op)
    return relatedExists('contact', sql<SqlBool>`(${contactScopeSql(viewer)} and ${own})`)
  }
  // Организация: охвата нет, но без права смотреть организации — ни одной сделки при любом
  // операторе, и «порожньо» тоже: иначе перебор по счётчику восстановил бы адрес или поле
  // организации, которую роль не видит. Прав не передано — так же (закрыто по умолчанию).
  const role = viewer.tasks
  const visible =
    role && relatedRecordVisible(role.permissions, via) ? sql<SqlBool>`true` : sql<SqlBool>`false`
  const own =
    condition.op === 'empty' && EMPTY_WITHOUT_ROWS.has(via)
      ? sql<SqlBool>`(not ${relatedExists(via, inner('not_empty'))})`
      : relatedExists(via, inner(condition.op))
  return sql<SqlBool>`(${visible} and ${own})`
}

function compileCondition(
  entity: FilterEntity,
  condition: FilterCondition,
  viewer: FilterViewer,
): RawBuilder<SqlBool> {
  const via = entity === 'deals' ? relatedRecordOf(condition.field) : null
  if (via) return relatedRecordCondition(via, condition, viewer)
```
- Что делает: `contact.language` превращается в условие `language` фильтра контактов внутри `exists` по основному контакту. Пользовательские поля записи передаются как поля самого списка. Условие по контакту дополнительно проверяет охват контактов (шаг 6). Условие по организации ложно при любом операторе, «порожньо» тоже, если роль не может смотреть организации или права не переданы.
- Почему здесь: тикет требует для этих полей все системные поля `FILTER_FIELDS.contacts` и `FILTER_FIELDS.organizations` с операторами тикета 02 и относительными датами тикета 13. Повторное использование кода списков даёт их без копии.
- Без него: каждое поле контакта и организации пришлось бы описывать заново, а их операторы разошлись бы с фильтрами списков.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункты 1 и 2
- Риски и пробелы test-ов: участники сделки не считаются, потому что подзапрос идёт по `deal.primary_contact_id`; тест — участник с тем же значением. Право на организации проверено построителем и через `/v1/deals` и `/v1/deals/count` ролью без него. Каждое поле проверено на PostgreSQL хотя бы одним оператором, тест параметризованного SQL в `lists.test.ts` обходит их все.

## 6. Контакт вне охвата чтения контактов не проверяется

Code: `apps/api/src/filters/compile.ts:415-425` · key lines: 420, 421, 423
```ts
/**
 * Контакт строки `contact` — в охвате чтения контактов того, кто смотрит (contacts/scope.ts), и
 * роль может смотреть контакты. Прав не передано (`viewer.tasks`) — ни одного контакта.
 */
function contactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  const role = viewer.tasks
  if (!role || !relatedRecordVisible(role.permissions, 'contact')) return sql<SqlBool>`false`
  const eb = expressionBuilder<Database, 'contact'>()
  const scope = contactScopePredicate(eb, role.permissions.scopes.contacts.read, role.viewer)
  return sql<SqlBool>`${scope}`
}
```
- Что делает: основной контакт подходит под условие, только если роль может смотреть контакты и контакт в её охвате чтения (`contactScopePredicate`). Права и смотрящего построитель берёт из `FilterViewer.tasks`, которые уже передают выдача и массовая операция. Нет прав — ни одного контакта, при любом операторе.
- Почему здесь: пункт 5 тикета требует не раскрывать контакт вне охвата. Решение — оркестратора по ранней проверке (решено без владельца, подтвердить; ADR 0007, дополнение тикета 16): перебор «ім'я починається з …» по счётчику списка восстановил бы данные «чужого клієнта».
- Без него: менеджер с охватом контактов «свои» узнал бы имя, язык или телефон контакта чужой сделки через счётчик.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункт 5
- Риски и пробелы test-ов: сделку с контактом вне охвата нельзя найти по полям контакта, в том числе по «не …» и «порожньо». Охват контактов приходит из поля с именем `tasks` — новый вызывающий построителя должен передать его, иначе условия по контакту ничего не найдут.

## 7. Адрес страницы регистрации — только у регистраций с контактом в охвате

Code: `apps/api/src/filters/compile.ts:427-436` · key lines: 432, 434, 435
```ts
/**
 * Контакт регистрации `r` — в охвате чтения контактов того, кто смотрит, и роль может смотреть
 * контакты (contactScopeSql): так /v1/registrations решает, отдавать ли адрес страницы
 * (registrations/registrations.ts, visibleContacts). Регистрация без контакта — вне охвата.
 */
function registrationContactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  return sql<SqlBool>`exists (select 1 from contact
    where contact.project_id = r.project_id and contact.id = r.contact_id
      and ${contactScopeSql(viewer)})`
}
```
- Что делает: регистрация `r` подходит под условие `registration.pageUrl`, только если её контакт в охвате чтения контактов того, кто смотрит, и роль может смотреть контакты (`contactScopeSql`, шаг 6). Регистрация без контакта — вне охвата. Поле `registration.pageUrl` в `FIELD_SQL.deals` помечено `inContactScope: true`; остальные поля регистрации отметки не имеют.
- Почему здесь: находка проверки PR #159 (high, security) и решение владельца об узком раунде: `/v1/registrations` отдаёт адрес страницы только при видимом контакте (`apps/api/src/registrations/registrations.ts`, `toView`), потому что в строке запроса бывают email и телефон. Фильтр повторяет то же правило видимости.
- Без него: роль с охватом контактов «свои» перебором «URL містить …» по `/v1/deals/count` восстановила бы email чужого клиента из адреса страницы.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункты 4 и 5; [Результат](../issues/16-contact-organization-registration-conditions.md#результат), доработка 2
- Риски и пробелы test-ов: правило видимости записано дважды — здесь и в `visibleContacts` выдачи регистраций; их расхождение тест не поймает, кроме случаев теста «„URL сторінки“ регистрации…». Контакт в корзине не отсекается — так же, как в `visibleContacts`.

## 8. Охват строки связанной записи — для всех операторов, и для «порожньо»

Code: `apps/api/src/filters/compile.ts:495-512` · key lines: 497, 501, 502, 508, 512
```ts
  // Условие по строке связанной записи с охватом того, кто смотрит: строка вне охвата не отвечает
  // ни одним оператором — как будто её нет.
  const inScope = (own: RawBuilder<SqlBool>): RawBuilder<SqlBool> => {
    if ('inTaskScope' in field && field.inTaskScope) {
      return sql<SqlBool>`(${taskScopeSql(viewer)} and ${own})`
    }
    if ('inContactScope' in field && field.inContactScope) {
      return sql<SqlBool>`(${registrationContactScopeSql(viewer)} and ${own})`
    }
    return own
  }
  if (field.via && condition.op === 'empty' && EMPTY_WITHOUT_ROWS.has(field.via)) {
    const present = fieldCondition(entity, field, { ...condition, op: 'not_empty' }, viewer)
    return sql<SqlBool>`(not ${relatedExists(field.via, inScope(present))})`
  }
  const own = fieldCondition(entity, field, condition, viewer)
  if (!field.via) return own
  return relatedExists(field.via, inScope(own))
```
- Что делает: охват строки (задачи для `inTaskScope`, контакта регистрации для `inContactScope`) добавляется и в обычное условие, и в «есть запись со значением», которое отрицает «порожньо». Регистрация вне охвата для `registration.pageUrl` — как её нет: «порожньо» не отличает чужую регистрацию с адресом от чужой без адреса.
- Почему здесь: у регистраций «порожньо» — отрицание «есть регистрация со значением» (шаг 4) и идёт своей ветвью; охват, добавленный только в обычное условие, туда бы не попал. У задач «порожньо» не отрицание, для них поведение прежнее.
- Без него: «URL сторінки — порожньо» отвечал бы по регистрациям чужих контактов.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункты 4 и 5; [Результат](../issues/16-contact-organization-registration-conditions.md#результат), доработка 2
- Риски и пробелы test-ов: мутант «порожньо» без охвата — тест красный на `registration.pageUrl empty`. Тип `FieldSql` не запрещает полю нести обе отметки; сейчас ни одно поле их не совмещает, и сработала бы только `inTaskScope`.

## 9. «Я» в поле контакта у ключа API — 400

Code: `apps/api/src/saved-filters/store.ts:205-210` · key lines: 205, 207
```ts
  const ref = parseAnyCustomRef(node.field)
  const fields: Record<string, { type: string }> = FILTER_FIELDS[entity]
  const type = ref ? customFieldOf(custom, node.field)?.type : fields[node.field]?.type
  if (type !== 'user') return null
  const values: unknown[] = Array.isArray(node.value) ? node.value : [node.value]
  return values.includes('me') ? `${path}.value` : null
```
- Что делает: проверка «я» у ключа API находит поле-пользователя и среди полей контакта и организации (`customFieldOf`). Так же исправлен `usesMe` в `compile.ts`.
- Почему здесь: файл вне списка тикета; правку разрешил оркестратор по ранней проверке (записано в «Результат» тикета).
- Без него: сохранённый фильтр с `contact.custom.<поле> = я` прошёл бы проверку ключа и упал бы на выдаче с 500.
- Требование: [Что сделать](../issues/16-contact-organization-registration-conditions.md#что-сделать), пункт 3
- Риски и пробелы test-ов: тест ключом API проверяет `/v1/deals` с `filter=` и `filter_id=` и `POST /v1/filters`.

## 10. Как проверено

- `pnpm vitest run apps/api/src/filters/deal-records.test.ts packages/shared/src/filters/custom.test.ts packages/shared/src/filters/index.test.ts packages/shared/src/filters/relative.test.ts` — exit 0 (контакт, организация, права на контакты и организации, скрытое и архивное поле, охват контактов, «я» у ключа, регистрации, индекс, изоляция).
- `pnpm vitest run apps/api/src/filters/lists.test.ts apps/api/src/filters/related.test.ts apps/api/src/filters/custom-fields.test.ts` — exit 0 после правки теста копии; `apps/api/src/saved-filters/ apps/api/src/deals/filter-id.test.ts` — exit 0.
- Мутанты, каждый красный: проверка права на организации убрана, каталог без отбора по праву смотреть запись, скрытая группа контакта в каталоге, охват контактов всегда «да», «порожньо» у организации и регистраций без отрицания, `pathOfMe` без полей связанных записей, `findCustomField` без отбора по `via`.
- Узкий раунд: `pnpm vitest run apps/api/src/filters/deal-records.test.ts apps/api/src/filters/related.test.ts apps/api/src/filters/custom-fields.test.ts apps/api/src/filters/lists.test.ts` — exit 0 (73 теста). До правки тест «„URL сторінки“ регистрации…» красный. Мутанты, каждый красный: отметка `inContactScope` убрана, «порожньо» без охвата, охват контакта регистрации всегда «да».
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему у сделки без организации «Організація: галузь — не IT» ложно, а «Організація: галузь — порожньо» истинно?
   - Ответ: все операторы, кроме «порожньо», — «есть организация, для которой условие верно». «Порожньо» у организации — отрицание «есть организация со значением».
   - Строки: `apps/api/src/filters/compile.ts:466-470`
2. Почему менеджер с охватом контактов «свои» видит в выдаче чужую сделку, но условие «Контакт: мова — порожньо» её не находит, даже если язык у контакта пуст?
   - Ответ: охват сделок и охват контактов разные. Условие по контакту проверяет контакт только в охвате контактов, иначе ложно при любом операторе — чтобы перебор не раскрыл контакт.
   - Строки: `apps/api/src/filters/compile.ts:456-458`, `apps/api/src/filters/compile.ts:419-424`
3. Почему условие по полю контакта из скрытой группы не применяется в сохранённом фильтре, хотя код `withoutUnavailable` о контактах не знает отдельно?
   - Ответ: в каталог роли поле скрытой группы не попадает, а `findCustomField` с `via` его не находит — условие считается недоступным.
   - Строки: `apps/api/src/filters/custom.ts:96-100`, `packages/shared/src/filters/custom.ts:94`
4. Почему менеджер с охватом контактов «свои» находит по «URL сторінки — порожньо» чужую сделку, хотя у её регистрации адрес есть, а по «UTM Source = google» находит её как обычно?
   - Ответ: адрес страницы проверяется только у регистраций с контактом в охвате; чужая регистрация для него — как её нет, и «порожньо» (отрицание «есть регистрация с адресом») истинно. UTM охвата не имеет: `/v1/registrations` отдаёт его всем, кто видит сделку.
   - Строки: `apps/api/src/filters/compile.ts:506-508`, `apps/api/src/filters/compile.ts:432-435`

## 11. Что нашёл review и что осталось

> NARROW: VERIFIED
> Пункт узкого раунда исправлен: условие registration.pageUrl проверяет адрес только у регистраций, чей контакт в охвате чтения (apps/api/src/filters/compile.ts:432-436, 281-286, 497-512, ветка «порожньо» 506-508); правило совпадает с /v1/registrations (apps/api/src/registrations/registrations.ts:99-109). Тест в apps/api/src/filters/deal-records.test.ts ловит оба мутанта (без отметки охвата и без охвата в ветке «порожньо»).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 57669

Code: `apps/api/src/filters/compile.ts:432-436` · key lines: 432

```ts
function registrationContactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
  return sql<SqlBool>`exists (select 1 from contact
    where contact.project_id = r.project_id and contact.id = r.contact_id
      and ${contactScopeSql(viewer)})`
}
```

Code: `apps/api/src/registrations/registrations.ts:99-109` · key lines: 99

```ts
    .where('id', 'in', [...new Set(ids)])
    .where((eb) => contactScopePredicate(eb, contactScope, reader.viewer))
    .execute()
  return new Set(rows.map((row) => row.id))
}

const iso = (value: Date | null) => (value === null ? null : new Date(value).toISOString())

function toView(row: Row, contactVisible: boolean): RegistrationView {
  const person = <T>(value: T) => (contactVisible ? value : null)
  return {
```
