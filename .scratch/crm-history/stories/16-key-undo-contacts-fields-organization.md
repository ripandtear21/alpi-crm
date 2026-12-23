# Code story — crm-history 16: Отмена изменений ключа возвращает телефоны, email, свои поля, дату закрытия и организацию

Kind: pr · Epic: crm-history · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

После тикета 15 отмена изменений ключа API возвращала название, сумму и имена. Телефоны, email, свои поля, дата закрытия, организация сделки и поля организации оставались такими, какими их записал ключ. У этапа, ответственного, архива и текста заметки отмена затирала правку человека, сделанную между двумя изменениями ключа.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)

## 2. Движок: чужая правка — конфликт у всех полей

Code: `apps/api/src/history/undo/engine.ts:598-601` · key lines: 599, 600
```ts
  const conflicts = new Map<string, ConflictRow>()
  for (const row of later.rows) conflicts.set(`${row.entity_id}/${row.field}`, row)
  const conflictOf = (id: string, field: string): ConflictRow | undefined =>
    conflicts.get(`${id}/${groupOf(field)}`)
```
- Что делает: отвечает, есть ли у поля чужая правка после первого изменения ключа в периоде. Раньше у этапа, ответственного, архива и текста заметки считалась только правка после последнего изменения.
- Почему здесь: пункт 10 тикета требует одного правила для всех полей. Решено без владельца, подтвердить.
- Без него: ключ сменил этап, человек исправил, ключ сменил ещё раз — отмена вернула бы самый первый этап, и правка человека пропала бы.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: правка человека в тесте заметки записана строкой истории: чужую заметку по сессии не правят.

## 3. Телефоны: у кого номер останется

Code: `apps/api/src/history/key-undo/contact-keys.ts:111-144` · key lines: 120, 136, 138
```ts
async function keepPhones(
  trx: Transaction<Database>,
  wanted: readonly { contactId: string; phone: string }[],
  operationIds: readonly string[],
): Promise<Set<string>> {
  const holdersOf = new Map<string, Holder[]>()
  let next = wanted
  const asked = new Set(next.map((w) => w.contactId))
  while (next.length > 0) {
    const holders = await phoneHolders(trx, next, operationIds)
    const ids = new Set<string>()
    for (const holder of holders) {
      holdersOf.set(holder.contactId, [...(holdersOf.get(holder.contactId) ?? []), holder])
      if (holder.released && !holder.removed && !asked.has(holder.holderId)) {
        ids.add(holder.holderId)
        asked.add(holder.holderId)
      }
    }
    next = ids.size === 0 ? [] : await wantedPhones(trx, [...ids], operationIds)
  }
  const kept = new Map<string, boolean>()
  const keeps = (id: string): boolean => {
    const known = kept.get(id)
    if (known !== undefined) return known
    // Пока ответа нет, контакт мешает сам себе: так круг и находится.
    kept.set(id, true)
    const result = (holdersOf.get(id) ?? []).some(
      (h) => !h.removed && (!h.released || keeps(h.holderId)),
    )
    kept.set(id, result)
    return result
  }
  return new Set(wanted.map((w) => w.contactId).filter(keeps))
}
```
- Что делает: для предпросмотра решает, каким контактам номера не вернуть. Номер у другого контакта мешает, если отмена не уберёт этот контакт и не вернёт ему прежний список. Круг (номера поменяли местами) мешает всем в круге.
- Почему здесь: тикет требует не терять номера и не плодить дубли, а предпросмотр обещает то же, что сделает отмена. В самой отмене эта функция не нужна: там освободивший номер контакт уже обработан.
- Без него: предпросмотр обещал бы вернуть номер, который отмена вернуть не сможет, или отказывал бы там, где номер освободится.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: номера, которые ключ поменял местами, не возвращаются; их правят вручную. Отказ базы на контакте, который держит номер, предпросмотр не предсказывает.

## 4. Телефоны: сначала тот, у кого номер сейчас

Code: `apps/api/src/history/key-undo/contact-keys.ts:190-219` · key lines: 191, 210, 213
```ts
  async order(trx, ids, operationIds) {
    const holders = await phoneHolders(
      trx,
      await wantedPhones(trx, ids, operationIds),
      operationIds,
    )
    const holdersOf = new Map<string, string[]>()
    for (const { contactId, holderId } of holders) {
      holdersOf.set(contactId, [...(holdersOf.get(contactId) ?? []), holderId])
    }
    // Обход в глубину: у кого номер сейчас — раньше того, кому он вернётся. Номера по кругу не
    // разорвать: первому в круге номер занят, поэтому и остальные останутся как есть.
    const own = new Set(ids)
    const ordered = new Set<string>()
    const entered = new Set<string>()
    for (const start of ids) {
      const stack = [start]
      while (stack.length > 0) {
        const id = stack.at(-1) as string
        entered.add(id)
        const next = holdersOf.get(id)?.find((holder) => own.has(holder) && !entered.has(holder))
        if (next !== undefined) stack.push(next)
        else {
          ordered.add(id)
          stack.pop()
        }
      }
    }
    return [...ordered]
  },
```
- Что делает: ставит контакт, который отдаёт номер, раньше того, кому номер вернётся.
- Почему здесь: ключ мог перенести номер с одного контакта на другой. Двух живых контактов с одним телефоном обычная правка не создаёт, и отмена пишет через неё же.
- Без него: первый контакт получил бы отказ «номер занят», потом второй вернулся бы к списку без этого номера — и номер пропал бы у обоих.
- Требование: [Что сделать](../issues/16-key-undo-contacts-fields-organization.md#что-сделать)
- Риски и пробелы test-ов: проверены обе стороны порядка по id, цепочка из трёх контактов и контакт, созданный ключом.

## 5. Свои поля: причина на каждое поле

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

## 6. Организация сделки: один отказ на все случаи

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

## 7. Блокировки порции

Code: `apps/api/src/history/undo/locks.ts:62-100` · key lines: 74, 87, 96, 99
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

## 8. Скрытое своё поле не названо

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

## 9. Окно отмены: значения названиями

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
- Риски и пробелы test-ов: проверено в jsdom на двух языках; снимков 1440 px нет.

## 10. Что сознательно не меняли

Итог сделки, дата выигрыша и проигрыша и причина остаются «Не скасовується»: в CRM они меняются только вместе. Не возвращаются и язык, организация, владелец контакта, основной контакт и участники сделки: тикет их не называет. Номера до ключа и номер, добавленный человеком, отмена не складывает: остаётся весь список человека. Массовые операции не менялись.

## 11. Как проверено

По одному файлу, `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, exit 0: новый `record-fields.test.ts` (53 теста), `fields.test.ts`, `key-undo.test.ts`, `bulk-undo.test.ts`, `undo.test.ts`, `registry.test.ts`, `undo-events.test.ts`, `history/routes.test.ts`, `history.test.ts`, `crm-history.acceptance.test.ts`, `fields/values.test.ts`, `fields/requirements.test.ts`, `contacts.test.ts`, `transfer-tasks.test.ts`, `lines-touch.test.ts`, `bulk-locks.test.ts`, `api-keys-page.test.tsx`, `history-page.test.tsx`. `gate fast` — exit 0. Четырнадцать мутантов в копии дерева красные; один сначала выжил (организация, которую роль не видит, при возврате к пустому полю), для него добавлен тест. Серий прогонов не было: Mac загружен. Снимков нет. Полный набор и e2e проверяет CI.

## Проверить себя

1. Ключ убрал номер у одного контакта и записал другому. Почему отмена начинает со второго?
   - Ответ: пока номер у второго, первому его не вернуть — будет отказ. Если начать с первого, второй потом вернётся к списку без номера, и номер пропадёт у обоих.
   - Строки: `apps/api/src/history/key-undo/contact-keys.ts:190-219`
2. Человек добавил контакту номер после ключа. Что останется и почему?
   - Ответ: весь нынешний список, вместе с его номером. Список телефонов — одно поле истории, и чужая правка после первого изменения ключа — конфликт этого поля.
   - Строки: `apps/api/src/history/undo/engine.ts:598-601`
3. Почему у удалённого, архивного и скрытого своего поля один код отказа?
   - Ответ: по разному коду тот, кому поле закрыто, узнал бы, что оно есть. Поэтому причина общая и ставится раньше сверки значения.
   - Строки: `apps/api/src/history/key-undo/custom.ts:79-109`
