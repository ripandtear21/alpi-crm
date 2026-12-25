import {
  type FieldMoney,
  type FieldType,
  type FieldValue,
  type IntakeDealTarget,
  type IntakeFieldIssueReason,
  MAX_LABELS_PER_DEAL,
  normalizeFieldValue,
  type ProjectCurrencies,
} from '@alpi/shared'
import { sql } from 'kysely'
import { type ChangeAuthor, recordChanges } from '../change-log/record.ts'
import { projectCurrencies } from '../currencies/store.ts'
import { writeDealLabels } from '../deals/labels.ts'
import { type DealRow, dealLabelIds, reloadDeal, rowChanges } from '../deals/store.ts'
import { type CustomWrite, changesCustom, customUpdate, finishCustom } from '../fields/values.ts'
import { MAX_ORGANIZATION_NAME_LENGTH, organizationByName } from '../organizations/organizations.ts'
import { projectTimezone } from '../time-zone/zones.ts'
import {
  asText,
  fieldInput,
  isBlank,
  nameKey,
  optionsOf,
  type SentMapping,
  type StoredFieldIssue,
} from './deal-fields.ts'

// Значения заявки — в поля самой сделки (тикет crm-intake/18): сумма, дата закрытия, метки,
// организация. Соответствия — те же строки intake_source_field, но с `target`.
//
// - Разбор суммы и даты и их проверка — как у пользовательских полей «деньги» и «дата»
//   (deal-fields.ts, fieldInput). Валюта в значении не названа — выбранная в соответствии. Любая из
//   них — действующая валюта проекта: выбранную с тех пор убрали в архив — сумма не пишется.
// - Заполняется только пустое, молча: что пришло, видно в самой заявке. Сумма пуста, пока её не
//   указали и у сделки нет строк товаров. Из двух соответствий на одно поле пишет первое, чьё
//   значение подошло.
// - Метки добавляются к имеющимся, из всех соответствий сразу. Ищутся по названию без учёта регистра;
//   такой нет — предупреждение, новая не заводится.
// - Организация — по точному названию среди организаций не из корзины; нет — создаётся (без
//   владельца, обязательные поля приём не проверяет), несколько — не выбирается ни одна
//   (organizations.ts, organizationByName).
// - Не подошло — причина в журнал входящих, заявка принимается.

/** Что записать в сделку: столбцы, новые метки и то, что не подошло. */
export interface DealTargetsFill {
  amount?: FieldMoney
  expectedCloseDate?: string
  organizationId?: string
  labels: { before: string[]; added: string[] }
  issues: StoredFieldIssue[]
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: IntakeFieldIssueReason }

/** Проверка значения, как у пользовательского поля типа `type`; пустое — «не тот тип». */
function checked(
  type: FieldType,
  input: unknown,
  currencies?: ProjectCurrencies,
): Read<FieldValue> {
  const result = normalizeFieldValue({ type }, input, currencies ? { currencies } : {})
  if (!result.ok) return { ok: false, reason: result.problem }
  return result.value === null ? { ok: false, reason: 'type' } : { ok: true, value: result.value }
}

/** Сумма; у `{ "amount": 100 }` без валюты она тоже — выбранная в соответствии. */
function moneyInput(value: unknown, currency: string): unknown {
  const whole = typeof value === 'object' && value !== null && !Array.isArray(value)
  return whole && 'amount' in value && isBlank((value as { currency?: unknown }).currency)
    ? { ...value, currency }
    : value
}

/** Название организации: одна строка или число, и списком из одного тоже. null — пусто. */
function organizationName(value: unknown): Read<string | null> {
  const items = (Array.isArray(value) ? value : [value]).filter((item) => !isBlank(item))
  const [item] = items
  if (items.length === 0) return { ok: true, value: null }
  const name = typeof item === 'string' || typeof item === 'number' ? asText(item)?.trim() : null
  if (items.length > 1 || name == null) return { ok: false, reason: 'type' }
  return name.length > MAX_ORGANIZATION_NAME_LENGTH
    ? { ok: false, reason: 'too_long' }
    : { ok: true, value: name }
}

/** Метки проекта: название → id. */
async function labelDirectory(author: ChangeAuthor): Promise<Map<string, string>> {
  const rows = await author.db
    .selectFrom('deal_label')
    .select(['id', 'name'])
    .where('project_id', '=', author.projectId)
    .execute()
  return new Map(rows.map((row) => [nameKey(row.name), row.id]))
}

/** Какие из меток `ids` на месте; они заблокированы от удаления до конца транзакции. */
async function lockedLabels(
  author: ChangeAuthor,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await author.db
    .selectFrom('deal_label')
    .select('id')
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forKeyShare()
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Есть ли у сделки сумма: указанная, пришедшая из переноса или из строк товаров. */
async function hasAmount(author: ChangeAuthor, deal: DealRow): Promise<boolean> {
  if (deal.amount_entered || Number(deal.amount) !== 0) return true
  const line = await author.db
    .selectFrom('deal_product')
    .select('id')
    .where('deal_id', '=', deal.id)
    .limit(1)
    .executeTakeFirst()
  return line !== undefined
}

/**
 * Что из значений заявки `mappings` записать в саму сделку `deal` (заблокированную; null — новая).
 * В сделку не пишет, но организацию, которой нет, создаёт.
 */
export async function prepareDealTargets(
  author: ChangeAuthor,
  mappings: readonly SentMapping[],
  deal: DealRow | null,
): Promise<DealTargetsFill> {
  const fill: DealTargetsFill = { labels: { before: [], added: [] }, issues: [] }
  const sent = mappings.flatMap(({ target, ...mapping }) =>
    target === null ? [] : [{ ...mapping, target: target as IntakeDealTarget }],
  )
  if (sent.length === 0) return fill
  const aimed = (target: IntakeDealTarget) => sent.some((mapping) => mapping.target === target)
  const refuse = (mapping: (typeof sent)[number], reason: IntakeFieldIssueReason) =>
    fill.issues.push({ key: mapping.key, fieldId: null, target: mapping.target, reason })

  const timezone = await projectTimezone(author.db, author.projectId)
  const amountTaken = deal !== null && aimed('amount') && (await hasAmount(author, deal))
  // Строки списка держатся до конца транзакции: иначе удаление валюты уронило бы запись сделки.
  const currencies =
    aimed('amount') && !amountTaken
      ? await projectCurrencies(author.db, { lock: true })
      : new Map<string, { archived: boolean }>()
  const directory = aimed('labelIds') ? await labelDirectory(author) : new Map<string, string>()
  const labelIds = new Set(directory.values())
  /** Выбранная метка → соответствие, которое её назвало. */
  const chosen = new Map<string, (typeof sent)[number]>()

  for (const mapping of sent) {
    const { value } = mapping
    switch (mapping.target) {
      case 'amount': {
        if (amountTaken || fill.amount !== undefined) break
        const currency = mapping.currency ?? ''
        const input = fieldInput('money', moneyInput(value, currency), {
          timezone,
          currency,
          currencies,
        })
        const money = checked('money', input, currencies)
        if (money.ok) fill.amount = money.value as FieldMoney
        else refuse(mapping, money.reason)
        break
      }
      case 'expectedCloseDate': {
        const filled = deal !== null && deal.expected_close_date !== null
        if (filled || fill.expectedCloseDate !== undefined) break
        const date = checked('date', fieldInput('date', value, { timezone }))
        if (date.ok) fill.expectedCloseDate = date.value as string
        else refuse(mapping, date.reason)
        break
      }
      case 'labelIds': {
        const found = optionsOf(directory, value)
        if (!Array.isArray(found)) {
          refuse(mapping, 'type')
          break
        }
        if (found.some((id) => !labelIds.has(id))) refuse(mapping, 'unknown_label')
        for (const id of found) {
          if (labelIds.has(id) && !chosen.has(id)) chosen.set(id, mapping)
        }
        break
      }
      case 'organizationId': {
        const filled = deal !== null && deal.organization_id !== null
        if (filled || fill.organizationId !== undefined) break
        const name = organizationName(value)
        if (!name.ok) refuse(mapping, name.reason)
        if (!name.ok || name.value === null) break
        const id = await organizationByName(author, name.value)
        if (id === null) refuse(mapping, 'several_organizations')
        else fill.organizationId = id
        break
      }
    }
  }

  if (chosen.size === 0) return fill
  const before =
    deal === null ? [] : ((await dealLabelIds(author.db, [deal.id])).get(deal.id) ?? [])
  const added: string[] = []
  const present = await lockedLabels(author, [...chosen.keys()])
  const refused = new Set<string>()
  for (const [id, mapping] of chosen) {
    if (before.includes(id)) continue
    const reason = !present.has(id)
      ? 'unknown_label'
      : before.length + added.length >= MAX_LABELS_PER_DEAL
        ? 'label_limit'
        : null
    if (reason === null) added.push(id)
    else if (!refused.has(`${mapping.id} ${reason}`)) {
      refused.add(`${mapping.id} ${reason}`)
      refuse(mapping, reason)
    }
  }
  fill.labels = { before, added }
  return fill
}

/**
 * Дополняет открытую сделку `deal` (заблокированную) значениями заявки: пустые поля и новые метки,
 * с историей. Отдельно от правки контакта (process.ts): поля истории сделки и контакта разные, а
 * список полей истории собирается по файлам (apps/web/src/test/api-history-fields.ts).
 */
export async function fillOpenDeal(
  author: ChangeAuthor,
  deal: DealRow,
  custom: CustomWrite,
  { amount, expectedCloseDate, organizationId, labels }: DealTargetsFill,
): Promise<void> {
  const columns = {
    ...(amount && { amount: amount.amount, amount_entered: true, currency: amount.currency }),
    ...(expectedCloseDate && { expected_close_date: expectedCloseDate }),
    ...(organizationId && { organization_id: organizationId }),
  }
  if (changesCustom(custom) || Object.keys(columns).length > 0) {
    await author.db
      .updateTable('deal')
      .set({
        ...columns,
        ...(changesCustom(custom) ? { custom: customUpdate(custom) } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', deal.id)
      .execute()
    const changes = rowChanges(deal, await reloadDeal(author, deal.id))
    await recordChanges(author, { type: 'deal', id: deal.id }, changes)
    await finishCustom(author, { type: 'deal', id: deal.id }, custom, { history: true })
  }
  if (labels.added.length > 0) await writeDealLabels(author, deal.id, labels)
}
