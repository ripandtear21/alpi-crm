# Code story — crm-history 16: Отмена изменений ключа возвращает телефоны, email, свои поля, дату закрытия и организацию

Kind: pr · Epic: crm-history · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

После тикета 15 отмена изменений ключа API возвращала название, сумму и имена. Телефоны, email, свои поля, дата закрытия, организация сделки и поля организации оставались такими, какими их записал ключ. У этапа, ответственного, архива и текста заметки отмена затирала правку человека, сделанную между двумя изменениями ключа.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)

## 2. Движок: конфликт — только другое значение

Code: `apps/api/src/history/undo/engine.ts:613-630` · key lines: 616, 624, 626, 627
```ts
  const later = await sql<ConflictRow>`
    with ${touched}, foreign_last as (
      select distinct on (entity_id, field) *
      from line where not own
      order by entity_id, field, recorded desc, id desc
    )
    select distinct on (l.entity_id, l.name) l.id, l.entity_id, l.name as field,
      l.recorded as occurred_at, l.actor_id, l.actor_api_key_id, l.actor_intake_source_id,
      l.after_last
    from foreign_last l
    join base b on b.entity_id = l.entity_id and b.field = l.field
    where l.after_last or b.before is null or case
      when l.field = any(${[...STATE_FIELDS]}::text[])
        then (l.after = 'null'::jsonb) is distinct from (b.before = 'null'::jsonb)
      else l.after is distinct from b.before
    end
    order by l.entity_id, l.name, l.recorded desc, l.id desc
  `.execute(trx)
```
- Что делает: ищет правку, которую отмена затёрла бы. Это последняя чужая строка истории после последнего изменения ключа или между его изменениями, но с другим значением, чем было до ключа. У корзины и архива сравнивается состояние, а не время.
- Почему здесь: пункт 10 тикета требует одного правила для всех полей. После проверки PR правило уточнено: человек вернул прежнее значение — это не конфликт.
- Без него: ключ удалил заметку, человек вернул, ключ удалил снова — заметка осталась бы в корзине и через 30 дней стёрлась. А другое значение человека отмена затёрла бы.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: запись, которая была в корзине ещё до ключа, отмена по-прежнему не трогает целиком. Правка человека в тесте заметки записана строкой истории: чужую заметку по сессии не правят.

## 3. Телефоны и email: номер не забирают, если прежний его не получит

Code: `apps/api/src/history/key-undo/contact-keys.ts:311-339` · key lines: 314, 325, 329, 336
```ts
    for (;;) {
      const blocked: [id: string, field: KeyField | null, detail: string][] = []
      for (const [id, { plan, back }] of drafts) {
        const phoneTaken = [...(back.get('phones') ?? [])].some((key) => {
          const slot = slotOf('phones', key)
          // Один номер вернулся бы двоим (дубль был до ключа) — получает первый по id.
          return (
            others(id, holders, slot).length > 0 ||
            others(id, wanted, slot).some((other) => other < id)
          )
        })
        if (phoneTaken) blocked.push([id, 'phones', 'PHONE_TAKEN'])
        const leaves = plan.action.kind === 'trash' ? KEY_FIELDS : [...back.keys()]
        for (const field of leaves) {
          const lost = (received.get(id) ?? []).filter(
            (slot) =>
              slot.startsWith(`${field}:`) &&
              !keeps(id, slot) &&
              others(id, holders, slot).length + others(id, wanted, slot).length === 0,
          )
          if (lost.length === 0) continue
          for (const slot of lost) for (const giver of taken.get(slot) ?? []) notReturned.add(giver)
          blocked.push([
            id,
            plan.action.kind === 'trash' ? null : field,
            'CONTACT_KEY_NOT_RETURNED',
          ])
        }
      }
```
- Что делает: по кругу проверяет планы контактов. Телефон занят тем, кто его не отдаст, — отказ прежнему контакту. Номер, который ключ перенёс, после отмены не остался бы ни у кого — отказ новому: номер остаётся у него. Круги идут, пока отказы появляются.
- Почему здесь: проверка PR показала, что номер мог пропасть у обоих контактов. Предпросмотр и отмена зовут одну функцию, поэтому причина у обоих контактов видна и там, и там.
- Без него: ключ перенёс номер, человек потом правил прежний контакт — отмена забрала бы номер у нового и никому не вернула.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: у окончательно удалённого контакта нет истории, и номер, забранный у него, считается добавленным ключом. Телефоны, которые ключ поменял местами, правят вручную. «Нет прав» только у одного контакта пары не проверено: отменяет администратор.

## 4. Группа контактов — в одной точке сохранения

Code: `apps/api/src/history/undo/units.ts:96-119` · key lines: 107, 108, 115, 117
```ts
export async function executeUnit(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
): Promise<void> {
  let plans = await planRecords(trx, registry, ctx, operationIds, refs, { lock: true })
  // Каждый проход, кроме последнего, добавляет одну запись с отказом: цикл конечен.
  for (;;) {
    const settled = await settlePlans(trx, registry, operationIds, plans)
    await sql`savepoint undo_unit`.execute(trx)
    const failed = await runPlans(trx, registry, ctx, settled)
    if (failed === null) {
      await sql`release savepoint undo_unit`.execute(trx)
      const items = settled.flatMap((plan) => plan.items)
      await writeItems(trx, ctx.projectId, ctx.undoId, items)
      return
    }
    await sql`rollback to savepoint undo_unit`.execute(trx)
    await sql`release savepoint undo_unit`.execute(trx)
    plans = plans.map((plan) => (recordKey(plan.ref) === recordKey(failed.ref) ? failed : plan))
  }
}
```
- Что делает: считает и выполняет связанные контакты вместе. Один получил отказ, в том числе от базы, — сделанное в группе отменяется, и группа считается заново уже с этим отказом.
- Почему здесь: отказ базы заранее не виден, а порция могла кончиться между двумя контактами. Причина отдельного файла не записана.
- Без него: номер уже забрали у нового контакта, прежний получил отказ базы — номера нет ни у кого.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: отказ базы в тесте даёт триггер, порция — по одной записи. Предпросмотр отказ базы не предсказывает. Обрыв процесса посреди порции не проверялся.

## 5. Email: уходящий адрес — не дубль

Code: `apps/api/src/history/key-undo/contact-keys.ts:380-388` · key lines: 382, 385, 386
```ts
function leavingEmails(emails: readonly string[], pending: readonly RecordPlan[]): LeavingEmail[] {
  return pending.flatMap((plan) => {
    const back = draftOf(plan).back.get('emails')
    if (back === undefined && plan.action.kind !== 'trash') return []
    return emails
      .filter((email) => !back?.has(email))
      .map((email) => ({ contactId: plan.ref.entityId, email }))
  })
}
```
- Что делает: называет email, которые эта же отмена сейчас уберёт у других контактов группы. Правка контакта не считает их «возможным дублем».
- Почему здесь: порядок по email не помог бы. Ключ мог перенести телефон и email навстречу друг другу или поменять email местами, а порядок в группе уже занят телефонами.
- Без него: у прежнего контакта осталась бы ложная отметка «возможный дубль» и ушло бы событие contact.possible_duplicate.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: проверены оба порядка id — перенос, обмен и телефон навстречу email.

## 6. Свои поля: причина на каждое поле

Code: `apps/api/src/history/key-undo/custom.ts:79-109` · key lines: 85, 90, 106
```ts
      for (const { id, values } of records) {
        const row = rows.get(id)
        if (!row) continue
        const own = new Map<string, UndoFieldState>()
        for (const { field, value } of values) {
          const code = codeOf(field)
          const checked = checkCustom(rules, row.custom, { [code]: value })
          own.set(field, {
            current: row.custom[code] ?? null,
            ...(checked.ok ? {} : { refusal: checked.code }),
            ...(!checked.ok && checked.code === 'CUSTOM_FIELD_UNKNOWN'
              ? { unavailable: true }
              : {}),
          })
          if (checked.ok && checked.value.removed.length > 0) {
            cleared.set(row.pipelineId, [...(cleared.get(row.pipelineId) ?? []), { id, field }])
          }
        }
        states.set(id, own)
      }
      for (const [pipelineId, fields] of cleared) {
        const codes = [...new Set(fields.map(({ field }) => codeOf(field)))]
        const required = new Set(
          (await alwaysRequired(trx, entity, pipelineId, codes)).map((f) => f.code),
        )
        for (const { id, field } of fields) {
          const state = states.get(id)?.get(field)
          if (state && required.has(codeOf(field))) state.refusal = 'REQUIRED_FIELDS_MISSING'
        }
      }
      return states
```
- Что делает: проверяет прежнее значение каждого поля теми же правилами, что правка записи, и записывает код отказа только этому полю. Недоступное поле получает причину даже тогда, когда значение разошлось с историей: у удалённого поля его уже нет.
- Почему здесь: тикет требует причину и пропуск вместо ошибки всей отмены и не разрешает ослаблять проверки и обязательность.
- Без него: одно удалённое поле остановило бы возврат остальных полей записи.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: смена типа смоделирована отметкой в описании поля, настоящая задача в тесте не идёт. Отказ «роль только читает» отдельного теста не имеет: отменяет администратор.

## 7. Организация сделки: один отказ на все случаи

Code: `apps/api/src/history/key-undo/fields.ts:260-284` · key lines: 268, 277, 282
```ts
async function organizationRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  ctx: UndoContext,
  refusals: Refusals,
): Promise<void> {
  const wanted = wantedValues(records, 'organizationId').filter(({ value }) => UUID.test(value))
  if (wanted.length === 0) return
  const live = seesOrganizations(ctx)
    ? await trx
        .selectFrom('organization')
        .select('id')
        .where(
          'id',
          'in',
          wanted.map(({ value }) => value),
        )
        .where('deleted_at', 'is', null)
        .execute()
    : []
  const found = new Set(live.map((row) => row.id))
  for (const { id, value } of wanted) {
    if (!found.has(value)) refuseField(refusals, id, 'organizationId', 'ORGANIZATION_NOT_FOUND')
  }
}
```
- Что делает: находит сделки, которым прежнюю организацию не вернуть: её нет, она в корзине или у отменяющего нет права смотреть организации.
- Почему здесь: тикет требует причину и пропуск и запрещает раскрывать имя невидимой организации. Поэтому код один.
- Без него: сделка получила бы организацию из корзины, а по разным кодам было бы видно, есть ли закрытая запись.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: объединения организаций в CRM нет, поэтому объединённая не проверялась.

## 8. Блокировки порции

Code: `apps/api/src/history/undo/locks.ts:63-101` · key lines: 75, 88, 97, 100
```ts
export async function lockPortion(
  trx: Transaction<Database>,
  undoId: string,
  refs: readonly RecordRef[],
): Promise<void> {
  const idsOf = (type: string) => refs.flatMap((r) => (r.entityType === type ? [r.entityId] : []))
  const contacts = idsOf('contact')
  const deals = idsOf('deal')

  const phones = strings(await previousValues(trx, undoId, 'contact', 'phones', contacts))
  const emails = strings(await previousValues(trx, undoId, 'contact', 'emails', contacts))
  if (phones.length + emails.length > 0) {
    await lockContactKeys({ db: trx, projectId: await currentProject(trx) }, phones, emails)
  }

  const organizations = [
    ...idsOf('organization'),
    ...strings(await previousValues(trx, undoId, 'deal', 'organizationId', deals)),
  ].filter((id) => UUID.test(id))
  if (organizations.length > 0) {
    await trx
      .selectFrom('organization')
      .select('id')
      .where('id', 'in', organizations)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute()
  }
  if (contacts.length > 0) {
    await trx
      .selectFrom('contact')
      .select('id')
      .where('id', 'in', contacts)
      .orderBy('id')
      .forUpdate()
      .execute()
  }
  await lockReturningTasks(trx, undoId, await portionDeals(trx, refs))
}
```
- Что делает: до проверок блокирует номера, организации, контакты, а потом сделки, участников и задачи; несколько строк — по id.
- Почему здесь: тикет требует проверку и запись под одной блокировкой и порядок «контакт, сделка, участник, задача». Организация стоит раньше контакта, как при её окончательном удалении.
- Без него: номер записали бы другому контакту между проверкой и записью, а встречный порядок дал бы взаимную блокировку.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: параллельная транзакция в тестах берёт те же блокировки запросами; настоящее окончательное удаление организации не запускается.

## 9. Скрытое своё поле не названо

Code: `apps/api/src/history/hidden-fields.ts:15-40` · key lines: 25, 31, 37
```ts
export async function withoutHiddenFields<T extends UndoReportItem>(
  c: Ctx,
  rows: readonly T[],
): Promise<T[]> {
  const isCustom = (row: UndoReportItem) => row.field?.startsWith(CUSTOM_HISTORY_PREFIX) ?? false
  const entities = FIELD_ENTITIES.filter((entity) =>
    rows.some((row) => row.entityType === entity && isCustom(row)),
  )
  if (entities.length === 0) return [...rows]
  const access = await requestAccess(c)
  if (access?.isAdmin) return [...rows]
  const visible = new Set<string>()
  if (access) {
    const viewer = { db: c.get('db'), permissions: access.permissions }
    for (const entity of entities) {
      for (const [code, level] of await fieldCodeAccess(viewer, entity)) {
        if (level !== 'hidden') visible.add(`${entity}:${CUSTOM_HISTORY_PREFIX}${code}`)
      }
    }
  }
  return rows.map((row) =>
    isCustom(row) && !visible.has(`${row.entityType}:${row.field}`)
      ? { ...row, field: HIDDEN_FIELD, detail: null, laterEdit: null }
      : row,
  )
}
```
- Что делает: в строках предпросмотра и отчёта заменяет код скрытого поля на `custom` и убирает код отказа и автора правки. Значения предпросмотр у такой строки не отдаёт.
- Почему здесь: тикет требует не раскрывать скрытые поля ни в предпросмотре, ни в отчёте. Отчёт читает и инициатор операции, а он не обязательно администратор.
- Без него: инициатор без доступа к группе увидел бы код закрытого поля и кто его менял.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: массовые операции своих полей не меняют, поэтому операция в тесте собрана вручную; группа полей и роль — настоящие.

## 10. Окно отмены: значения названиями

Code: `apps/web/src/routes/settings/history/change-text.tsx:38-67` · key lines: 43, 46, 56, 59
```tsx
export function ChangeText({ projectId, item, name }: ChangeProps) {
  const { t } = useTranslation('history')
  const format = useFormat()
  const { change } = item
  const field = item.field ?? ''
  if (change === null) return t('dialog.changeHidden')
  if (field.startsWith(CUSTOM)) {
    return (
      <CustomChange
        projectId={projectId}
        entity={item.entityType as FieldEntity}
        code={field.slice(CUSTOM.length)}
        change={change}
        name={name}
      />
    )
  }
  if (field === 'organizationId')
    return <OrganizationChange projectId={projectId} change={change} />
  const text = (value: unknown): string => {
    if (Array.isArray(value)) {
      return value.map((key) => (field === 'phones' ? phone(key) : String(key))).join(', ')
    }
    if (typeof value === 'number') return format.formatNumber(value, { maximumFractionDigits: 2 })
    if (field === 'expectedCloseDate') return format.formatDate(String(value))
    if (field === 'ownerId') return name(String(value)) ?? t('dialog.laterWho.unknown')
    return `«${String(value)}»`
  }
  return <Change change={change} text={text} />
}
```
- Что делает: показывает «было — стане» так, как поле выглядит на экране записи: номера и даты — в формате проекта, организацию, владельца и вариант списка — названием.
- Почему здесь: тикет называет окно отмены. Печать значений вынесена в отдельный файл, причина не записана.
- Без него: администратор видел бы id организации и вариантов списка вместо названий.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: проверено в jsdom на двух языках и на снимках 1440 px (uk и ru); тёмная тема и телефон не снимались.

## 11. Отчёт говорит, что запись осталась в корзине

Code: `apps/api/src/history/titles.ts:71-79` · key lines: 71, 76, 77
```ts
  const parentTitles = await recordTitles(
    c,
    attached.map(({ parent }) => parent),
  )
  for (const { key, parent } of attached) {
    const title = parentTitles.get(titleKey(parent.entityType, parent.entityId))
    if (title !== undefined) found.set(key, { parent: { ...parent, title } })
  }
  return found
```
- Что делает: для заметки и файла в корзине находит название их сделки, контакта или организации. Окно пишет «залишається в кошику, за потреби відновіть вручну» и даёт ссылку.
- Почему здесь: проверка PR показала, что заметка оставалась в корзине молча. Название берётся той же функцией, что названия строк отчёта, — только видимое читающему.
- Без него: администратор не узнал бы, что запись через 30 дней сотрётся.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: у сделки, контакта и организации — без ссылки на родителя, их название уже в строке.

## 12. Что сознательно не меняли

Итог сделки, дата выигрыша и проигрыша и причина остаются «Не скасовується»: в CRM они меняются только вместе. Не возвращаются и язык, организация, владелец контакта, основной контакт и участники сделки: тикет их не называет. Номера до ключа и номер, добавленный человеком, отмена не складывает: остаётся весь список человека. Массовые операции не менялись.

## 13. Как проверено

По одному файлу, `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, exit 0: `record-fields.test.ts` (80 тестов), `fields.test.ts`, `key-undo.test.ts`, `bulk-undo.test.ts`, `undo.test.ts`, `registry.test.ts`, `undo-events.test.ts`, `history/routes.test.ts`, `history.test.ts`, `crm-history.acceptance.test.ts`, `contacts.test.ts`, `contacts/keys.test.ts`, `merge.test.ts`, `intake/registrations.test.ts`, `transfer-tasks.test.ts`, `bulk-locks.test.ts`, `api-keys-page.test.tsx`, `history-page.test.tsx`, `lists.test.tsx`. `fields/values.test.ts`, `fields/requirements.test.ts` и `lines-touch.test.ts` — зелёные до доработки, их код с тех пор не менялся. `gate fast` — exit 0.

Мутанты: 14 до доработки и 9 на правилах доработки — все красные. Один из девяти сначала выжил (один телефон у двух контактов ещё до ключа), для него добавлен тест. Снимки 1440 px: `.scratch/crm-history/evidence/16-key-undo-*.png`. Полный набор и e2e проверяет CI.

## Проверить себя

1. Ключ перенёс номер с одного контакта на другой, потом человек поправил телефоны первого. Где останется номер и почему?
   - Ответ: у второго. Первому его не вернуть, и если забрать номер у второго, его не будет ни у кого. Поэтому второй получает отказ CONTACT_KEY_NOT_RETURNED.
   - Строки: `apps/api/src/history/key-undo/contact-keys.ts:323-338`
2. Ключ сменил этап, человек вернул прежний, ключ сменил снова. Вернёт ли отмена этап?
   - Ответ: да. Последнее значение человека совпало с тем, что было до ключа, поэтому конфликта нет. Поставь человек третий этап, поле осталось бы как есть.
   - Строки: `apps/api/src/history/undo/engine.ts:613-630`
3. Почему у удалённого, архивного и скрытого своего поля один код отказа?
   - Ответ: по разному коду тот, кому поле закрыто, узнал бы, что оно есть. Поэтому причина общая и ставится раньше сверки значения.
   - Строки: `apps/api/src/history/key-undo/custom.ts:79-109`

## 14. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-history/16, проверена голова e32dc8b0. Прежние пункты закрыты: перенесённый номер остаётся хотя бы у одного контакта; отчёт говорит о записях, оставшихся в корзине; ложной отметки «возможный дубль» нет; текст обычных массовых операций прежний.
>
> Act on: none
> CI: прогон 51376133131 на e32dc8b0 — зелёный.
>
> Could not verify: обрыв процесса посреди порции, одновременные блокировки и отказ по правам у одного контакта проверены только по коду.
> Consider: none
> Noted: `apps/api/src/history/key-undo/contact-keys.ts:245` — размер группы не ограничен: один общий email у тысяч контактов попадёт в одну транзакцию; `contact-keys.ts:333` — отчёт не говорит прямо, что созданный ключом контакт не ушёл в корзину; в окне предпросмотра последняя строка списка обрезана, прокрутка не видна.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 74531

Code: `apps/api/src/history/key-undo/contact-keys.ts:245-245` · key lines: 245

```ts
  async units(trx, ids, operationIds) {
```
