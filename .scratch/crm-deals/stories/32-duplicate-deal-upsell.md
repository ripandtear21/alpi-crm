# Code story — crm-deals 32: «Дублировати» угоду и допродажа из любой сделки

Kind: pr · Epic: crm-deals · Ticket: 32 · PR: - · Language: ru

## 1. Что было не так

Копии сделки не было: похожую сделку вводили заново. Допродажу CRM создавала только из выигранной сделки, на остальные отвечала отказом `DEAL_NOT_WON`.
- Требование: [Что сделать](../issues/32-duplicate-deal-upsell.md#что-сделать)

## 2. Копия создаётся тем же путём, что новая сделка

Code: `apps/api/src/deals/deals.ts:983-1011` · key lines: 984, 994, 1000, 1006, 1010
```ts
  return rollbackOnRefusal(ctx, async () => {
    const deal = await insertDeal(
      ctx,
      {
        title: source.title,
        pipelineId: place.pipelineId,
        stageId: place.stageId,
        contactId: contact.id,
        organizationId: organization.id,
        amount: Number(source.amount),
        currency: source.currency as DealCurrency,
        ownerId: owner.ok ? owner.value : ctx.actorId,
        expectedCloseDate: source.expected_close_date,
        custom: {},
        copiedCustom: custom.write,
        products,
      },
      NO_STAGE_REQUIREMENTS,
    )
    if (!deal.ok) return deal
    const copyId = deal.value.id
    if (!(await copyParticipants(ctx, source.id, copyId))) missed.add('participants')
    await insertDealLabels(ctx, copyId, labels)
    await recordChanges(ctx, { type: 'deal', id: copyId }, [
      { field: 'copiedFromDealId', before: null, after: source.id },
    ])
    const view = await dealView(ctx, await reloadDeal(ctx, copyId))
    return ok({ ...view, notCopied: DEAL_COPY_PARTS.filter((part) => missed.has(part)) })
  })
```
- Что делает: передаёт данные исходной сделки в `insertDeal`, добавляет участников и метки, пишет в историю ссылку на исходную. `notCopied` в ответе — виды данных, которых в копии нет.
- Почему здесь: пункты 1, 3, 4, 7 и 9 тикета. `insertDeal` — общее создание сделки: права, проверки и `deal.created` у копии те же. `NO_STAGE_REQUIREMENTS` — пункт 9: обязательные поля копию не останавливают.
- Без него: копия писала бы таблицы сама и могла бы обойти право назначать ответственного или отправить событие дважды.
- Требование: [Что сделать](../issues/32-duplicate-deal-upsell.md#что-сделать)
- Риски и пробелы test-ов: копия по умолчанию повторяет и сумму. Перечень того, что не копируется, держит test со всеми видами записей; новый вид записи сделки в копию сам не попадёт.

## 3. Закрытое поле в копию не попадает, остальное — как записано

Code: `apps/api/src/fields/values.ts:275-301` · key lines: 287, 289, 293, 296
```ts
export async function copyableCustom(
  viewer: FieldViewer,
  entity: FieldEntity,
  source: CustomValues,
): Promise<CopyableCustom> {
  const rules = await loadCustomRules(viewer, entity, [source])
  const write: CustomWrite = { set: {}, removed: [], changes: [], firstValueFieldIds: [] }
  let fieldsDropped = false
  let valuesDropped = false
  for (const [code, value] of Object.entries(source)) {
    if (value === null) continue
    // Значение то же, что записано, — checkCustom проверяет только само поле и право его менять.
    const allowed = checkCustom(rules, { [code]: value }, { [code]: value })
    const field = rules.fields.find((f) => f.code === code)
    if (!allowed.ok || !field) {
      fieldsDropped = true
      continue
    }
    const usable = usableValue(rules, field, value)
    if (canonical(usable) !== canonical(value)) valuesDropped = true
    if (usable === null) continue
    write.set[code] = usable as FieldValue
    write.changes.push({ field: `custom.${code}`, before: null, after: usable })
    if (field.first_value_at === null) write.firstValueFieldIds.push(field.id)
  }
  return { write, fieldsDropped, valuesDropped }
}
```
- Что делает: отбрасывает скрытое поле, поле «только чтение» и архивное целиком. `usableValue` убирает архивные варианты и отключённого или чужого участника. Остальное переходит как записано, даже если сейчас такое значение не ввести: дата `0026-05-01` остаётся.
- Почему здесь: пункты 3 и 5 тикета. Право на поле проверяет `checkCustom` — тот же, что у правки сделки; старое значение он тоже терпит.
- Без него: одно закрытое поле останавливало бы всю копию отказом, а без проверки прав его значение попало бы в новую сделку.
- Требование: [Что сделать](../issues/32-duplicate-deal-upsell.md#что-сделать)
- Риски и пробелы test-ов: ответ говорит только «есть поля, которых нет в копии». Человек из этого узнаёт, что закрытое от него поле заполнено, но не какое и чем: так просит пункт 3.

## 4. Товары переносятся строками, архивные — нет

Code: `apps/api/src/deals/lines.ts:195-228` · key lines: 212, 218, 224, 227
```ts
export async function linesToCopy(
  ctx: DealContext,
  dealId: string,
): Promise<{ lines: NewLine[]; dropped: boolean }> {
  const rows = await ctx.db
    .selectFrom('deal_product')
    .select(['product_id', 'comment'])
    .select(LINE_AMOUNT_COLUMNS)
    .where('deal_id', '=', dealId)
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  if (rows.length === 0) return { lines: [], dropped: false }
  const live = await ctx.db
    .selectFrom('product')
    .select('id')
    .where('id', 'in', [...new Set(rows.map((row) => row.product_id))])
    .where('archived_at', 'is', null)
    .orderBy('id')
    .forShare()
    .execute()
  const ids = new Set(live.map((product) => product.id))
  const lines = rows
    .filter((row) => ids.has(row.product_id))
    .map(
      (row): NewLine => ({
        productId: row.product_id,
        ...lineAmounts(row),
        comment: row.comment,
        stored: true,
      }),
    )
  return { lines, dropped: lines.length < rows.length }
}
```
- Что делает: читает строки исходной сделки и отбрасывает архивные товары. Цена, скидка, налог и примечание — как были. Метка `stored` разрешает скидку, которая уже записана, даже если она больше не помещается в цену.
- Почему здесь: пункты 1, 5 и 6 тикета. Функция одна для копии и для галочки «Перенести товари» допродажи.
- Без него: архивный товар останавливал бы всю копию отказом `PRODUCT_ARCHIVED`.
- Требование: [Что сделать](../issues/32-duplicate-deal-upsell.md#что-сделать)
- Риски и пробелы test-ов: товар заблокирован до конца создания, поэтому уйти в архив между проверкой и записью он не может; отдельного test-а на одновременность нет.

## 5. Окно сначала говорит, чего нет, и только потом уводит

Code: `apps/web/src/routes/deals/$dealId/deal-dialogs.tsx:177-190` · key lines: 181, 182, 188
```tsx
  const submit = async () => {
    setError(null)
    const created: { deal?: CopiedDeal } = {}
    const failure = await card.act(async () => {
      created.deal = await attempt.create(input, (_sent, key) =>
        card.api.duplicate(card.projectId, card.deal.id, key),
      )
      // Копия — новая сделка, текущая не меняется: в кэш её не кладём.
      return undefined
    })
    if (failure || !created.deal) setError(failure)
    else if (created.deal.notCopied.length > 0) setPartial(created.deal)
    else await open(created.deal.id)
  }
```
- Что делает: отправляет копию с ключом попытки. Перенесено всё — открывает новую сделку, иначе показывает список того, чего в ней нет.
- Почему здесь: пункты 3, 4 и 7 тикета. Ключ попытки (`attempt`) — тот же, что у окна «Нова угода» и допродажи.
- Без него: человек открыл бы копию и не узнал, что ответственный другой или товаров меньше. Повтор после потерянного ответа создал бы вторую сделку.
- Требование: [Что сделать](../issues/32-duplicate-deal-upsell.md#что-сделать)
- Риски и пробелы test-ов: экран проверяют test-ы на подставных ответах. Закрыли окно, не дождавшись ответа, и открыли снова — это новая попытка, вторая копия создастся: так устроены и остальные окна создания.

## 6. Что сознательно не меняли

- Миграций нет. Права ролей, скрытые группы, разделение проектов и row-level security прежние.
- Сумма допродажи и с товарами остаётся 0: сумму меняет отдельное действие «Підставити» (ADR 0003).
- Обязательные поля допродажу по-прежнему останавливают: пункт 9 тикета — только про копию.
- Проверок «такая сделка уже есть» нет.

## 7. Как проверено

- Локально тесты, lint и typecheck не запускались: по поручению они идут на GitHub.
- Тесты написаны: `duplicate.test.ts`, правки в `deals.test.ts`, `api-key.test.ts`, `actions.test.ts`, `deal-card-page.test.tsx`, `deal-changes.test.tsx`, `deal-card-api.test.ts`.
- Запуск GitHub 51644718971 временной ветки `bench/crm-deals-32-checks`, до правки прав: семь намеренных поломок пойманы, снимки сняты, тесты экрана, ключа API и отмены прошли. В тестах сделок 637 прошли, два упали — оба из-за неверных тестовых данных.
- После этого запуска исправлены данные двух тестов, право копии и допродажи (создавать и видеть исходную, а не менять её) и влит PR #514. CI этого кода, запуск 51645816875 на f4ca82a3, зелёный.
- Позже, по проверке PR: старые значения полей копируются как записаны, а допродажа из сделки с организацией в корзине создаётся без неё. Тесты на это в запуск 51645816875 не входят, их итог — в следующем CI этого PR.

## Проверить себя

1. Менеджер без «передачі угод» копирует сделку коллеги, которую видит, но менять не вправе. Кто будет ответственным в копии?
   - Ответ: сам менеджер, и ответ назовёт `owner`: назначить коллегу он не вправе. По ключу API сделка встала бы в общую очередь.
   - Строки: `apps/api/src/deals/deals.ts:983-1011`
2. У поля «Дни» выбраны два варианта, один уже в архиве. Что будет в копии?
   - Ответ: останется действующий вариант, а ответ скажет `fieldValues`. Поле целиком пропало бы, только если оно закрыто от роли или само в архиве.
   - Строки: `apps/api/src/fields/values.ts:275-301`
3. Почему скидка больше цены строки не останавливает копию, хотя новую такую строку создать нельзя?
   - Ответ: строка уже записана в исходной сделке, и копия повторяет её как есть; это говорит метка `stored`.
   - Строки: `apps/api/src/deals/lines.ts:195-228`

## 8. Что нашёл review и что осталось

> VERIFIED
>
> Проверены f4ca82a3 целиком, затем 225b1775 и ee0c2209 узко: копия не даёт больше прав, чем у человека, повтор запроса второй сделки не создаёт, старые значения полей переносятся как записаны, допродажа из сделки с организацией в корзине создаётся без неё. Тест окна допродажи исправлен: ждёт организацию и товары.
> Act on: none
> CI: прогон 51651402264 на e40117e1 — зелёный.
>
> Could not verify: удаление организации между проверкой и вставкой сделки (по коду — 404 без записи, повтор пройдёт); копия одновременно со слиянием её основного контакта
> Consider: none
> Noted: none
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, затем узкие перепроверки, scale 2026-12
> Review tokens: not measured
