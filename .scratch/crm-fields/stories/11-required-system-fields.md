# Code story — crm-fields 11: Обязательные системные поля на этапе

Kind: pr · Epic: crm-fields · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Обязательными на этапе можно было сделать только свои поля. Сумму, дату закрытия, организацию, контакт, ответственного, товары, телефон и email контакта выбрать было нельзя.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)

## 2. Правило «поле обязательно с этапа»

Code: `packages/db/migrations/0089_required_system_fields.ts:35-47` · key lines: 41, 42
```ts
    create table system_field_required_stage (
      project_id uuid not null references project (id) on delete cascade,
      pipeline_id uuid not null,
      field text not null constraint system_field_required_stage_field_values
        check (field in (${sql.join(FIELDS.map((field) => sql.lit(field)))})),
      -- Этап, с которого поле обязательно; null — только при выигрыше.
      stage_id uuid,
      primary key (pipeline_id, field),
      foreign key (project_id, pipeline_id) references pipeline (project_id, id) on delete cascade,
      foreign key (project_id, pipeline_id, stage_id)
        references stage (project_id, pipeline_id, id) on delete cascade
    )
  `.execute(db)
```
- Что делает: хранит по воронке код поля и этап, с которого оно обязательно. Пустой этап — только при выигрыше. Одно правило на поле в воронке.
- Почему здесь: прежняя таблица `field_required_stage` ссылается на описание своего поля, у системных полей его нет. Отдельная таблица согласована с управляющей сессией.
- Без него: правила пришлось бы держать в чужой таблице с пустым ключом, и её прежние ограничения перестали бы работать.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: миграция проверена вперёд и назад: прежние правила целы, таблица сделок не переписывается, проекты изолированы. На копии рабочей базы она не запускалась.

## 3. Настройка воронки

Code: `apps/api/src/pipelines/required-fields.ts:79-109` · key lines: 80, 82, 104
```ts
  const before = await loadRules(db, pipeline.id)
  if (JSON.stringify(before) !== JSON.stringify(rules)) {
    await db
      .deleteFrom('system_field_required_stage')
      .where('pipeline_id', '=', pipeline.id)
      .execute()
    if (rules.length > 0) {
      await db
        .insertInto('system_field_required_stage')
        .values(
          rules.map(({ field, stageId }) => ({
            project_id: c.get('projectId'),
            pipeline_id: pipeline.id,
            field,
            stage_id: stageId,
          })),
        )
        .execute()
    }
    await db
      .updateTable('pipeline')
      .set({ updated_at: sql`now()` })
      .where('id', '=', pipeline.id)
      .execute()
    await recordInRequest(c, {
      action: 'pipeline.updated',
      entity: { type: 'pipeline', id: pipeline.id },
      details: {
        name: pipeline.name,
        before: { requiredFields: before },
        after: { requiredFields: rules },
```
- Что делает: заменяет правила воронки целиком и пишет в журнал проекта прежние и новые. Если ничего не изменилось, не пишет ничего.
- Почему здесь: рядом с другими настройками воронки. Воронка в это время заблокирована, поэтому этап не удалят посередине.
- Без него: настройка менялась бы без следа в журнале, а это требует пункт 7 тикета.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверены права, чужой и удалённый этап, повтор поля, запись журнала и удаление этапа с правилом. Два администратора сразу: останется последняя сохранённая настройка, предупреждения нет.

## 4. Что считается заполненным

Code: `apps/api/src/deals/system-requirements.ts:91-112` · key lines: 98, 108, 110
```ts
function isFilled(
  db: Kysely<Database>,
  field: RequirableSystemField,
  deal: PlacedDeal,
): boolean | Promise<boolean> {
  switch (field) {
    case 'amount':
      return deal.amount_entered || Number(deal.amount) !== 0
    case 'expectedCloseDate':
      return deal.expected_close_date !== null
    case 'organizationId':
      return deal.organization_id !== null
    case 'primaryContactId':
      return deal.primary_contact_id !== null
    case 'ownerId':
      return deal.owner_id !== null
    case 'products':
      return hasProducts(db, deal)
    case 'contactPhone':
      return hasContactKey(db, 'contact_phone', deal.primary_contact_id)
    case 'contactEmail':
      return hasContactKey(db, 'contact_email', deal.primary_contact_id)
```
- Что делает: отвечает по каждому полю, заполнено ли оно у сделки, какой она станет после действия. Сумма 0 заполнена, если её указали явно; товары — хотя бы одна строка; телефон и email берутся у основного контакта.
- Почему здесь: это прежнее место расширения проверки этапа, поэтому пути те же, что у своих полей. Приём заявок и загрузка Pipedrive идут мимо него.
- Без него: требование можно было бы сохранить, но переход его не проверял бы.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: каждое поле проверено пустым и заполненным, пути — отдельными тестами. Прежние сделки с суммой 0 считаются незаполненными: отличить указанный ноль в них нельзя.

## 5. Кто может заполнить поле

Code: `apps/api/src/deals/system-requirements.ts:128-154` · key lines: 145, 151, 154
```ts
function isFillable(
  ctx: DealContext,
  field: RequirableSystemField,
  deal: PlacedDeal,
): boolean | Promise<boolean> {
  const { permissions } = ctx
  switch (field) {
    // Сумму и дату меняет каждый, кому доступно само действие.
    case 'amount':
    case 'expectedCloseDate':
      return true
    case 'organizationId':
      return can(permissions, 'organizations', 'view')
    case 'primaryContactId':
      return can(permissions, 'contacts', 'view')
    // Себя на сделку очереди ставит каждый, у ключа API «себя» нет (deals.ts, resolveOwner).
    case 'ownerId':
      return ctx.actorId !== null || hasStandalone(permissions, 'transfer_deals')
    // Без права видеть товары выбрать их в форме не из чего.
    case 'products':
      return can(permissions, 'deals', 'edit') && can(permissions, 'products', 'view')
    case 'contactPhone':
    case 'contactEmail':
      if (!can(permissions, 'contacts', 'edit')) return false
      return deal.primary_contact_id === null
        ? can(permissions, 'contacts', 'view')
        : contactWritable(ctx, deal.primary_contact_id)
```
- Что делает: говорит форме, показать ли поле или строку «Заповнити не можна». Телефон контакта вне охвата заполнить нельзя.
- Почему здесь: права знает сервер, и отказ называет только код поля.
- Без него: форма предлагала бы заполнить то, что сервер потом не примет, или выдавала бы, что контакт скрыт.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверены роль без права менять контакт, роль без права видеть товары, контакт вне охвата и ключ API. Скрытые группы своих полей проверяет прежний код, он не менялся.

## 6. Всё или ничего

Code: `apps/api/src/deals/deals.ts:859-868` · key lines: 863, 865, 867
```ts
async function rollbackOnRefusal<T>(
  ctx: DealContext,
  fn: () => Promise<Result<T>>,
): Promise<Result<T>> {
  await sql`savepoint deal_action`.execute(ctx.db)
  const result = await fn()
  if (!result.ok) await sql`rollback to savepoint deal_action`.execute(ctx.db)
  // И после отката: одноимённая точка внутри другой (допродажа с `fill`) иначе заслонила бы внешнюю.
  await sql`release savepoint deal_action`.execute(ctx.db)
  return result
```
- Что делает: ставит точку в транзакции. Отказ любой части возвращает базу к ней: вместе с этапом не остаётся ни телефона контакта, ни строки товара.
- Почему здесь: функция уже откатывала создание сделки. Теперь через неё идут и действия с `fill`.
- Без него: телефон записался бы в контакт, а сделка осталась бы на прежнем этапе.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: тест обрывает переход на последней части и сверяет сделку, контакт, товары, историю и события. Смена основного контакта в тот же миг (`503 RECORDS_BUSY`) тестом двух одновременных запросов не проверена.

## 7. Отметка «сумму указали»

Code: `apps/api/src/deals/deals.ts:1249-1252` · key lines: 1250, 1251
```ts
  if (input.amount !== undefined) {
    set.amount = input.amount ?? 0
    set.amount_entered = input.amount !== null
  }
```
- Что делает: число в запросе ставит отметку, даже если это 0. `null` значит «сумма не указана»: в базе 0, отметка снята. Так карточка и ячейка списка отправляют пустое поле.
- Почему здесь: через эту функцию идут и обычная правка, и заполнение при переходе.
- Без него: указанный ноль не отличался бы от пустой суммы: в базе это одно число. Первая версия отправляла стёртую сумму нулём, и сделка проходила обязательную «Суму» — это нашла проверка PR.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверены создание, правка, стирание, форма перехода, массовая правка, копия и отмена, а также что загрузка Pipedrive отметку не ставит и не снимает. Приём заявок сумму сделке не записывает. Ноль поверх нуля не оставляет строки истории, поэтому отмена такую смену отметки не возвращает.

## 8. Отмена возвращает и отметку

Code: `apps/api/src/history/key-undo/fields.ts:422-428` · key lines: 424, 426, 427
```ts
const amountEnteredBefore = (id: string, ctx: UndoContext) => sql`amount_entered = coalesce((
  select c.amount_entered from change_log c
  join history_operation o on o.id = c.operation_id and o.undone_by = ${ctx.undoId}
  where c.entity_type = 'deal' and c.entity_id = ${id} and c.field = 'amount'
  order by coalesce(c.recorded_at, c.occurred_at), c.id
  limit 1
), amount_entered)`
```
- Что делает: при отмене изменений ключа берёт отметку, какой она была до первой из отменяемых правок суммы.
- Почему здесь: сумму здесь возвращает прежний код, отметка пишется той же командой.
- Без него: сделка с возвращённой пустой суммой считалась бы заполненной.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверена отмена перехода с заполнением: вернулись этап, сумма, отметка, товар и телефон. У правок до миграции отметки в истории нет, остаётся нынешняя.

## 9. Форма ждёт ответа

Code: `apps/web/src/routes/deals/kanban-page.tsx:1422-1425` · key lines: 1423, 1424
```tsx
          onSubmit={(values, attempt) => {
            setFilling({ ...filling, busy: true, error: null })
            filling.retry({ values, attempt })
          }}
```
- Что делает: отправляет значения и переход одним запросом, а форму оставляет открытой. Отказ показывается в ней, введённое не теряется.
- Почему здесь: на канбане форма раньше закрывалась до ответа.
- Без него: после отказа сервера человек вводил бы восемь полей заново.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверены отказ с сохранением введённого и удачный повтор: на канбане, в карточке и в списке сделок, где к отказам добавлен обрыв сети.

## 10. Потерянный ответ не задваивает товары

Code: `apps/web/src/components/custom-fields/fill-attempt.ts:19-30` · key lines: 26, 30
```ts
export class AlreadyFilledError extends Error {
  constructor() {
    super('Действие выполнила прошлая попытка')
    this.name = 'AlreadyFilledError'
  }
}

export type FillAttempt = CreateAttempt<FilledValues, void>

/** Попытка формы: живёт, пока форма открыта. */
export const useFillAttempt = (): FillAttempt =>
  useCreateAttempt<FilledValues, void>(() => new AlreadyFilledError())
```
- Что делает: даёт форме один `Idempotency-Key`. Сервер по нему узнаёт повтор и возвращает прежний ответ. После отказа ключ новый.
- Почему здесь: правила уже есть у создания сделки, копии и массовых действий, форма берёт их же.
- Без него: ответ потерялся, человек нажал «Зберегти» ещё раз — и строки товаров добавились бы второй раз.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверены повтор с тем же введённым на трёх экранах, повтор с изменённым и новый ключ после отказа; на сервере — повтор ключа API и пользователя. Если прошлая попытка уже записана, а введённое изменили, форма закрывается и просит проверить сделку.

## 11. Повтору отказали с новым полем

Code: `apps/web/src/components/custom-fields/required-fields.ts:72-88` · key lines: 77, 81, 83
```ts
export function mergeMissing(
  asked: RequiredFieldsMissing,
  next: RequiredFieldsMissing,
  editable: readonly string[],
): RequiredFieldsMissing {
  const kept = asked.fields.filter((code) => editable.includes(code) || next.fields.includes(code))
  const named = asked.names.filter(
    (name) => kept.includes(name.code) && !next.names.some((item) => item.code === name.code),
  )
  const system = mergeSystemMissing(asked.system ?? [], next.system ?? [])
  return {
    fields: [...kept, ...next.fields.filter((code) => !kept.includes(code))],
    names: [...named, ...next.names],
    hiddenCount: next.hiddenCount,
    ...(system.length > 0 ? { system } : {}),
  }
}
```
- Что делает: складывает прежний список недостающего с новым. Заполненные поля остаются на местах, новые добавляются после них.
- Почему здесь: отказ ничего не записал, поэтому прежние значения нужны и следующей попытке, а в новом отказе этих полей уже нет.
- Без него: форма создавалась бы заново, и введённое пропадало бы.
- Требование: [Что сделать](../issues/11-required-system-fields.md#что-сделать)
- Риски и пробелы test-ов: проверен один экран, карточка: сумма и своё поле введены, повтор потребовал телефон и второе своё поле, ушло всё вместе. Канбан и список берут ту же форму.

## 12. Что сознательно не меняли

- Права ролей, скрытые группы полей, разделение проектов, применённые миграции.
- Контакт у сделки по-прежнему не обязателен, пока его не потребовали в настройке.
- Массовые действия не принимают `fill`: сделка с пустым полем остаётся на месте и попадает в журнал ошибок с кодами полей.
- Требование: [Что не менять](../issues/11-required-system-fields.md#что-не-менять)

## 13. Как проверено

- CI, прогон 51665781088 на `69921b56`: зелёный весь.
- Проверка PR нашла два дефекта: стёртая сумма считалась указанной, а список сделок при отказе закрывал форму с введённым. Оба исправлены, вместе с пятью мелочами; новую голову проверяет CI этого PR.
- Намеренные поломки по одной. Прогон 51664321652: 13 — указанный ноль, следующие этапы, выигрыш, права на контакт, ответственный по ключу, откат, отмена, удаление этапа, пустой телефон. Прогон 51667881251: 14 — стёртая сумма, отказ и обрыв сети в списке, растущая форма, допродажа с товарами, право видеть товары. Прогон 51668878463: те же 14 и 6 новых — ключ повтора и переезд отметки; там же зелёные lint, typecheck и 3824 теста затронутых модулей. Каждую поймал тест, который без поломки зелёный.
- Снимки `.scratch/crm-fields/evidence/11-*`: 390 и 1440 px, обе темы, данные выдуманные.
- Локально тесты, lint и typecheck не запускались: таков порядок этой работы.

## Проверить себя

1. У сделки сумма 0, на этапе сумма обязательна. Когда переход пройдёт?
   - Ответ: когда ноль указали явно — при создании, правке или в форме перехода. Сумму не вводили или стёрли — переход её потребует.
   - Строки: `apps/api/src/deals/system-requirements.ts:97-98`
2. Человек ввёл телефон и товар, а сервер отказал из-за ответственного. Что останется в базе?
   - Ответ: ничего. Отказ возвращает транзакцию к точке перед действием, форма остаётся открытой с введённым.
   - Строки: `apps/api/src/deals/deals.ts:859-868`
3. Почему ключ API не может заполнить ответственного без права передачи сделок?
   - Ответ: человек без этого права ставит только себя, а у ключа «себя» нет.
   - Строки: `apps/api/src/deals/system-requirements.ts:143-145`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Полная проверка 69921b56, повторная 52164b32: стёртая сумма снова считается неуказанной, форма обязательных полей при отказе и обрыве связи хранит введённое, повтор с тем же ключом не добавляет товары дважды; права, откат, миграция 0089 и изоляция проектов без замечаний.
> Act on: none
> CI: прогон 51673151265 на 52164b32 — зелёный.
>
> Could not verify: смена основного контакта одновременно с переходом и 409 при настоящих параллельных запросах — по коду верно; миграция 0089 на копии рабочей базы
> Consider: `system-fields-form.tsx`, `picksContact` — если коллега тем временем поставил сделке другой контакт, введённый номер уйдёт ему; `deal-sidebar.tsx`, `ValueForm` — указать 0 поверх показанного 0 можно только в форме этапа
> Noted: снимки формы сняты до правок поведения при отказе
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, затем повторная проверка, scale 2026-12
> Review tokens: 625830
