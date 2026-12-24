# Code story — crm-intake 16: Источник заявок: поля сделки из заявки, воронка и этап

Kind: pr · Epic: crm-intake · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

Источник всегда создавал сделку на первом этапе одной воронки, и поменять это было нельзя. Город, курс и ответы формы оставались внутри заявки, в поля сделки менеджер переносил их руками.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)

## 2. База: этап источника и соответствия

Code: `packages/db/migrations/0081_intake_source_settings.ts:23-70` · key lines: 27, 31, 46, 56, 67
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table intake_source
      add column stage_id uuid,
      add constraint intake_source_stage_fkey foreign key (project_id, pipeline_id, stage_id)
        references stage (project_id, pipeline_id, id)
  `.execute(db)
  await sql`grant select (stage_id) on intake_source to alpi_app`.execute(db)
  await sql`grant update (name, pipeline_id, stage_id) on intake_source to alpi_app`.execute(db)

  await sql`
    create table intake_source_field (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      intake_source_id uuid not null,
      position integer not null,
      key text not null check (btrim(key) <> '' and char_length(key) <= 200),
      field_id uuid,
      field_type text not null,
      created_at timestamptz not null default now(),
      foreign key (project_id, intake_source_id) references intake_source (project_id, id)
        on delete cascade,
      foreign key (project_id, field_id) references field_definition (project_id, id)
        on delete set null (field_id)
    )
  `.execute(db)
  await sql`
    create index intake_source_field_source_idx
      on intake_source_field (project_id, intake_source_id, position)
  `.execute(db)
  await sql`
    create index intake_source_field_field_idx on intake_source_field (project_id, field_id)
  `.execute(db)
  await sql`alter table intake_source_field enable row level security`.execute(db)
  await sql`
    create policy project_isolation on intake_source_field
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select, insert, delete on intake_source_field to alpi_app`.execute(db)
  await sql`grant update (position) on intake_source_field to alpi_app`.execute(db)

  await sql`
    alter table inbound_request
      add column field_issues jsonb not null default '[]'
        check (jsonb_typeof(field_issues) = 'array')
  `.execute(db)
}
```
- Что делает: у источника появляется этап; составной внешний ключ не даёт поставить этап другой воронки или другого проекта. Роль приложения теперь может менять название, воронку и этап. Соответствия лежат в отдельной таблице с разделением по проектам. В строке журнала входящих — причины, без значений и названий полей.
- Почему здесь: тикет требует, чтобы принадлежность этапа воронке проверяла база. Прежние миграции не меняются.
- Без него: этап другой воронки прошёл бы, если его проверку в коде обойдёт другой запрос. Соответствия одного проекта были бы видны другому.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: миграция проверена вперёд, назад и ещё раз вперёд. Откат убирает этап и соответствия без вопроса; значения в сделках остаются. Миграция стоит сразу за 0080. Тест отката 0010 сначала откатывает её: соответствия ссылаются на поля.

## 3. Когда соответствие не работает

Code: `apps/api/src/intake/deal-fields.ts:59-64` · key lines: 60, 61, 63
```ts
export function mappingProblem(field: FieldState): IntakeFieldProblem | null {
  if (field.code === null) return 'field_deleted'
  if (field.archived_at !== null || field.purge_requested_at !== null) return 'field_archived'
  if (field.converting_to !== null) return 'field_converting'
  return field.type === field.field_type ? null : 'field_type_changed'
}
```
- Что делает: отвечает, почему поле соответствия сейчас нельзя заполнить: удалено, в архиве, меняет тип или уже другого типа, чем при настройке.
- Почему здесь: одно правило для приёма и для экрана: экран показывает неработающим ровно то, что приём пропустит. Файл новый; приведение значений вынесено из `process.ts`.
- Без него: поле, которому сменили тип с текста на число, продолжало бы принимать значения по старой настройке.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: поле вернули из архива — соответствие снова работает само. После смены типа его выбирают заново: это решение исполнителя.

## 4. Значения заявки — в поля сделки

Code: `apps/api/src/intake/deal-fields.ts:318-363` · key lines: 321, 327, 340, 346, 347, 360
```ts
  const candidates: { key: string; fieldId: string | null; code: string; input: CustomValues }[] =
    []
  for (const { key, field_id: fieldId, code, type, value, ...field } of sent) {
    const problem = mappingProblem({ code, type, ...field })
    if (problem !== null || code === null) {
      issues.push({ key, fieldId, reason: problem ?? 'field_deleted' })
      continue
    }
    // Заполненное поле открытой сделки остаётся: новое значение видно в самой заявке.
    if (filled[code] !== undefined && filled[code] !== null) continue
    const input =
      type === 'user'
        ? await userOf(trx, value)
        : fieldInput(type as FieldType, value, {
            options: optionIds.get(fieldId ?? '') ?? new Map(),
            timezone,
          })
    candidates.push({ key, fieldId, code, input: { [code]: input } })
  }

  // Правила читаются с блокировкой описаний: поле, которое успели архивировать после выборки выше,
  // отказывает здесь.
  const rules = await loadCustomRules(
    { db: trx, permissions: fullPermissions() },
    'deal',
    candidates.map((c) => c.input),
  )
  for (const { key, fieldId, code, input } of candidates) {
    if (Object.hasOwn(write.set, code)) continue
    const checked = checkCustom(rules, filled, input)
    if (checked.ok) {
      Object.assign(write.set, checked.value.set)
      write.changes.push(...checked.value.changes)
      write.firstValueFieldIds.push(...checked.value.firstValueFieldIds)
      continue
    }
    const reason: IntakeFieldIssueReason =
      checked.code === 'CUSTOM_FIELD_INVALID'
        ? (checked.details?.reason as FieldValueProblem)
        : checked.code === 'CUSTOM_FIELD_CONVERTING'
          ? 'field_converting'
          : 'field_archived'
    issues.push({ key, fieldId, reason })
  }
  return { write, issues }
}
```
- Что делает: для каждого ключа, который есть в заявке, приводит значение к типу поля и отдаёт его той же проверке, что у создания сделки. Подошло — в запись, нет — в список причин. Заполненное поле сделки пропускается. Два ключа на одно поле — берётся первый подошедший.
- Почему здесь: поручение запрещает вторую копию правил, поэтому годность значения решает `checkCustom` из `apps/api/src/fields/values.ts`. Здесь только приведение вида.
- Без него: правила приёма и правила карточки сделки разошлись бы. Без пропуска заполненных полей заявка затирала бы то, что внёс менеджер.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: права ролей здесь не проверяются: пишет источник, а не человек. Угадываний нет: деньги без валюты, «1,500» и «1.500 EUR» остаются причиной в журнале.

## 5. Сделка заявки

Code: `apps/api/src/intake/process.ts:394-437` · key lines: 405, 410, 411, 413, 419, 423
```ts
async function resolveDeal(
  author: ChangeAuthor,
  source: IntakeSource,
  contact: ContactRow,
  reg: ParsedRegistration,
  warnings: RegistrationWarning[],
): Promise<
  | { ok: true; id: string; created: boolean; fieldIssues: StoredFieldIssue[] }
  | Extract<ProcessResult, { ok: false }>
> {
  const trx = author.db
  const settings = await sourceSettings(trx, source)
  const open =
    settings.deal_mode === 'new_deal'
      ? undefined
      : await lockOpenDeal(trx, contact.id, settings.pipeline_id)
  const fields = await prepareDealFields(trx, source, reg, open?.custom ?? {})
  if (fields.issues.length > 0) warnings.push('DEAL_FIELDS_SKIPPED')
  if (open) {
    if (changesCustom(fields.write)) {
      await trx
        .updateTable('deal')
        .set({ custom: customUpdate(fields.write), updated_at: sql`now()` })
        .where('id', '=', open.id)
        .execute()
      await finishCustom(author, { type: 'deal', id: open.id }, fields.write, { history: true })
    }
    return { ok: true, id: open.id, created: false, fieldIssues: fields.issues }
  }
  const place = await newDealPlacement(trx, settings, warnings)
  if (!place.ok) return place
  const title = await dealTitle(trx, source, contact, reg.text)
  const ownerId = reg.ownerEmail === null ? null : await memberByEmail(trx, reg.ownerEmail)
  const { id } = await insertDealRow(author, {
    title,
    placement: place.value,
    contactId: contact.id,
    ownerId,
    custom: customInsert(fields.write),
  })
  if (reg.ownerGiven && ownerId === null) warnings.push('OWNER_NOT_FOUND')
  await finishNewDeal(author, id, fields.write)
  return { ok: true, id, created: true, fieldIssues: fields.issues }
}
```
- Что делает: читает настройку источника в этой же транзакции и готовит значения. Открытой сделке дописывает пустые поля и историю с автором-источником; если дописать нечего, сделка не трогается. Новую ставит на выбранный этап.
- Почему здесь: функция уже решала, в какую сделку идёт заявка; файл назван в тикете. Настройка читается здесь, потому что «провести заново» ключа не проверяет, а воронку могли сменить после проверки ключа. Сам источник запроса воронку больше не несёт.
- Без него: заявка ушла бы в прежнюю воронку, если настройку сменили в этот момент. У открытой сделки каждая заявка сдвигала бы время изменения.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: обязательные поля этапа не проверяются, так велит тикет. У новой сделки отдельной истории значений нет, как и при создании через API.

## 6. Этап удалён — первый

Code: `apps/api/src/intake/process.ts:371-387` · key lines: 378, 380, 385
```ts
async function newDealPlacement(
  trx: Kysely<Database>,
  settings: { pipeline_id: string; stage_id: string | null },
  warnings: RegistrationWarning[],
): Promise<{ ok: true; value: Placement } | Extract<ProcessResult, { ok: false }>> {
  const { pipeline_id: pipelineId, stage_id: stageId } = settings
  let place = await placement({ db: trx }, pipelineId, stageId ?? undefined)
  if (!place.ok && place.code === 'STAGE_NOT_FOUND') {
    place = await placement({ db: trx }, pipelineId, undefined)
    warnings.push('STAGE_DELETED')
  }
  if (place.ok) return place
  // Воронку источника удалить нельзя (внешний ключ): остаются архив и «нет этапов».
  const code =
    place.code === 'PIPELINE_HAS_NO_STAGES' ? 'PIPELINE_HAS_NO_STAGES' : 'PIPELINE_ARCHIVED'
  return { ok: false, status: 422, code }
}
```
- Что делает: пробует выбранный этап. Он удалён — берёт первый этап воронки и ставит предупреждение. Воронка в архиве или без этапов — прежний отказ 422.
- Почему здесь: общая функция `placement` из `apps/api/src/deals/deals.ts` уже отличает «этапа нет» от «воронка в архиве», менять её не понадобилось.
- Без него: удаление этапа в настройках воронки остановило бы приём заявок.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: предупреждение видно в журнале входящих и в ответе приёма, отдельного сообщения администратору нет.

## 7. Скрытое поле не называется

Code: `apps/api/src/intake/field-view.ts:53-76` · key lines: 71, 72, 73
```ts
export async function fieldIssuesFor(
  { db, permissions }: FieldViewer,
  rows: readonly (readonly StoredFieldIssue[])[],
): Promise<IntakeFieldIssue[][]> {
  const ids = [...new Set(rows.flat().flatMap((issue) => issue.fieldId ?? []))]
  const fields =
    ids.length === 0
      ? []
      : await db
          .selectFrom('field_definition')
          .select(['id', 'group_id', 'name_uk', 'name_ru', 'type'])
          .where('id', 'in', ids)
          .execute()
  const byId = new Map(fields.map((field) => [field.id, field]))
  return rows.map((issues) =>
    issues.map(({ key, fieldId, reason }) => {
      const field = fieldId === null ? undefined : byId.get(fieldId)
      // Поля больше нет: в какой группе оно было, не узнать, поэтому прежняя причина не отдаётся.
      if (!field) return { key, field: null, reason: 'field_deleted' }
      const ref = fieldRef(permissions, field)
      return { key, field: ref, reason: ref && reason }
    }),
  )
}
```
- Что делает: готовит причины журнала для роли, которая его открыла. Группа поля от неё скрыта — отдаётся только ключ заявки, без названия и без причины.
- Почему здесь: тикет запрещает раскрывать скрытое поле в журнале. Причина тоже скрыта: «такого варианта нет» выдала бы, что это за поле.
- Без него: менеджер с правом смотреть интеграции увидел бы названия полей из скрытой группы.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: сырое тело заявки в журнале по-прежнему видно по праву «інтеграції: дивитися»; так было и раньше.

## 8. Какие поля можно выбрать

Code: `apps/api/src/intake/sources.ts:365-400` · key lines: 373, 385, 391, 393, 399
```ts
async function checkFields(
  c: Ctx,
  before: readonly IntakeSourceField[],
  input: readonly IntakeSourceFieldInput[],
): Promise<Result<Map<string, string>>> {
  const db = c.get('db')
  const permissions = permissionsOf(c)
  const kept = input.flatMap((item) => ('id' in item ? [item.id] : []))
  if (new Set(kept).size !== kept.length || !kept.every((id) => before.some((f) => f.id === id))) {
    return invalid('fields')
  }
  const fieldIds = input.flatMap((item) => ('id' in item ? [] : [item.fieldId]))
  const fields =
    fieldIds.length === 0
      ? []
      : await db
          .selectFrom('field_definition')
          .select(['id', 'type', 'group_id'])
          .where('id', 'in', fieldIds)
          .where('entity', '=', 'deal')
          .where('archived_at', 'is', null)
          .where('purge_requested_at', 'is', null)
          .execute()
  const types = new Map<string, string>()
  for (const field of fields) {
    const group = { id: field.group_id, entity: 'deal' } as const
    if (!seesDealFields(permissions) || !groupVisible(permissions, group)) continue
    // Поле, которое роль сама менять не может, через источник заполнять нельзя тоже.
    if (!can(permissions, 'deals', 'edit') || fieldGroupAccess(permissions, group) !== 'edit') {
      return refuse(403, 'PERMISSION_DENIED')
    }
    types.set(field.id, field.type)
  }
  const unknown = fieldIds.find((id) => !types.has(id))
  return unknown === undefined ? ok(types) : refuse(422, 'FIELD_NOT_FOUND', { fieldId: unknown })
}
```
- Что делает: проверяет новый список до записи. Прежние соответствия приходят по id и остаются как есть, новые — только с действующим полем сделки, которое роль видит и сама может менять.
- Почему здесь: настройкой управляет `sources.ts`, он назван в тикете. Проверка стоит до записи, чтобы отказ не оставил половину настройки.
- Без него: через источник можно было бы писать в поля, куда самому писать нельзя, или по ответу узнать о скрытом поле: оно отвечает так же, как несуществующее.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: двое правят соответствия сразу — второй получает 409 (`updateSource`), правка первого цела. Название и воронку двое всё ещё могут перезаписать друг другу.

## 9. Окно «Поля угоди»

Code: `apps/web/src/routes/settings/intake-sources/source-dialogs.tsx:322-337` · key lines: 323, 326, 332, 334, 335
```tsx
  const edit = (uid: number, change: Partial<Pick<Row, 'key' | 'fieldId'>>) =>
    setRows(rows.map((row) => (row.uid === uid ? { ...row, saved: null, ...change } : row)))
  const input = (): IntakeSourceUpdateInput | null => {
    if (rows.some((row) => !row.saved && (row.key.trim() === '' || row.fieldId === ''))) {
      setMissing(true)
      return null
    }
    const same =
      rows.length === source.fields.length &&
      rows.every((row, i) => row.saved !== null && row.saved.id === source.fields[i]?.id)
    if (same) return {}
    return {
      fieldsBefore: source.fields.map((field) => field.id),
      fields: rows.map(({ saved, key, fieldId }) => (saved ? { id: saved.id } : { key, fieldId })),
    }
  }
```
- Что делает: нетронутая строка уходит в API по id, изменённая — ключом и полем. Вместе со списком уходят прежние id: в базе уже другие — сервер откажет. Ничего не изменили — запроса нет.
- Почему здесь: экран источников назван в тикете. Нетронутая строка может вести в скрытое или сломанное поле, id которого экран не знает.
- Без него: сохранение одной строки стирало бы соответствия, поле которых роль не видит.
- Требование: [Что сделать](../issues/16-source-settings.md#что-сделать)
- Риски и пробелы test-ов: подсказка ключей — обычный список браузера; на снимках он закрыт. Вид проверен снимками на настоящем сервере.

## 10. Что сознательно не меняли

Поиск клиента, режим «в открытую сделку» или «всегда новая», предел запросов, ключ источника и защита по `event_id` прежние. `apps/api/src/deals/deals.ts` не менялся. Прежние заявки по новой настройке не разносятся. Повторная заявка с уведомлением и просмотры вебинара — тикет crm-intake/17, кода под него нет. Создание источника прежнее: этап и поля задаются сразу после.

## 11. Как проверено

- `gate fast` — код выхода 0.
- Тесты затронутых модулей API, базы, общего пакета и клиента — код выхода 0. Новые файлы — `apps/api/src/intake/source-settings.test.ts` и `packages/db/src/intake-source-settings.test.ts`.
- Тесты написаны после кода. Что они ловят, проверено порчей: двадцать пять правил испорчены по очереди. Сразу падали двадцать один раз; для трёх (архивное поле в новом соответствии, сброс этапа при смене воронки и поле со сменившимся типом на экране) тесты дописаны, теперь падают и они. Четвёртое, прежняя воронка из ключа, убрано из кода. По проверке PR испорчены ещё девять правил, все пойманы.
- Снимки `16-*.png`: карточка источника, настройка, соответствия и журнал с предупреждениями, 390 и 1440 px, светлая тема на украинском, тёмная на русском. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e, их запускает CI; копия настоящих данных; скорость подсказки ключей на большом журнале.

## Проверить себя

1. В открытой сделке город уже заполнен, а в новой заявке он другой. Что будет в сделке и узнает ли об этом источник?
   - Ответ: в сделке останется прежний город, предупреждения нет. Новое значение видно в самой заявке.
   - Строки: `apps/api/src/intake/deal-fields.ts:318-363`
2. Этап источника удалили, а воронку отправили в архив. Чем закончится заявка нового клиента?
   - Ответ: отказом 422, как и раньше. Первый этап вместо удалённого берётся только в действующей воронке.
   - Строки: `apps/api/src/intake/process.ts:371-387`
3. Менеджеру видна запись журнала с ключом, но без названия поля и причины. Почему причина скрыта вместе с названием?
   - Ответ: поле в группе, которую его роль не видит, а причина вроде «такого варианта нет» выдала бы, что это за поле.
   - Строки: `apps/api/src/intake/field-view.ts:53-76`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка головы 41fef9a3 после доработки: все находки прошлого круга исправлены. Последний коммит с правом «сделки: изменять» проверен отдельно.
>
> Act on: none
> CI: прогон 51542016017 на e9248589 — зелёный.
>
> Could not verify: скорость подсказки ключей на большом журнале входящих
> Consider: none
> Noted: тест на смену воронки не ловит порчу «воронка запомнена при первой заявке источника» (`source-settings.test.ts:286`); отбор по каналу в подсказке ключей — вне индекса (`sources.ts`)
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 306508
