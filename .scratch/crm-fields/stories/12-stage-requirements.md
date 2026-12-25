# Code story — crm-fields 12: Обязательные поля этапа: заполнение при массовом переносе, метки, участники, поля контакта и организации

Kind: pr · Epic: crm-fields · Ticket: 12 · PR: - · Language: ru

## 1. Что было не так

Массовый перенос оставлял на месте сделки, у которых пусто обязательное системное поле нового этапа: заполнить его можно было только в каждой сделке отдельно. Метки, участников и поля контакта и организации, кроме телефона и email контакта, сделать обязательными было нельзя.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)

## 2. Правило на своём поле контакта и организации

Code: `packages/db/migrations/0095_more_required_fields.ts:44-56` · key lines: 45, 50, 55
```ts
    alter table system_field_required_stage
      add column field_id uuid,
      drop constraint system_field_required_stage_field_values,
      add constraint system_field_required_stage_field_values check (
        case
          when field_id is null then ${oneOf([...OLD_FIELDS, ...NEW_FIELDS])}
          else field = 'custom:' || field_id::text
        end
      ),
      add constraint system_field_required_stage_field_fkey
        foreign key (project_id, field_id) references field_definition (project_id, id)
        on delete cascade
  `.execute(db)
```
- Что делает: добавляет к таблице правил столбец `field_id` со ссылкой на описание поля. Системное поле хранится кодом, своё — именем `custom:<id>`. Описание поля удалили — правило удаляется вместе с ним.
- Почему здесь: тикет называет таблицу `system_field_required_stage` среди мест изменения. Ключ «воронка, поле» остаётся прежним и не пускает второе правило на то же поле.
- Без него: требование к своему полю негде было бы хранить, а после удаления поля осталось бы правило, которое не выполнить.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены путь вперёд и назад, прежние правила, чужой проект и то, что миграция не блокирует сделки, контакты и организации. На копии рабочей базы она не запускалась.

## 3. Что ответить о пустом поле

Code: `apps/api/src/deals/system-requirements.ts:356-372` · key lines: 358, 365, 369
```ts
  for (const code of required.system) {
    if (await isFilled(ctx.db, code, deal, records)) continue
    if (isHidden(ctx, code, records)) hiddenCount += 1
    else system.push({ code, fillable: await isFillable(ctx, code, deal, records) })
  }
  for (const { entity, code, nameUk, nameRu, groupId } of required.own) {
    const record = records[entity]
    if (record && customValue(record.custom, code) !== null) continue
    const access = fieldGroupAccess(ctx.permissions, { id: groupId, entity })
    if (access === 'hidden' || !recordVisible(ctx, entity, records)) {
      hiddenCount += 1
      continue
    }
    const fillable = access === 'edit' && recordWritable(ctx, entity, records)
    own.push({ entity, code, nameUk, nameRu, fillable })
  }
  return { system, records: own, hiddenCount }
```
- Что делает: делит незаполненные поля на три вида. Закрытое для роли только считается. Видимое названо, и сказано, может ли человек заполнить его сам. Своё поле в группе «только чтение» названо, но заполнить его нельзя.
- Почему здесь: это прежняя проверка требований этапа, через неё идут смена этапа, выигрыш, создание и перенос. Загрузка Pipedrive и приём заявок её не вызывают.
- Без него: отказ назвал бы поле, о котором роль знать не должна.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены роль без права смотреть контакты и организации, контакт вне охвата, чужой контакт без создателя у роли, которая меняет только свои, скрытая группа, «только чтение», контакт и организация в корзине. Число закрытых полей косвенно говорит, что они пусты: иначе требование не проверить.

## 4. Настройка не снимает то, чего роль не видит

Code: `apps/api/src/pipelines/required-fields.ts:241-248` · key lines: 241, 246, 247
```ts
  await holdRuleFields(db, pipeline.id)
  const before = await loadRules(db, pipeline.id)
  // Правила, которых роль не видит или не прислала, остаются.
  const kept = before.filter(
    (rule) =>
      !ruleVisible(permissions, rule) ||
      (rule.own !== null && (input.custom === undefined || !rule.own.live)),
  )
```
- Что делает: перед заменой правил откладывает те, которых роль не видит, те, что стоят на архивных полях, и все правила своих полей, если их список не прислан. Они сохраняются без изменений. Окончательное удаление поля, на котором стоит правило, ждёт конца запроса.
- Почему здесь: маршрут заменяет правила воронки целиком, поэтому пропущенное в запросе правило иначе удалилось бы.
- Без него: администратор с закрытой группой полей нажал бы «Зберегти» и снял требование, о котором не знает.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены закрытое поле, архивное поле, запрос без `custom`, пустой список, удаление и перестановка полей в тот же миг: взаимную блокировку сохранение повторяет. Два администратора сразу: остаётся последняя сохранённая настройка, как и раньше.

## 5. Права — раньше записей сделки

Code: `apps/api/src/deals/deals.ts:1589-1598` · key lines: 1595, 1596, 1598
```ts
  if (contact || organization) {
    const deal = UUID.test(id) ? await findDeal(ctx, id, scope) : undefined
    if (!deal || deal.deleted_at !== null) return ok({})
    // Права — раньше записей сделки: иначе по коду отказа видно, есть ли у неё контакт и организация и
    // что в них. Право изменять без права смотреть роли не дают (parseRolePermissions).
    if (
      (contact && !can(permissions, 'contacts', 'edit')) ||
      (organization && !can(permissions, 'organizations', 'edit'))
    ) {
      return refuse(403, 'PERMISSION_DENIED')
```
- Что делает: проверяет право менять контакты и организации до того, как посмотреть, есть ли они у сделки. Ответ один: `403 PERMISSION_DENIED`.
- Почему здесь: поля контакта и организации пишутся до блокировки сделки, и это первое место, где о записях сделки можно что-то узнать.
- Без него: роль без права получала бы `400` у сделки без контакта и `403` у сделки с контактом. Так было и нашлось тестом.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены запись есть, записи нет, поле пусто или заполнено, значение годится или нет. Роль, которая меняет только свои контакты, по-прежнему отличит сделку без контакта от сделки с чужим; id контакта ей и так отдаёт ответ о сделке.

## 6. Всё или ничего

Code: `apps/api/src/deals/deals.ts:1555-1560` · key lines: 1560
```ts
const filling = <T>(
  ctx: DealContext,
  fill: DealFill | undefined,
  act: () => Promise<Result<T>>,
): Promise<Result<T>> =>
  fill === undefined ? act() : retryBusy(ctx.db, () => rollbackOnRefusal(ctx, act))
```
- Что делает: выполняет действие с `fill` так, что отказ любой части возвращает базу к состоянию до него. Если запись занята, действие повторяется.
- Почему здесь: функция работает с тикета 11; здесь через неё пошли метки, участники, поля контакта и организации.
- Без него: должность записалась бы контакту, а сделка осталась бы на прежнем этапе.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: тест обрывает переход и сверяет метки, участников, контакт и организацию. Смена контакта или организации сделки в тот же миг даёт `503 RECORDS_BUSY`; двумя одновременными запросами это не проверено.

## 7. Массовый перенос: проверка до запуска

Code: `apps/api/src/deals/bulk-change.ts:213-226` · key lines: 220, 224, 226
```ts
async function fillProblem(
  input: Omit<BulkInput, 'filter' | 'params'>,
  { fields: { organizationId }, labels = [] }: DealFill,
): Promise<BulkProblem | null> {
  if (
    organizationId != null &&
    !(
      can(input.permissions, 'organizations', 'view') &&
      (await organizationExists(input, organizationId))
    )
  ) {
    return problemOf('ORGANIZATION_NOT_FOUND')
  }
  return problemFrom(await lockLabels(input, labels))
```
- Что делает: до запуска проверяет организацию и метки. Организация, которой нет, и организация у роли без права их смотреть дают один ответ.
- Почему здесь: значение одно на все сделки, поэтому неверное видно сразу. Ответственный проверяется на каждой сделке: себя на сделку общей очереди можно поставить и без «передачи сделок».
- Без него: операция из 10 тыс. сделок закончилась бы 10 тыс. одинаковых ошибок.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены организация, которой нет, роль без права, метка, которой нет, и поля, которых массовый перенос не принимает. Организация удалена уже после запуска — ошибка попадёт в журнал по сделкам; отдельного теста на это нет.

## 8. Массовый перенос: только пустое

Code: `apps/api/src/deals/bulk-change.ts:239-256` · key lines: 243, 244, 254, 256
```ts
  const { amount, currency, expectedCloseDate, organizationId, ownerId } = fields
  const sum =
    amount != null &&
    currency &&
    !hasAmount(row) &&
    !(await hasDealRow(ctx.db, 'deal_product', row.id))
      ? { amount, currency }
      : {}
  const labelled =
    labels.length > 0 && ((await dealLabelIds(ctx.db, [row.id])).get(row.id) ?? []).length > 0
  return {
    fields: {
      ...sum,
      ...(expectedCloseDate && row.expected_close_date === null ? { expectedCloseDate } : {}),
      ...(organizationId && row.organization_id === null ? { organizationId } : {}),
      ...(ownerId && row.owner_id === null ? { ownerId } : {}),
    },
    labels: labelled ? [] : labels,
```
- Что делает: для каждой сделки отбирает из введённого только то, чего у неё нет. Указанный ноль — заполненная сумма. Сделке со строками товаров сумма и валюта не пишутся. Метки получает сделка без единой метки.
- Почему здесь: строка сделки в этот момент уже прочитана для изменения, а `moveDeals` назван в тикете.
- Без него: перенос заменил бы сумму и ответственного у сделок, где они уже есть. А товар за 100 EUR после смены валюты сделки стал бы товаром за 100 UAH: это нашла проверка PR.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены каждое из пяти значений, сделка с товарами в той же и в другой валюте, повтор порции, сделка без значения и отмена. Массовый ноль поверх нуля ставит только отметку «сумму указали», отмена её не возвращает.

## 9. Отмена возвращает сделку в очередь

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:151-165` · key lines: 156, 160, 162
```ts
async function tookFromQueue(
  trx: Transaction<Database>,
  deal: DealRow,
  { undoId, actorId }: UndoContext,
): Promise<boolean> {
  if (deal.owner_id !== actorId) return false
  const { rows } = await sql`
    select from change_log c
    join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
      and o.undone_by = ${undoId} and o.actor_id = ${actorId}
    where c.entity_type = 'deal' and c.entity_id = ${deal.id} and c.field = 'ownerId'
      and c.before = 'null'::jsonb
    limit 1
  `.execute(trx)
  return rows.length > 0
```
- Что делает: узнаёт, взял ли человек сделку из общей очереди себе тем самым массовым переносом, который отменяет.
- Почему здесь: обычный возврат ответственного требует «передачи сделок», а взять сделку из очереди можно без неё.
- Без него: человек мог бы запустить перенос, но не смог бы его отменить.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены отмена своего переноса и случай, когда поставили другого, а право потом забрали: такую сделку отмена не меняет.

## 10. Окно переноса не теряет введённое молча

Code: `apps/web/src/routes/deals/list/move-fill.tsx:121-140` · key lines: 124, 135, 140
```tsx
    if (asked.has('amount') && sum !== '') {
      if (DEAL_AMOUNT_INPUT.test(sum)) {
        fill.amount = Number(sum.replace(',', '.'))
        fill.currency = currency
      } else wrong.amount = tDeals('newDeal.amountInvalid')
    }
    if (asked.has('expectedCloseDate')) {
      const problem = dateProblem('date', closeDate)
      if (problem !== null) wrong.expectedCloseDate = problem
      else if (closeDate !== '') fill.expectedCloseDate = closeDate
    }
    if (asked.has('organizationId')) {
      if (organization) fill.organizationId = organization.id
      // Название набрали, а из списка не выбрали: молча не теряем.
      else if (organizationText.trim() !== '') wrong.organizationId = tFields('fill.choose')
    }
    if (asked.has('ownerId') && ownerId !== '') fill.ownerId = ownerId
    if (asked.has('labels') && labelIds.length > 0) fill.labels = labelIds
    setErrors(wrong)
    return Object.keys(wrong).length > 0 ? null : fill
```
- Что делает: собирает введённое. Пустое поле пропускается, неверная сумма или дата останавливает запуск с ошибкой у поля. Название организации набрали, но не выбрали из списка — тоже ошибка.
- Почему здесь: тикет разрешает не заполнять поле, поэтому пустое и неверное надо различать до запуска.
- Без него: сделки остались бы на месте из-за опечатки, а человек узнал бы об этом из журнала ошибок.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверены неверная сумма, невыбранная организация, пустые поля и роль без «передачи сделок».

## 11. Окно одной сделки спрашивает только недостающее

Code: `apps/web/src/components/custom-fields/record-fields-form.tsx:105-110` · key lines: 106, 109, 110
```tsx
  const waiting = needed && picked != null && chosen.data === undefined
  const ready = needed && picked !== null && !waiting
  const record = picked == null ? undefined : chosen.data
  const values = customOf(record ?? {})
  const asked = ready ? codes.filter((code) => isEmptyFieldValue(record?.[NAMES[code]])) : []
  const ownAsked = ready ? own.filter((field) => isEmptyFieldValue(values[field.code])) : []
```
- Что делает: если контакт или организацию выбирают в этом же окне, сначала читает выбранную запись, а потом показывает только те поля, которых у неё нет.
- Почему здесь: сервер знает лишь то, что у сделки нет записи, и называет все её обязательные поля. Что есть у выбранной, видно только после выбора.
- Без него: окно просило бы ввести уже известную должность и заменяло бы её введённой.
- Требование: [Что сделать](../issues/12-stage-requirements.md#что-сделать)
- Риски и пробелы test-ов: проверено, что без выбранного контакта окно не отправит данные, а у выбранного спросит только пустое. Неудачное чтение выбранной записи и кнопка «Повторити» тестом не покрыты.

## 12. Что сознательно не меняли

- Без новых требований перенос, выигрыш, заявки и API работают как раньше; загрузка и синхронизация Pipedrive требований не проверяют.
- Восемь полей тикета 11 роль видит по названию, как и раньше. Только числом — новые требования.
- Массовые смена этапа и выигрыш требования проверяют, но заполнять не умеют.
- Права ролей, разделение проектов и применённые миграции.
- Требование: [Что не менять](../issues/12-stage-requirements.md#что-не-менять)

## 13. Как проверено

- Прогон 51774377615, код тикета `527d402a`: зелёный — форматирование, lint, typecheck, весь набор тестов и намеренные поломки, 106 из 106.
- Прогон 51770822684, до проверки PR, код `bbeb2af3`: зелёный весь — форматирование, lint, typecheck, весь набор тестов, 94 намеренные поломки и снимки.
- После 51770822684 проверка PR нашла смену валюты у сделок с товарами и организацию в корзине. Прогон 51772961468 с исправлениями красный из-за одного неверного теста: он ждал отмены одиночной правки, которой в системе нет. Остальные тесты, снимки и короткий замер в нём зелёные.
- Вторая проверка нашла, что роли, которая меняет только свои контакты, окно предлагало заполнить чужой контакт без создателя. Исправлено, проверено прогоном 51774377615.
- Замер, прогон 51766548622: перенос 10 тыс. сделок без требований — 35 486 мс до и 37 136 мс после (+4,6 %), с прежними требованиями — 35 266 и 37 440 мс (+6,2 %). Управляющая сессия прибавку приняла.
- Снимки `.scratch/crm-fields/evidence/12-*`: 390 и 1440 px, обе темы, данные выдуманные; прогон 51772961468.
- Локально тесты, lint и typecheck не запускались: таков порядок этой работы.

## Проверить себя

1. Массово переносят сделки и вводят сумму 500 UAH. У первой сделки ноль указан явно, у второй суммы нет, у третьей суммы нет, но есть товар за 100 EUR. Что получит каждая?
   - Ответ: первая останется с нулём: это заполненная сумма. Вторая получит 500 UAH. Третьей сумма не запишется, иначе цена товара молча стала бы 100 UAH; если сумма обязательна, сделка останется на месте.
   - Строки: `apps/api/src/deals/bulk-change.ts:239-256`
2. Почему право менять контакт проверяется раньше, чем есть ли у сделки контакт?
   - Ответ: иначе код отказа говорил бы роли без права, есть ли у сделки контакт.
   - Строки: `apps/api/src/deals/deals.ts:1589-1598`
3. Роль не видит группу полей и сохраняет настройку воронки. Что станет с требованием на поле этой группы?
   - Ответ: останется. Сохранение откладывает правила, которых роль не видит; ответ сообщает только их число и этап.
   - Строки: `apps/api/src/pipelines/required-fields.ts:241-248`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: ответ API журнала действий содержит коды системных полей, закрытых для роли (нужно право «настройки проекта», данных клиентов там нет; экран показывает число).
> Noted: заполнение полей удлиняет массовый перенос примерно на 42 %, обычный перенос — на 5–6 %, принято; одновременная смена контакта сделки и переход двумя запросами тестом не проверены; русских снимков в репозитории нет.
> Dismissed: утечка закрытых полей через отказ, журнал ошибок и настройку; запись в чужой контакт; перезапись заполненного; ошибки миграции 0095.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 875019
