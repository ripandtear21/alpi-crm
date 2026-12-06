# Code story — crm-pipedrive-look 46: Владелец контакта и организации, как в Pipedrive: поле «Власник», API, условие фильтра, колонка в списке организаций

Kind: pr · Epic: crm-pipedrive-look · Ticket: 46 · PR: - · Language: ru

## 1. Что было не так

У контакта и организации не было владельца — менеджера, за которым числится запись, как «Владелец» персоны и организации в Pipedrive. Владелец решил делать его как в Pipedrive. Нужно поле в базе и в API с проверкой участия. Нужна история изменений, перенос при слиянии контактов, условие фильтра «Власник», поле в карточках с правкой на месте и колонка в списке организаций.
- Требование: [Что сделать](../issues/46-contact-owner.md#что-сделать)

## 2. Столбец `owner_id` с составным внешним ключом на участника проекта

Code: `packages/db/migrations/0053_record_owner.ts:19-34` · key lines: 23, 24, 25, 30
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    await sql`
      alter table ${sql.table(table)}
        add column owner_id text,
        add constraint ${sql.id(`${table}_owner_fkey`)} foreign key (project_id, owner_id)
          references project_member (project_id, user_id)
    `.execute(db)
    await sql`
      create index ${sql.id(`${table}_owner_idx`)} on ${sql.table(table)} (project_id, owner_id)
    `.execute(db)
    await sql`grant insert (owner_id), update (owner_id) on ${sql.table(table)} to alpi_app`.execute(
      db,
    )
  }
}
```
- Что делает: у `contact` и `organization` появляется `owner_id text` (null — владельца нет). Ключ `(project_id, owner_id)` ссылается на `project_member (project_id, user_id)`: владельцем может стать только участник того же проекта, даже при записи в обход API. Индекс `(project_id, owner_id)` нужен условию фильтра и проверке ключа при удалении участия. Роль приложения `alpi_app` получает права вставки и правки только на этот столбец.
- Почему здесь: тикет, пункт 1 «Что сделать»: «как `deal.owner_id`»; у сделки тот же составной ключ (`0010_deals`). Номер 0053 дал бриф: 0052 занят открытым PR тикета 45.
- Без него: участника проекта B можно было бы записать владельцем контакта проекта A прямой вставкой, мимо проверки API.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 3
- Риски и пробелы test-ов: тест изоляции в `apps/api/src/contacts/owner.test.ts` пишет чужого участника напрямую и ждёт отказ `contact_owner_fkey`. Отключённого участника ключ пропускает: это проверяет API (шаг 3). `down` удаляет столбец вместе с ключом и индексом; откат и повторный накат проверяет `packages/db/src/project-isolation.test.ts`.

## 3. Проверка владельца: действующий участник, прежний — без проверки

Code: `apps/api/src/contacts/owner.ts:33-60` · key lines: 37, 52, 57, 59
```ts
export function defaultOwner(
  requested: string | null | undefined,
  actorId: string | null,
): string | null {
  return requested === undefined ? actorId : requested
}

/**
 * Проверка владельца `requested` вместо `current` (undefined — запись создаётся). Тот же, что
 * был, проходит без проверки, как у ответственного сделки: отключённый после назначения
 * владелец не мешает правке других полей. Иначе null — снять, id — действующий участник
 * проекта транзакции `db` (project_member под row-level security: участник другого проекта
 * не найдётся).
 */
export async function checkOwner(
  db: Kysely<Database>,
  requested: string | null,
  current: string | null | undefined,
): Promise<Outcome<string | null, OwnerErrorCode>> {
  if (requested === current || requested === null) return ok(requested)
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', requested)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(requested) : refuse(422, 'OWNER_NOT_MEMBER')
}
```
- Что делает: `defaultOwner` при создании без поля даёт автора сессии, а у ключа API (`actorId` null) — пусто. `checkOwner` пропускает null и прежнее значение без запроса. Любой другой id должен быть строкой `project_member` без `disabled_at`; иначе `422 OWNER_NOT_MEMBER`. `project_member` читается под row-level security, поэтому участник другого проекта не находится.
- Почему здесь: тикет, пункт 2: «участник проекта, иначе `422`; по умолчанию при создании пользователем — он сам, ключом API — `ownerId` из запроса или пусто». Пропуск прежнего значения повторяет `resolveOwner` ответственного сделки (`deals/deals.ts`); этого потребовала ранняя проверка.
- Без него: без `requested === current` контакт, чей владелец потом отключён, нельзя было бы сохранить с тем же `ownerId` (PUT всей формы). Без `disabled_at` владельцем можно было бы назначить отключённого.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 1, 2, 7
- Риски и пробелы test-ов: мутанты «без `requested === current`», «без `disabled_at`» и «без владельца по умолчанию» роняют `owner.test.ts` (2, 3 и 7 тестов). Особого права на смену владельца нет: его ставит тот, кто может изменять запись. Это решение тикета, а не упущение.

## 4. Правка контакта: проверяется только новый владелец, изменение идёт в историю

Code: `apps/api/src/contacts/contacts.ts:712-732` · key lines: 713, 714, 715, 732
```ts
  // Проверяется только новый владелец: прежний, отключённый после назначения, правке не мешает.
  if (input.ownerId !== undefined) {
    const owner = await checkOwner(ctx.db, input.ownerId, row.owner_id)
    if (!owner.ok) return owner
  }
  const custom = await prepareCustom(ctx, 'contact', row.custom, input.custom ?? {})
  if (!custom.ok) return custom
  // Поле «всегда» не очищается; правка других полей старого контакта с пустым полем проходит.
  const cleared = requiredFieldsOutcome(await clearedRequired(ctx, 'contact', null, custom.value))
  if (!cleared.ok) return cleared
  const keys = await checkKeys(ctx, input.phones ?? [], input.emails ?? [], id)
  if (!keys.ok) return keys
  const before = await contactView(ctx, row)
  await ctx.db
    .updateTable('contact')
    .set({
      ...(input.firstName === undefined ? {} : { first_name: input.firstName }),
      ...(input.lastName === undefined ? {} : { last_name: input.lastName }),
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.organizationId === undefined ? {} : { organization_id: input.organizationId }),
      ...(input.ownerId === undefined ? {} : { owner_id: input.ownerId }),
```
- Что делает: `PATCH /v1/contacts/{id}` с `ownerId` проверяет его до записи; без поля владелец не трогается. Поле `ownerId` есть в `LOGGED_FIELDS`, поэтому `diffFields` пишет смену владельца в `change_log`. Создание (`createContact`) вызывает `checkOwner(defaultOwner(...))`. Организации (`organizations/organizations.ts`) делают то же самое.
- Почему здесь: тикет называет `apps/api/src/contacts/**` и `organizations/organizations.ts`. Право «контакты: изменять» / «організації: змінювати» проверяет уже существующий маршрут.
- Без него: отключённого участника не отклонил бы никто, а id не участника отклонил бы только внешний ключ — ошибкой базы, не ответом `422 OWNER_NOT_MEMBER`.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 1 и 7
- Риски и пробелы test-ов: мутанты «PATCH контакта без проверки» и «PATCH организации без проверки» роняют `owner.test.ts`. История пишет поле `ownerId`, а не `owner` из пункта 2 тикета: это записано в «Результате». Лента истории пока показывает сырые id, подпись поля сделает тикет 45.

## 5. Условие фильтра «Власник»: поле пользователя с «я»

Code: `apps/api/src/filters/compile.ts:529-541` · key lines: 530, 541
```ts
    // Владелец (тикет crm-pipedrive-look/46): «я» — тот, кто смотрит; на охват не влияет.
    owner: { column: ref('contact.owner_id'), cast: 'text', user: true },
    createdBy: { column: ref('contact.created_by'), cast: 'text', user: true },
    createdAt: { column: ref('contact.created_at'), cast: 'timestamptz' },
    updatedAt: { column: ref('contact.updated_at'), cast: 'timestamptz' },
    ...TASK_LINK_SQL,
    ...productSql('contacts'),
  },
  organizations: {
    name: { column: ref('organization.name'), cast: 'text' },
    address: { column: ref('organization.address'), cast: 'text' },
    website: { column: ref('organization.website'), cast: 'text' },
    owner: { column: ref('organization.owner_id'), cast: 'text', user: true },
```
- Что делает: у контактов и организаций поле `owner` объявлено полем пользователя (`user: true`), как `deal.owner`. Значит, работают те же операторы, включая «я» (подставляется тот, кто смотрит) и «порожньо». В `packages/shared/src/filters/index.ts` поле объявлено как `{ type: 'user', nullable: true }`; в вебе оно добавлено в `filter-options.ts`, в том числе как `contact.owner` и `organization.owner` у сделок.
- Почему здесь: тикет, пункт 4: «операторы поля „пользователь", как у ответственного сделки, включая „я"».
- Без него: поле `owner` из языка условий не было бы привязано к столбцу `owner_id`, и фильтр по владельцу не превращался бы в SQL.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 4 и 8
- Риски и пробелы test-ов: мутант «столбец `created_by` вместо `owner_id`» роняет `owner.test.ts`. «Я» по ключу API через `filter_id` даёт `400` (`INVALID_CONTACT` / `INVALID_ORGANIZATION`), а не 500. Это урок тикета crm-api/03, и его проверяет тест. Охват видимости владелец не меняет: охват контактов по-прежнему считается от `created_by`.

## 6. Слияние контактов: пустой владелец заполняется из второго

Code: `apps/api/src/merge/contact-registry.ts:39-46` · key lines: 44, 45
```ts
/** Поля контакта, которые слияние заполняет: имя в API → столбец. */
const PLAIN_FIELDS = {
  lastName: 'last_name',
  language: 'language',
  organizationId: 'organization_id',
  // Владелец (тикет crm-pipedrive-look/46): пустой заполняется из слитого, как остальные поля.
  ownerId: 'owner_id',
} as const
```
- Что делает: `ownerId` вошёл в список простых полей слияния. `plan` берёт владельца второго контакта, только если у оставшегося он пустой, `apply` его записывает, `restore` при отмене слияния снимает, если его не меняли после.
- Почему здесь: тикет, пункт 3: «пустой заполняется из второго (правило слияния `GLOSSARY.md`)»; тикет называет `apps/api/src/merge/**`.
- Без него: после слияния у оставшегося контакта без владельца владелец второго терялся бы.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 5
- Риски и пробелы test-ов: мутант «без `ownerId`» роняет `owner.test.ts`. Слияние не проверяет, что владелец второго контакта ещё действующий участник: отключённый перейдёт как есть (ключ пропускает его, проект тот же). Это повторяет поведение правки, где прежний владелец не проверяется.

## 7. Колонка «Власник» в списке организаций: имя тем же запросом

Code: `apps/api/src/organizations/list.ts:81-99` · key lines: 82, 84, 91
```ts
/** Имя владельца строки `organization` (тикет crm-pipedrive-look/46); владельца нет — null. */
const OWNER_NAME = sql<
  string | null
>`(select u.name from "user" u where u.id = organization.owner_id)`

/**
 * Ключ сортировки по имени владельца: пустой — пустая строка, как у поля «пользователь»
 * (filters/custom.ts, customSortKey) — первым по возрастанию, последним по убыванию.
 */
function ownerNameKey(): SortKey {
  const order = sql`coalesce(${OWNER_NAME}, '')`
  return { order, text: sql<string>`${order}`, cast: 'text' }
}
const DEFAULT_SORT: OrganizationSort = { column: 'name', direction: 'asc' }

const SORT_KEYS: Record<OrganizationSort['column'], SortKey> = {
  name: textKey('organization.name'),
  // Имя владельца; пустой — пустая строка, как у поля «пользователь» (filters/custom.ts).
  owner: ownerNameKey(),
```
- Что делает: имя владельца — коррелированный подзапрос в том же `select` (`OWNER_NAME.as('owner_name')`), без отдельного запроса на строку. Сортировка по владельцу идёт по `coalesce(имя, '')`: пустые первыми по возрастанию, как у пользовательского поля «пользователь». CSV берёт ту же ячейку с заголовком «Власник» / «Владелец». Колонка добавлена в конец колонок по умолчанию.
- Почему здесь: тикет, пункт 8: «выдача имени владельца в `apps/api/src/organizations/list.ts` без N+1, сортировка по имени, колонка в экспорте CSV».
- Без него: каждая строка списка требовала бы запроса имени, и число запросов росло бы со страницей.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 8
- Риски и пробелы test-ов: мутант «имя владельца всегда пусто» роняет `owner.test.ts`. Тест считает запросы к базе на странице из 50 организаций, и их число фиксировано. Заголовок общего ключа `owner` в выгрузке — «Відповідальний» сделки, поэтому организации передают свой заголовок отдельно (`csvHeader`, параметр `extra`).

## 8. Поле «Власник» в карточках: правка на месте через `EditableRow`

Code: `apps/web/src/components/record-fields/record-fields.tsx:686-704` · key lines: 696, 702, 703
```tsx
  const members = useQuery({
    queryKey: projectQueryKey(projectId, 'members'),
    queryFn: () => fieldsApi.members(projectId),
    retry: false,
  })
  const label = t('side.owner')
  const nameOf = (id: string) =>
    members.data?.find((member) => member.userId === id)?.name ??
    (id === user.userId ? user.name : t('side.ownerHidden'))
  const choices: { id: string; name: string }[] = members.data
    ? members.data.filter((m) => !m.disabled).map((m) => ({ id: m.userId, name: m.name }))
    : user.disabled
      ? []
      : [{ id: user.userId, name: user.name }]
  // Текущий владелец, которого нет среди выбора (отключён или список недоступен), остаётся
  // вариантом: правка не снимает его молча.
  if (ownerId !== null && !choices.some((choice) => choice.id === ownerId)) {
    choices.push({ id: ownerId, name: nameOf(ownerId) })
  }
```
- Что делает: выбор строится из участников проекта (`/members`, тот же ключ кэша, что у карточки сделки), без отключённых. Без права видеть пользователей (`403`) в выборе только вошедший пользователь. Текущий владелец всегда остаётся вариантом, даже если он отключён или не виден: правка его не снимает молча. Строка показана в карточке контакта (`RecordFields` в режиме `contact`) и через `OwnerField` в карточке организации. Без права изменять — только чтение.
- Почему здесь: оркестратор разрешил `record-fields.tsx` с условием «через существующий EditableRow, без дублирования». Тикет, пункт 5: «компонент тикета 30».
- Без него: первая же правка карточки с отключённым владельцем подставила бы в `Select` другое значение.
- Требование: [Done when](../issues/46-contact-owner.md#done-when), п. 6, 9, 10
- Риски и пробелы test-ов: `contact-card-page.test.tsx` и `organization-card-page.test.tsx` проверяют показ, правку, чтение без права и axe. Тест карточки сделки (`deal-card-page.test.tsx`) и `record-fields.test.tsx` зелёные: в блоке контакта сделки строки нет. Скриншоты обеих тем делает Playwright, не этот PR.

## 9. Что сознательно не меняли

- Колонка «Власник» и `ownerId` в строке списка контактов — тикет 19: строку списка собирает `apps/api/src/contacts/list.ts`, его нет в трассе тикета.
- Подпись поля `ownerId` в ленте истории — после слияния тикета 45: `components/timeline/timeline.tsx` правит открытый PR #237.
- Охват видимости контактов и организаций владелец не меняет: так требует тикет.
- Перенос владельца из Pipedrive — эпик `crm-pipedrive-sync`, тикет 09.

## 10. Как проверено

- `pnpm vitest run apps/api/src/contacts/owner.test.ts` — 27 тестов, exit 0.
- `contact-card-page.test.tsx` (35), `organization-card-page.test.tsx` (13), `organizations-list-page.test.tsx` (6), `i18n.test.ts` (19) — exit 0 после перебазирования на main.
- Соседние файлы по одному: `contacts.test.ts`, `api-key.test.ts`, `filter-id.test.ts`, `merge.test.ts`, `deal-merge.test.ts`, `apps/api/src/filters/*.test.ts`, `packages/shared/src/filters`, `project-isolation.test.ts`, `deal-card-page.test.tsx`, `record-fields.test.tsx` — exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): все красные.

## Проверить себя

1. Почему PATCH с тем же `ownerId`, что уже стоит, проходит, даже если этот участник отключён?
   - Ответ: `checkOwner` пропускает прежнее значение без запроса, как `resolveOwner` у сделки; иначе форма, отправляющая все поля, не сохранялась бы из-за владельца, которого никто не менял.
   - Строки: `apps/api/src/contacts/owner.ts:52-52`
2. Что не даёт записать владельцем участника другого проекта, если запись идёт мимо API?
   - Ответ: составной внешний ключ `(project_id, owner_id)` на `project_member`: пара с чужим проектом в таблице участников не найдётся.
   - Строки: `packages/db/migrations/0053_record_owner.ts:24-25`
3. Почему список организаций с колонкой «Власник» делает одно и то же число запросов на 10 и на 50 строк?
   - Ответ: имя берётся коррелированным подзапросом в том же `select`, а не отдельным запросом на каждую строку.
   - Строки: `apps/api/src/organizations/list.ts:82-84`

## 11. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] apps/api/src/merge/contact-registry.ts:45 — слияние контактов впервые ставит владельцем оставшегося контакта отключённого участника (через PATCH было бы 422 OWNER_NOT_MEMBER); прав не даёт, ссылка в том же проекте — долг: правило и тест отдельным тикетом (agreed by the verifier, security-46). [low] .scratch/crm-pipedrive-look/issues/46-contact-owner.md:63-67 — в «Результат» не записаны: перенос отключённого владельца при слиянии, сортировка пустого владельца как пустой строки, отсутствие строки «Власник» в блоке «Контакт» карточки сделки (agreed by the verifier, verify-46).
> Noted: [low] apps/web/src/routes/organizations/$organizationId/organization-card-page.tsx:200-211 — строка «Власник» стоит под кнопкой «Зберегти» формы организации, подпись в колонке подписей <dl> (agreed by the verifier, verify-46). Лента истории показывает сырой id владельца до слияния PR #237 (тикет 45).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 129401 + 88991 = 218392
> - could not verify: полные pnpm test и pnpm e2e локально не запускались (rules.md), их покрывает зелёный CI; тест отката миграции 0053 security-46 не запускал (вывод из правил PostgreSQL); токены дизайн-системы на скриншотах сверены на глаз.

Code: `apps/api/src/merge/contact-registry.ts:45-45` · key lines: 45

```ts
  ownerId: 'owner_id',
```

Code: `.scratch/crm-pipedrive-look/issues/46-contact-owner.md:63-67` · key lines: 63

```md
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

Проверка: max-review и линза безопасности (`security`) — новые столбцы с пользователем у контакта и организации, проверка участия, условие компилятора.

## Результат
```
