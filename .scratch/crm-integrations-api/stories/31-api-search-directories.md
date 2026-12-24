# Code story — crm-integrations-api 31: API: общий поиск, справочники и «Приймає нові угоди» по ключу

Kind: pr · Epic: crm-integrations-api · Ticket: 31 · PR: - · Language: ru

## 1. Что было не так

Внешний сервис по ключу API не мог найти клиента общим поиском и пополнить справочник: новый вариант списка, товар и метку заводил только сотрудник. Галочку «Приймає нові угоди» он тоже не видел, хотя сделки распределяет он.

Маршруты для этого уже были, но отвечали ключу `403`. Открыть их мало: правки справочников не попадали в историю изменений, и «Скасувати зміни ключа» не смогла бы их вернуть.
- Требование: [Что сделать](../issues/31-api-search-directories.md#что-сделать)

## 2. Поиск — с правами ключа, а не человека

Code: `apps/api/src/search/search.ts:323-329` · key lines: 323, 327
```ts
  const access = await requestAccess(c)
  // projectContext уже проверил участие или ключ; пропасть они могли только в этой же транзакции.
  if (!access) return null
  const { permissions } = access
  const viewer = await requestViewer(db, c.get('actor'))
  const { deals, contacts } = permissions.scopes
  const seesContacts = can(permissions, 'contacts', 'view')
```

- Что делает: права и охват берутся у автора запроса — у человека его участие в проекте, у ключа его роль. Раньше поиск читал их только из сессии.
- Почему здесь: `apps/api/src/search/` назван в тикете.
- Без него: запрос ключа падал бы на отсутствующей сессии, а не искал.
- Требование: [Что сделать, п. 1](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: отдельного права на поиск нет, без прав «смотреть» ключ получает пустой ответ, а не отказ. Скорость поиска ключом отдельно не измерялась: запросы к базе те же.

## 3. Созданное ключом отмечено в истории

Code: `apps/api/src/change-log/record.ts:114-122` · key lines: 117, 118
```ts
export function createdByKey(author: ChangeAuthor, initial: object = {}): FieldChange[] {
  if (!author.actorApiKeyId) return []
  return [
    { field: CREATED_FIELD, before: false, after: true },
    ...Object.entries(initial).flatMap(([field, after]) =>
      after === null ? [] : [{ field, before: null, after }],
    ),
  ]
}
```

- Что делает: когда товар, вариант или метку создаёт ключ, в историю пишется строка «создано». У товара за ней — начальные название и цены. Для человека — ничего.
- Почему здесь: тикет называет `change-log/record.ts`. Такую же строку пишут задачи массового действия (crm-deals/29).
- Без него: отмена не знала бы, что создал ключ: список созданного в базе ведут триггеры только основных записей.
- Требование: [Что сделать, п. 5 и 6](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: созданное людьми в истории по-прежнему не отмечено.

## 4. Товар меняет одна функция — и по запросу, и при отмене

Code: `apps/api/src/products/products.ts:195-212` · key lines: 201, 209, 210
```ts
export async function changeProduct(
  author: ChangeAuthor,
  id: string,
  set: UpdateObject<Database, 'product'>,
): Promise<ProductSummary | undefined> {
  const { db } = author
  const before = await selectProducts(db).where('id', '=', id).forUpdate().executeTakeFirst()
  if (!before) return undefined
  const after = await db
    .updateTable('product')
    .set({ ...set, updated_at: sql`now()` })
    .where('id', '=', id)
    .returning(PRODUCT_COLUMNS)
    .executeTakeFirstOrThrow()
  const changes = diffFields(productHistory(before), productHistory(after))
  await recordChanges(author, { type: 'product', id }, changes)
  return productSummary(after)
}
```

- Что делает: блокирует товар, меняет его и пишет в историю, какие поля стали другими. Правки человека тоже попадают в историю.
- Почему здесь: `apps/api/src/products/` назван в тикете. Варианты и метки устроены так же.
- Без него: отмена не увидела бы, что цену после ключа сменил человек, и вернула бы старую поверх его правки.
- Требование: [Что сделать, п. 5 и 6](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: правки, сделанные до этой версии, в истории не появятся. Экрана истории товара нет.

## 5. Отмена убирает созданный товар в архив

Code: `apps/api/src/history/key-undo/directories.ts:138-143` · key lines: 139, 141
```ts
  async trash(trx, id, ctx) {
    const archived = { archived_at: sql<Date>`coalesce(archived_at, now())` }
    if (!(await changeProduct(authorOf(trx, ctx), id, archived))) {
      throw new UndoRefusal('PRODUCT_NOT_FOUND')
    }
  },
```

- Что делает: созданный ключом товар уходит в архив. Если он уже там, дата не меняется.
- Почему здесь: `history/key-undo/` назван в тикете. Удаления у товаров в CRM нет.
- Без него: отмена оставляла бы лишний товар в каталоге.
- Требование: [Что сделать, п. 5](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: строки сделок с этим товаром остаются. Если строку добавил тот же ключ, её убирает своя часть отмены.

## 6. Созданное, которое убрать нельзя, остаётся с причиной

Code: `apps/api/src/history/key-undo/directories.ts:92-102` · key lines: 95, 98
```ts
const keepCreated = (plans: readonly RecordPlan[], kept: ReadonlySet<string>, detail: string) =>
  plans.map(
    (plan): RecordPlan =>
      plan.action.kind === 'trash' && kept.has(plan.ref.entityId)
        ? {
            ref: plan.ref,
            items: [skipWhole(plan.ref, 'REFUSED', { detail })],
            action: { kind: 'none' },
          }
        : plan,
  )
```

- Что делает: заменяет уход созданной записи отказом — и в предпросмотре, и в самой отмене. Так остаются метка, которая стоит хотя бы у одной сделки (`LABEL_IN_USE`), и вариант поля, которое удаляется окончательно (`FIELD_PURGE_PENDING`).
- Почему здесь: `history/key-undo/` назван в тикете. Тикет требует, чтобы отмена называла то, чего вернуть нельзя.
- Без него: удаление метки сняло бы её со всех сделок без возврата, в том числе с тех, где её поставили люди.
- Требование: [Что сделать, п. 5](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: метка остаётся и тогда, когда поставил её только сам ключ. Это решение исполнителя, владелец его не подтверждал. Сохранённые фильтры с меткой отмена не проверяет, как и удаление метки человеком.

## 7. Прежнее название метки свободно, если занявшая его уходит

Code: `apps/api/src/history/key-undo/directories.ts:311-344` · key lines: 324, 334, 339
```ts
async function settleNames(
  trx: Transaction<Database>,
  plans: readonly RecordPlan[],
): Promise<RecordPlan[]> {
  const names = plans.flatMap(({ action }) =>
    action.kind === 'revert'
      ? action.values.flatMap(({ field, value }) => (field === 'name' ? [String(value)] : []))
      : [],
  )
  if (names.length === 0) return [...plans]
  const { rows } = await sql<{ name: string; key: string; id: string | null }>`
    select t.name, lower(t.name) as key, l.id
    from unnest(${names}::text[]) as t (name)
    left join deal_label l on lower(l.name) = lower(t.name)
  `.execute(trx)
  const keys = new Map(rows.map(({ name, key }) => [name, key]))
  /** Название → id метки, которая его держит к этому шагу. */
  const holders = new Map(rows.flatMap(({ key, id }) => (id === null ? [] : [[key, id] as const])))
  const release = (id: string) => {
    for (const [key, holder] of holders) if (holder === id) holders.delete(key)
  }
  return plans.map((plan) => {
    const { action, ref } = plan
    if (action.kind === 'trash') release(ref.entityId)
    if (action.kind !== 'revert') return plan
    const name = action.values.find(({ field }) => field === 'name')
    const key = name && keys.get(String(name.value))
    if (key === undefined) return plan
    if ((holders.get(key) ?? ref.entityId) !== ref.entityId) return withoutName(plan, action.values)
    release(ref.entityId)
    holders.set(key, ref.entityId)
    return plan
  })
}
```

- Что делает: проходит планы в порядке отмены и следит, какая метка держит название. Созданные ключом метки идут первыми и освобождают своё. Держит та, что остаётся, — название не возвращается (`LABEL_NAME_TAKEN`).
- Почему здесь: `history/key-undo/` назван в тикете. Предпросмотр и отмена зовут одну функцию.
- Без него: предпросмотр обещал бы одно, а отмена делала другое — в зависимости от порядка id.
- Требование: [Что сделать, п. 5](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: если две старые метки обменялись названиями, прежние не вернутся: порядка, в котором это возможно, нет. Отчёт это называет.

## 8. Пояснение под «Приймає нові угоди»

Code: `apps/web/src/routes/settings/members-page.tsx:252-257` · key lines: 254, 255
```tsx
              <th scope="col" className="members__accepts">
                {t('members.acceptsNewDeals')}
                <span className="members__hint" id={ACCEPTS_HINT_ID}>
                  {t('members.acceptsHint')}
                </span>
              </th>
```

- Что делает: под названием столбца сказано, что отметку читают внешние сервисы, а сама CRM по ней ничего не решает.
- Почему здесь: тикет называет `apps/web/src/routes/settings/` и просит такой текст.
- Без него: администратор ждал бы, что CRM сама перестанет давать сделки человеку без галочки.
- Требование: [Что сделать, п. 3](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: на телефоне таблица прокручивается вбок, и текст виден только вместе со своим столбцом.

## 9. Что сознательно не меняли

- Ключу закрыты удаление метки, порядок меток и вариантов, сами поля и группы, люди, роли, ключи, адреса событий.
- Проверки «такой товар уже есть» нет.
- События об этих изменениях — отдельный тикет.
- Права ролей, изоляция проектов, скрытые группы полей, режим зеркала и предел частоты запросов.

## 10. Как проверено

- Lint, typecheck и все тесты выполнил CI этого PR. Локально `gate fast` не запускался: управляющая сессия запретила прогоны на машине разработчика.
- Новый файл тестов: `history/key-undo/directories.test.ts`. Права, чужой проект, зеркало и повтор запроса — в `products/api-key.test.ts`, `fields/api-key.test.ts`, `deal-labels/deal-labels.test.ts`, `search/search.test.ts`.
- Приёмка эпика `acceptance/crm-integrations-api.acceptance.test.ts` проверяет новые действия и ключом другого проекта.
- Мутанты своих правил: 9 мест сломано по одному на GitHub, на каждое тест стал красным. Два из них — долг тикета 30: телефоны и email контакта, который остался в корзине (`history/key-undo/contact-keys.ts`, тесты в `actions.test.ts`).
- Новые тесты полного ревью сначала запущены на GitHub без исправлений, прогон 51639865660: 6 из них красные.
- Снимки на тестовом стенде с выдуманными данными: `evidence/31-accepts-*.png` (390 и 1440 px, обе темы).

## Проверить себя

1. Почему правки товара человеком тоже пишутся в историю, хотя отменяют только ключ?
   - Ответ: иначе отмена не узнала бы, что поле после ключа сменил человек, и затёрла бы его значение.
   - Строки: `apps/api/src/products/products.ts:195-212`
2. Ключ создал метку, менеджер поставил её на сделку. Что сделает отмена и почему?
   - Ответ: оставит метку и назовёт причину: удаление сняло бы её со сделки без возврата.
   - Строки: `apps/api/src/history/key-undo/directories.ts:92-102`
3. У роли ключа нет права смотреть контакты. Что вернёт ему поиск по телефону клиента?
   - Ответ: пустой раздел контактов без отказа: права проверяются у каждого раздела отдельно.
   - Строки: `apps/api/src/search/search.ts:323-329`

## 11. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка bb3febaa: предпросмотр отмены меток и вариантов совпадает с итогом, восстановление контакта перечитывает телефоны и email после блокировки, у товара, созданного ключом, в истории есть название и цены.
> Act on: none
> CI: прогон 51641322680 на bb3febaa — зелёный.
>
> Could not verify: настоящая одновременная отмена ключа и восстановление контакта — тест заменяет отмену прямой правкой email
> Consider: `apps/api/src/history/key-undo/directories.ts:339` — при двух переименованиях подряд («А»→«А1», «Б»→«А») возврат названия зависит от порядка id: одна метка может остаться «А1»; предпросмотр это показывает
> Noted: none
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 79815

Code: `apps/api/src/history/key-undo/directories.ts:339-339` · key lines: 339

```ts
    if ((holders.get(key) ?? ref.entityId) !== ref.entityId) return withoutName(plan, action.values)
```
