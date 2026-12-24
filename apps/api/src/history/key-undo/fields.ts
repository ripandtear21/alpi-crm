import type { Database } from '@alpi/db'
import { can, isCalendarDay } from '@alpi/shared'
import { type RawBuilder, sql, type Transaction } from 'kysely'
import { type FieldChange, recordChanges } from '../../change-log/record.ts'
import { contactScopePredicate } from '../../contacts/scope.ts'
import { LOSS_KEYS, lostReasonUsable } from '../../deals/deals.ts'
import {
  DEAL_CURRENCIES,
  DEAL_STATUSES,
  MAX_AMOUNT,
  MAX_LOST_COMMENT_LENGTH,
  MAX_LOST_REASON_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  reloadDeal,
} from '../../deals/store.ts'
import { enqueueDuplicateScan } from '../../duplicates/queue.ts'
import { emitDealChanges } from '../../events/deal-events.ts'
import { lockActiveMember } from '../../members/active-member.ts'
import { isoOrNull } from '../../pipelines/directory.ts'
import {
  type UndoContext,
  type UndoFieldState,
  type UndoHandlerPart,
  type UndoInspection,
  type UndoInspectRecord,
  UndoRefusal,
} from '../undo/registry.ts'
import { CONTACT_KEYS_UNDO_PART } from './contact-keys.ts'
import { CUSTOM_FIELDS_UNDO_PARTS } from './custom.ts'
import { DEAL_PRODUCT_UNDO_BASE } from './parts.ts'

// Поля записей, которые возвращает отмена изменений ключа API: название, сумма и валюта сделки, имя
// и фамилия контакта (тикет crm-history/15, ответ владельца от 2026-12-23), дата закрытия и
// организация сделки, поля организации (тикет 16), основной контакт сделки (тикет crm-deals/20) —
// здесь, как и даты создания, выигрыша и проигрыша сделки (тикет crm-deals/28); телефоны и email
// контакта — contact-keys.ts, свои поля — custom.ts. Теми же правилами
// отменяются массовые действия с суммой, датой закрытия, статусом и своим полем сделки (тикет
// crm-deals/29; прежнее «массовые операции этих полей не меняют» — отменено 2026-12-24, 13.0.5).
//
// - К какому значению вернуть, где конфликт и что пропустить, решает движок (undo/engine.ts); все
//   поля здесь — сверяемые (`inspect`): чужая правка после первого изменения ключа и значение,
//   записанное мимо истории, не затираются.
// - Право «изменять» и охват проверены основой записи (undo/records.ts, inScope), строка записи
//   заблокирована планом до сверки: между проверкой и записью её никто не изменит.
// - Сумма и валюта — одна пара (`linked`): вместе возвращаются или вместе пропускаются. У сделки
//   есть строки товаров — DEAL_HAS_PRODUCTS: их цены — в валюте сделки, и сумму подставляют по ним
//   («підставити», deals/lines.ts). Строки, которые убрал сам откат, не мешают.
// - «Дата закрытия» — поле `expectedCloseDate`: она есть и у открытой, и у закрытой сделки. Итог
//   сделки (`status`) и появление или снятие даты выигрыша и проигрыша откат не возвращает: они
//   меняются только вместе (deals/deals.ts, win, lose, reopen; проверки deal_won_at и deal_lost_at в
//   migrations/0010), и закрытая ключом сделка остаётся закрытой с её датой. Правку самой даты
//   возвращает (`withStatus`; прежнее «дату выигрыша и проигрыша откат не возвращает» — отменено
//   2026-12-24, 13.0.5, тикет crm-deals/28).
// - Массовые «выиграть», «проиграть» и «открыть заново» отменяются целиком (тикет crm-deals/29):
//   статус, его даты, причина и комментарий проигрыша — одна группа, одной записью (CLOSING_FIELDS).
//   Причины больше нет — LOST_REASON_NOT_FOUND, она в архиве — LOST_REASON_ARCHIVED; сделке некуда
//   открыться, этап удалён — STAGE_DELETED. У ключа итог сделки по-прежнему не возвращается.
// - Организация сделки возвращается, если она есть, не в корзине и у откатывающего есть право
//   «организации: смотреть»; иначе один отказ на все случаи — ORGANIZATION_NOT_FOUND: ответ не
//   говорит, есть ли она. Строку организации держит блокировка порции (undo/locks.ts).
// - Основной контакт сделки возвращается по правилам правки сделки (deals/deals.ts, updateDeal): он
//   не в корзине, не слит и в охвате изменения контактов откатывающего — иначе один отказ на все
//   случаи, CONTACT_NOT_FOUND; уже участник сделки — CONTACT_IS_PARTICIPANT. Прежнее «контакта нет»
//   возвращается всегда. Строку контакта тоже держит блокировка порции.
// - Производное (поиск, порядок списков, суммы колонок) считается по столбцам записи; возможные
//   дубли пересчитывает та же задача, что после правки контакта. Названия сделок от имени контакта
//   после создания не зависят: возврат имени их не трогает. Событий у этих полей нет и при обычной
//   правке (events/deal-events.ts, contacts/contacts.ts).
//
// Новое поле-столбец — строка в `fields`; поле другого вида — своя часть.

/** Поле, которое лежит в одном столбце записи. */
interface ColumnField {
  column: string
  /** Чем читать столбец; по умолчанию — сам столбец. */
  select?: RawBuilder<unknown>
  /** Значение столбца — в том виде, что в истории и ответах API; по умолчанию — как есть. */
  read?(raw: unknown): unknown
  /** Годится ли прежнее значение из истории: иначе — INVALID_VALUE, поле не трогается. */
  valid(value: unknown): boolean
  /**
   * Значение появляется и снимается вместе со статусом сделки, а его откат не возвращает: поле
   * отдаётся, только если до изменений и сейчас оно одинаково пустое или заполненное, иначе движок
   * отвечает NOT_UNDOABLE, как у `status`. Возвращается и сам статус (массовая операция) — годится
   * любое.
   */
  withStatus?: true
  /** Что ещё записать вместе с полем: столбец, который без него не бывает заполнен. */
  alongside?: RawBuilder<unknown>
}

interface ColumnFields {
  entityType: 'deal' | 'contact' | 'organization' | 'task'
  /** Имя поля в API и в истории → столбец. */
  fields: Record<string, ColumnField>
  linked?: readonly (readonly string[])[]
  /** Только у массовых операций (undo/registry.ts). */
  bulkFields?: readonly string[]
  bulkLinked?: readonly (readonly string[])[]
  /** Отказы сверх проверки значения: id записи → поле → код. */
  refusals?: (
    trx: Transaction<Database>,
    records: readonly UndoInspectRecord[],
    ctx: UndoContext,
    operationIds: readonly string[],
    options: { lock: boolean },
  ) => Promise<ReadonlyMap<string, ReadonlyMap<string, string>>>
  /** Поля, значений которых откатывающий не видит. */
  hidden?: (ctx: UndoContext) => readonly string[]
  /** После записи: то же, что делает обычная правка сверх самой записи. */
  written?: (
    trx: Transaction<Database>,
    id: string,
    ctx: UndoContext,
    changes: readonly FieldChange[],
  ) => Promise<void>
}

/** Значения полей `fields` записей `ids`: id → поле → значение, как в истории. */
async function currentValues(
  trx: Transaction<Database>,
  { entityType, fields }: ColumnFields,
  ids: readonly string[],
): Promise<Map<string, Map<string, unknown>>> {
  const columns = sql.join(
    Object.entries(fields).map(
      ([field, { column, select }]) => sql`${select ?? sql.ref(column)} as ${sql.ref(field)}`,
    ),
  )
  const { rows } = await sql<{ id: string } & Record<string, unknown>>`
    select id, ${columns} from ${sql.table(entityType)} where id = any(${[...ids]}::uuid[])
  `.execute(trx)
  return new Map(
    rows.map((row) => [
      row.id,
      new Map(
        Object.entries(fields).map(([field, { read }]) => [
          field,
          read ? read(row[field]) : row[field],
        ]),
      ),
    ]),
  )
}

/** Часть обработчика для полей, которые лежат в столбцах записи. */
export function columnFieldsPart(config: ColumnFields): UndoHandlerPart {
  const { entityType, fields, linked, bulkFields, bulkLinked, refusals, hidden, written } = config
  return {
    entityType,
    fields: new Set(Object.keys(fields)),
    ...(linked ? { linked } : {}),
    ...(bulkFields ? { bulkFields: new Set(bulkFields) } : {}),
    ...(bulkLinked ? { bulkLinked } : {}),
    async inspect(trx, records, ctx, operationIds, options): Promise<UndoInspection> {
      const current = await currentValues(
        trx,
        config,
        records.map((r) => r.id),
      )
      const refused = await refusals?.(trx, records, ctx, operationIds, options)
      const unseen = hidden?.(ctx) ?? []
      return new Map(
        records.map(({ id, values }) => [
          id,
          new Map(
            values.flatMap(({ field, value }): [string, UndoFieldState][] => {
              const now = current.get(id)?.get(field)
              const alone = !values.some((v) => v.field === 'status')
              if (alone && fields[field]?.withStatus && (value === null) !== (now === null)) {
                return []
              }
              const refusal = fields[field]?.valid(value)
                ? refused?.get(id)?.get(field)
                : 'INVALID_VALUE'
              return [
                [
                  field,
                  {
                    current: now,
                    ...(refusal === undefined ? {} : { refusal }),
                    ...(unseen.includes(field) ? { hidden: true } : {}),
                  },
                ],
              ]
            }),
          ),
        ]),
      )
    },
    async revert(trx, id, values, ctx) {
      const current = (await currentValues(trx, config, [id])).get(id)
      if (!current) throw new UndoRefusal('RECORD_NOT_FOUND')
      const changes: FieldChange[] = []
      const sets = [sql`updated_at = now()`]
      for (const { field, value } of values) {
        const spec = fields[field]
        if (!spec) throw new Error(`откат «${entityType}»: поле ${field} без столбца`)
        const before = current.get(field)
        if (before === value) continue
        sets.push(sql`${sql.ref(spec.column)} = ${value}`)
        if (spec.alongside) sets.push(spec.alongside)
        changes.push({ field, before, after: value })
      }
      if (changes.length === 0) return
      await sql`
        update ${sql.table(entityType)} set ${sql.join(sets)} where id = ${id}
      `.execute(trx)
      // Автор — тот, кто откатывает; операцию отката ставит триггер базы.
      await recordChanges(
        { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
        { type: entityType, id },
        changes,
      )
      await written?.(trx, id, ctx, changes)
    },
  }
}

/** Непустой текст не длиннее `max` знаков (как char_length в проверке столбца). */
const isText = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() !== '' && [...value].length <= max

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isIdOrNull = (value: unknown) =>
  value === null || (typeof value === 'string' && UUID.test(value))

/** Пределы столбцов contact и organization — migrations/0009_contacts.ts, должность — 0079. */
const MAX_NAME_LENGTH = 100
const MAX_JOB_TITLE_LENGTH = 255
const MAX_ORGANIZATION_NAME_LENGTH = 200
const MAX_ORGANIZATION_TEXT_LENGTH = 500

/** Отказы по полям: id записи → поле → код. */
type Refusals = Map<string, Map<string, string>>

export function refuseField(refusals: Refusals, id: string, field: string, code: string): void {
  refusals.set(id, (refusals.get(id) ?? new Map<string, string>()).set(field, code))
}

/** Непустые значения поля `field` записей: id записи → значение. */
const wantedValues = (records: readonly UndoInspectRecord[], field: string) =>
  records.flatMap(({ id, values }) =>
    values.flatMap((v) =>
      v.field === field && typeof v.value === 'string' ? [{ id, value: v.value }] : [],
    ),
  )

/**
 * У каких сделок останутся строки товаров. При откате (`lock`) — у всех, где строка есть сейчас:
 * свои строки откат удаляет раньше сделки (engine.ts, ENTITY_ORDER), и оставшаяся — та, чьё
 * удаление получило отказ. В предпросмотре строки ещё на месте: не считаются созданные
 * откатываемыми операциями и никем потом не тронутые — их откат удалит.
 */
async function dealsKeepingLines(
  trx: Transaction<Database>,
  dealIds: readonly string[],
  operationIds: readonly string[],
  { lock }: { lock: boolean },
): Promise<Set<string>> {
  const { rows } = await sql<{ id: string; deal_id: string; created_at: Date | null }>`
    select l.id, l.deal_id, h.created_at
    from deal_product l
    left join history_operation_created h
      on h.entity_type = 'deal_product' and h.entity_id = l.id
        and h.operation_id = any(${[...operationIds]}::uuid[])
    where l.deal_id = any(${[...dealIds]}::uuid[])
  `.execute(trx)
  const kept = new Set<string>()
  for (const line of rows) {
    if (kept.has(line.deal_id)) continue
    const removed =
      !lock &&
      line.created_at !== null &&
      !(await DEAL_PRODUCT_UNDO_BASE.editAfter?.(
        trx,
        line.id,
        new Date(line.created_at),
        operationIds,
      ))
    if (!removed) kept.add(line.deal_id)
  }
  return kept
}

/**
 * Прежний ответственный — участник проекта, в том числе отключённый: отмена ставит всё как было, а
 * записи отключённого видны в счётчике и передаются снова (тикет crm-build/28).
 */
export async function ownerRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  lock: boolean,
): Promise<Refusals> {
  const refusals: Refusals = new Map()
  const wanted = wantedValues(records, 'ownerId')
  for (const owner of [...new Set(wanted.map(({ value }) => value))].sort()) {
    const member = lock
      ? await lockActiveMember(trx, owner, { allowDisabled: true })
      : await trx
          .selectFrom('project_member')
          .select('user_id')
          .where('user_id', '=', owner)
          .executeTakeFirst()
    if (member) continue
    for (const { id, value } of wanted) {
      if (value === owner) refuseField(refusals, id, 'ownerId', 'OWNER_NOT_MEMBER')
    }
  }
  return refusals
}

const MONEY_FIELDS = ['amount', 'currency'] as const

/** У каких сделок сумму и валюту не вернуть: остались строки товаров. */
async function moneyRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  operationIds: readonly string[],
  options: { lock: boolean },
  refusals: Refusals,
): Promise<void> {
  const money = records.filter(({ values }) =>
    values.some(({ field }) => MONEY_FIELDS.some((f) => f === field)),
  )
  if (money.length === 0) return
  const kept = await dealsKeepingLines(
    trx,
    money.map((r) => r.id),
    operationIds,
    options,
  )
  for (const id of kept) {
    for (const field of MONEY_FIELDS) refuseField(refusals, id, field, 'DEAL_HAS_PRODUCTS')
  }
}

const seesOrganizations = (ctx: UndoContext) => can(ctx.access.permissions, 'organizations', 'view')

/** Каким сделкам прежнюю организацию не вернуть: удалена, в корзине или не видна. */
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

const seesContacts = (ctx: UndoContext) => can(ctx.access.permissions, 'contacts', 'view')

/** Каким сделкам прежний основной контакт не вернуть. */
async function contactRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  ctx: UndoContext,
  refusals: Refusals,
): Promise<void> {
  const wanted = wantedValues(records, 'primaryContactId').filter(({ value }) => UUID.test(value))
  if (wanted.length === 0) return
  const ids = wanted.map(({ value }) => value)
  const { read, write } = ctx.access.permissions.scopes.contacts
  const allowed = seesContacts(ctx)
    ? await trx
        .selectFrom('contact')
        .select('id')
        .where('id', 'in', ids)
        .where('deleted_at', 'is', null)
        .where((eb) => contactScopePredicate(eb, read, ctx.viewer))
        .where((eb) => contactScopePredicate(eb, write, ctx.viewer))
        .execute()
    : []
  const live = new Set(allowed.map((row) => row.id))
  const participation = await trx
    .selectFrom('deal_participant')
    .select(['deal_id', 'contact_id'])
    .where(
      'deal_id',
      'in',
      wanted.map(({ id }) => id),
    )
    .where('contact_id', 'in', ids)
    .execute()
  const participants = new Set(participation.map((p) => `${p.deal_id}/${p.contact_id}`))
  for (const { id, value } of wanted) {
    if (!live.has(value)) refuseField(refusals, id, 'primaryContactId', 'CONTACT_NOT_FOUND')
    else if (participants.has(`${id}/${value}`)) {
      refuseField(refusals, id, 'primaryContactId', 'CONTACT_IS_PARTICIPANT')
    }
  }
}

const isMoment = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/** Поля, которые меняются только вместе: статус сделки, его дата, причина и комментарий проигрыша. */
const CLOSING_FIELDS = ['status', 'wonAt', 'lostAt', ...LOSS_KEYS] as const

/** Каким сделкам не вернуть прежний итог: причины больше нет или этап открытой сделки удалён. */
async function closingRefusals(
  trx: Transaction<Database>,
  records: readonly UndoInspectRecord[],
  refusals: Refusals,
): Promise<void> {
  const reasons = wantedValues(records, 'lostReasonId').filter(({ value }) => UUID.test(value))
  for (const reasonId of new Set(reasons.map(({ value }) => value))) {
    const usable = await lostReasonUsable(trx, reasonId)
    if (usable.ok) continue
    for (const { id, value } of reasons) {
      if (value === reasonId) refuseField(refusals, id, 'lostReasonId', usable.code)
    }
  }
  const opening = wantedValues(records, 'status').filter(({ value }) => value === 'open')
  if (opening.length === 0) return
  const homeless = await trx
    .selectFrom('deal')
    .innerJoin('stage', 'stage.id', 'deal.stage_id')
    .select('deal.id')
    .where(
      'deal.id',
      'in',
      opening.map(({ id }) => id),
    )
    .where('stage.deleted_at', 'is not', null)
    .execute()
  for (const { id } of homeless) refuseField(refusals, id, 'status', 'STAGE_DELETED')
}

/** Дата выигрыша или проигрыша. */
const closingDate = (column: string): ColumnField => ({
  column,
  read: isoOrNull,
  valid: (value) => value === null || isMoment(value),
  withStatus: true,
})

/** Название, сумма, валюта, даты, организация и основной контакт сделки. */
export const DEAL_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'deal',
  fields: {
    title: { column: 'title', valid: (value) => isText(value, MAX_TITLE_LENGTH) },
    amount: {
      column: 'amount',
      // numeric приходит из базы строкой, а в истории и ответах API сумма — число.
      read: Number,
      valid: (value) => typeof value === 'number' && value >= 0 && value <= MAX_AMOUNT,
    },
    currency: {
      column: 'currency',
      valid: (value) => DEAL_CURRENCIES.some((currency) => currency === value),
    },
    expectedCloseDate: {
      column: 'expected_close_date',
      // Текстом, как в deals/store.ts: драйвер сдвинул бы дату часовым поясом.
      select: sql`to_char(expected_close_date, 'YYYY-MM-DD')`,
      valid: (value) => value === null || isCalendarDay(value),
    },
    organizationId: {
      column: 'organization_id',
      valid: isIdOrNull,
    },
    primaryContactId: { column: 'primary_contact_id', valid: isIdOrNull },
    createdAt: { column: 'created_at', read: isoOrNull, valid: isMoment },
    wonAt: closingDate('won_at'),
    lostAt: closingDate('lost_at'),
    status: {
      column: 'status',
      valid: (value) => DEAL_STATUSES.some((status) => status === value),
    },
    lostReasonId: { column: 'lost_reason_id', valid: isIdOrNull },
    lostReasonText: {
      column: 'lost_reason_text',
      valid: (value) => value === null || isText(value, MAX_LOST_REASON_TEXT_LENGTH),
    },
    lostComment: {
      column: 'lost_comment',
      valid: (value) => value === null || isText(value, MAX_LOST_COMMENT_LENGTH),
    },
  },
  linked: [MONEY_FIELDS],
  bulkFields: ['status', ...LOSS_KEYS],
  bulkLinked: [CLOSING_FIELDS],
  async refusals(trx, records, ctx, operationIds, options) {
    const refusals: Refusals = new Map()
    await moneyRefusals(trx, records, operationIds, options, refusals)
    await organizationRefusals(trx, records, ctx, refusals)
    await contactRefusals(trx, records, ctx, refusals)
    await closingRefusals(trx, records, refusals)
    return refusals
  },
  hidden: (ctx) => [
    ...(seesOrganizations(ctx) ? [] : ['organizationId']),
    ...(seesContacts(ctx) ? [] : ['primaryContactId']),
  ],
  async written(trx, id, ctx, changes) {
    const status = changes.find(({ field }) => field === 'status')
    if (!status) return
    const after = await reloadDeal({ db: trx }, id)
    await emitDealChanges(
      { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
      { ...after, status: String(status.before) },
      after,
    )
  },
})

/** Имя, фамилия, должность и день рождения контакта. */
export const CONTACT_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'contact',
  fields: {
    firstName: { column: 'first_name', valid: (value) => isText(value, MAX_NAME_LENGTH) },
    lastName: {
      column: 'last_name',
      valid: (value) => value === null || isText(value, MAX_NAME_LENGTH),
    },
    jobTitle: {
      column: 'job_title',
      valid: (value) => value === null || isText(value, MAX_JOB_TITLE_LENGTH),
    },
    birthday: {
      column: 'birthday',
      // Текстом: драйвер сдвинул бы дату часовым поясом.
      select: sql`to_char(birthday, 'YYYY-MM-DD')`,
      valid: (value) => value === null || isCalendarDay(value),
    },
  },
  // Пары дублей зависят и от имени (contacts/contacts.ts, replaceContactKeys).
  written: (trx, id, ctx) => enqueueDuplicateScan(trx, ctx.projectId, [{ entity: 'contact', id }]),
})

const isOptionalText = (value: unknown) =>
  value === null || isText(value, MAX_ORGANIZATION_TEXT_LENGTH)

/** Название, адрес, сайт и владелец организации. */
export const ORGANIZATION_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'organization',
  fields: {
    name: { column: 'name', valid: (value) => isText(value, MAX_ORGANIZATION_NAME_LENGTH) },
    address: { column: 'address', valid: isOptionalText },
    website: { column: 'website', valid: isOptionalText },
    ownerId: {
      column: 'owner_id',
      valid: (value) => value === null || typeof value === 'string',
    },
  },
  refusals: (trx, records, _ctx, _operationIds, { lock }) => ownerRefusals(trx, records, lock),
})

/** Поля отмены изменений ключа: в общий реестр приложения (bulk-undo/registry.ts). */
export const KEY_FIELD_UNDO_PARTS: readonly UndoHandlerPart[] = [
  DEAL_FIELDS_UNDO_PART,
  CONTACT_FIELDS_UNDO_PART,
  CONTACT_KEYS_UNDO_PART,
  ORGANIZATION_FIELDS_UNDO_PART,
  ...CUSTOM_FIELDS_UNDO_PARTS,
]
