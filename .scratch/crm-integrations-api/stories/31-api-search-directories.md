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

Code: `apps/api/src/change-log/record.ts:98-100` · key lines: 99
```ts
export function createdByKey(author: ChangeAuthor): FieldChange[] {
  return author.actorApiKeyId ? [{ field: CREATED_FIELD, before: false, after: true }] : []
}
```

- Что делает: когда товар, вариант или метку создаёт ключ, в историю пишется строка «создано». Для человека — ничего.
- Почему здесь: тикет называет `change-log/record.ts`. Такую же строку пишут задачи массового действия (crm-deals/29).
- Без него: отмена не знала бы, что создал ключ: список созданного в базе ведут триггеры только основных записей.
- Требование: [Что сделать, п. 5 и 6](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: созданное людьми в истории по-прежнему не отмечено.

## 4. Товар меняет одна функция — и по запросу, и при отмене

Code: `apps/api/src/products/products.ts:186-209` · key lines: 192, 200, 207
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
  const changes = diffFields(productHistory(before), productHistory(after), [
    'name',
    'priceEur',
    'priceUah',
    'priceUsd',
    'archivedAt',
  ])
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

Code: `apps/api/src/history/key-undo/directories.ts:112-117` · key lines: 113, 115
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

## 6. Метку, которая уже стоит у сделки, отмена не удаляет

Code: `apps/api/src/history/key-undo/directories.ts:294-309` · key lines: 298, 301, 304
```ts
  async settle(trx, plans) {
    const created = plans.flatMap((plan) =>
      plan.action.kind === 'trash' ? [plan.ref.entityId] : [],
    )
    const used = await usedLabels(trx, created)
    return plans.map(
      (plan): RecordPlan =>
        plan.action.kind === 'trash' && used.has(plan.ref.entityId)
          ? {
              ref: plan.ref,
              items: [skipWhole(plan.ref, 'REFUSED', { detail: 'LABEL_IN_USE' })],
              action: { kind: 'none' },
            }
          : plan,
    )
  },
```

- Что делает: перед предпросмотром и перед самой отменой проверяет, стоит ли созданная ключом метка хотя бы у одной сделки. Стоит — остаётся, и отчёт называет причину.
- Почему здесь: `history/key-undo/` назван в тикете. Тикет требует, чтобы отмена называла то, чего вернуть нельзя.
- Без него: удаление метки сняло бы её со всех сделок без возврата, в том числе с тех, где её поставили люди.
- Требование: [Что сделать, п. 5](../issues/31-api-search-directories.md#что-сделать)
- Риски и пробелы test-ов: метка остаётся и тогда, когда поставил её только сам ключ. Это решение исполнителя, владелец его не подтверждал. Сохранённые фильтры с меткой отмена не проверяет, как и удаление метки человеком.

## 7. Пояснение под «Приймає нові угоди»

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

## 8. Что сознательно не меняли

- Ключу закрыты удаление метки, порядок меток и вариантов, сами поля и группы, люди, роли, ключи, адреса событий.
- Проверки «такой товар уже есть» нет.
- События об этих изменениях — отдельный тикет.
- Права ролей, изоляция проектов, скрытые группы полей, режим зеркала и предел частоты запросов.

## 9. Как проверено

- Lint, typecheck и все тесты выполнил CI этого PR. Локально `gate fast` не запускался: управляющая сессия запретила прогоны на машине разработчика.
- Новый файл тестов: `history/key-undo/directories.test.ts`. Права, чужой проект, зеркало и повтор запроса — в `products/api-key.test.ts`, `fields/api-key.test.ts`, `deal-labels/deal-labels.test.ts`, `search/search.test.ts`.
- Приёмка эпика `acceptance/crm-integrations-api.acceptance.test.ts` проверяет новые действия и ключом другого проекта.
- Мутанты своих правил: 9 мест сломано по одному на GitHub, на каждое тест стал красным. Два из них — долг тикета 30: телефоны и email контакта, который остался в корзине (`history/key-undo/contact-keys.ts`, тесты в `actions.test.ts`).
- Снимки на тестовом стенде с выдуманными данными: `evidence/31-accepts-*.png` (390 и 1440 px, обе темы).

## Проверить себя

1. Почему правки товара человеком тоже пишутся в историю, хотя отменяют только ключ?
   - Ответ: иначе отмена не узнала бы, что поле после ключа сменил человек, и затёрла бы его значение.
   - Строки: `apps/api/src/products/products.ts:186-209`
2. Ключ создал метку, менеджер поставил её на сделку. Что сделает отмена и почему?
   - Ответ: оставит метку и назовёт причину: удаление сняло бы её со сделки без возврата.
   - Строки: `apps/api/src/history/key-undo/directories.ts:294-309`
3. У роли ключа нет права смотреть контакты. Что вернёт ему поиск по телефону клиента?
   - Ответ: пустой раздел контактов без отказа: права проверяются у каждого раздела отдельно.
   - Строки: `apps/api/src/search/search.ts:323-329`
