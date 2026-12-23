import type { Database } from '@alpi/db'
import { normalizeEmail, normalizePhone } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { updateContact } from '../../contacts/contacts.ts'
import { keysOfContacts, plainKeys } from '../../contacts/keys.ts'
import type { LeavingEmail } from '../../contacts/match.ts'
import type { RecordPlan } from '../undo/engine.ts'
import { contactContext, refused } from '../undo/records.ts'
import type { UndoFieldState, UndoHandlerPart } from '../undo/registry.ts'

// Телефоны и email контакта, которые возвращает отмена изменений ключа API (тикет crm-history/16).
//
// - История хранит список целиком: основной — первым, остальные — по алфавиту (contacts/keys.ts).
//   Поэтому список возвращается тоже целиком: основной — тот же, что до ключа, а номер, который у
//   контакта остался, второй раз не появляется.
// - Список — одно поле, и конфликт у него общий: человек добавил номер или сменил основной после
//   ключа — весь список остаётся как есть, вместе с этим номером (движок, undo/engine.ts).
// - Пишет обычная правка контакта (contacts/contacts.ts, updateContact): те же проверки, история,
//   отметка «возможный дубль» и поиск дублей.
// - Телефон сейчас у другого контакта — PHONE_TAKEN без данных этого контакта: двух живых контактов с
//   одним телефоном правка не создаёт.
// - Ключ перенёс номер или email с одного контакта на другой: оба — одна группа (`units`) и решаются
//   вместе (`settle`). У нового номер забирают, только если он вернётся прежнему или есть у
//   кого-то ещё; иначе — CONTACT_KEY_NOT_RETURNED, и номер остаётся у нового. После отмены пропадают
//   только номера, которые добавил сам ключ.
// - Порядок в группе — по телефонам: сначала тот, кто номер отдаёт. Email порядка не требует: телефон
//   и email ключ мог перенести навстречу друг другу. Правка знает, какие email сейчас уйдут от
//   других контактов группы, и «возможного дубля» с ними не видит (contacts/match.ts, `leaving`).

const KEY_FIELDS = ['phones', 'emails'] as const
type KeyField = (typeof KEY_FIELDS)[number]

const NORMALIZE = { phones: normalizePhone, emails: normalizeEmail }

/** Прежний список годится: каждый ключ — в том виде, в каком его записала бы правка. */
const validKeys = (field: KeyField, value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((key) => typeof key === 'string' && NORMALIZE[field](key) === key)

const isKeyField = (field: string): field is KeyField => field === 'phones' || field === 'emails'

/** Телефон или email вместе с видом: ключ карт ниже. */
const slotOf = (field: KeyField, key: string) => `${field}:${key}`

/** Телефон или email → id контактов. */
type Slots = Map<string, Set<string>>

function add(slots: Slots, slot: string, contactId: string): void {
  const ids = slots.get(slot)
  if (ids) ids.add(contactId)
  else slots.set(slot, new Set([contactId]))
}

const keysIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((key) => typeof key === 'string') : []

/** Что откатываемые операции сделали с телефонами и email. */
interface KeyMoves {
  /** У кого операции их забрали — то, что поставили не они сами. */
  taken: Slots
  /** У кого они есть, потому что их поставили операции. */
  placed: Slots
}

/** Телефоны и email контактов `ids` по их истории: что операции `operationIds` забрали и поставили. */
async function keyMoves(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<KeyMoves> {
  const moves: KeyMoves = { taken: new Map(), placed: new Map() }
  const ops = sql`${[...operationIds]}::uuid[]`
  const { rows } = await sql<{
    entity_id: string
    field: KeyField
    before: unknown
    after: unknown
    own: boolean
  }>`
    select entity_id, field, before, after, coalesce(operation_id = any(${ops}), false) as own
    from change_log
    where entity_type = 'contact' and entity_id = any(${[...ids]}::uuid[])
      and field in ('phones', 'emails') and source is null
    order by entity_id, coalesce(recorded_at, occurred_at), id
  `.execute(trx)
  const created = await sql<{ id: string }>`
    select entity_id as id from history_operation_created
    where entity_type = 'contact' and entity_id = any(${[...ids]}::uuid[])
      and operation_id = any(${ops})
  `.execute(trx)

  /** «Контакт/поле» → ключи, которые сейчас стоят там из-за операций. */
  const placed = new Map<string, Set<string>>()
  // Контакт, созданный операциями: его первые номера — от них. Создание в историю их не пишет: это
  // `before` первой правки, а правок нет — номера сейчас.
  const first = new Map<string, unknown>()
  for (const { entity_id, field, before } of rows) {
    const place = `${entity_id}/${field}`
    if (!first.has(place)) first.set(place, before)
  }
  const createdIds = created.rows.map((row) => row.id)
  const current = await keysOfContacts(trx, createdIds)
  for (const id of createdIds) {
    for (const field of KEY_FIELDS) {
      const place = `${id}/${field}`
      const keys = first.has(place) ? keysIn(first.get(place)) : plainKeys(current.get(id))[field]
      placed.set(place, new Set(keys))
    }
  }
  for (const { entity_id, field, before, after, own } of rows) {
    const place = `${entity_id}/${field}`
    const mine = placed.get(place) ?? new Set<string>()
    placed.set(place, mine)
    const [from, to] = [new Set(keysIn(before)), new Set(keysIn(after))]
    for (const key of from) {
      if (to.has(key)) continue
      if (own && !mine.has(key)) add(moves.taken, slotOf(field, key), entity_id)
      mine.delete(key)
    }
    for (const key of to) {
      if (from.has(key)) continue
      if (own) mine.add(key)
      else mine.delete(key)
    }
  }
  for (const [place, keys] of placed) {
    const [id = '', field] = place.split('/') as [string, KeyField]
    for (const key of keys) add(moves.placed, slotOf(field, key), id)
  }
  return moves
}

/** У каких живых контактов сейчас есть телефоны и email `slots`. */
async function holdersOf(trx: Transaction<Database>, slots: Iterable<string>): Promise<Slots> {
  const keys: Record<KeyField, string[]> = { phones: [], emails: [] }
  for (const slot of slots) {
    const at = slot.indexOf(':')
    keys[slot.slice(0, at) as KeyField].push(slot.slice(at + 1))
  }
  const { rows } = await sql<{ field: KeyField; key: string; id: string }>`
    select k.field, k.key, c.id
    from (
      select 'phones' as field, phone as key, contact_id from contact_phone
      where phone = any(${keys.phones}::text[])
      union all
      select 'emails', email, contact_id from contact_email where email = any(${keys.emails}::text[])
    ) k
    join contact c on c.id = k.contact_id and c.deleted_at is null and c.merged_into_id is null
  `.execute(trx)
  const holders: Slots = new Map()
  for (const { field, key, id } of rows) add(holders, slotOf(field, key), id)
  return holders
}

/** План контакта: что из телефонов и email к нему вернётся. */
interface Draft {
  plan: RecordPlan
  /** Списки, которые вернёт план. */
  back: Map<KeyField, ReadonlySet<string>>
}

function draftOf(plan: RecordPlan): Draft {
  const back: Draft['back'] = new Map()
  if (plan.action.kind === 'revert') {
    for (const { field, value } of plan.action.values) {
      if (isKeyField(field)) back.set(field, new Set(keysIn(value)))
    }
  }
  return { plan, back }
}

/** Поле `field` (null — созданный контакт целиком) остаётся как есть с кодом отказа `detail`. */
function block(draft: Draft, field: KeyField | null, detail: string): Draft {
  const { ref, items, action } = draft.plan
  const values = action.kind === 'revert' ? action.values.filter((v) => v.field !== field) : []
  return draftOf({
    ref,
    items: items.map((item) =>
      item.field === field && item.outcome === 'reverted'
        ? { ...item, outcome: 'skipped', reason: 'REFUSED', detail, change: null }
        : item,
    ),
    action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
  })
}

/**
 * Порядок планов по телефонам: кто номер отдаёт — раньше того, кому он вернётся. `stuck` — номера по
 * кругу (ключ поменял их местами) и те, кто ждёт такой круг: первым в нём никто стать не может.
 */
function phoneOrder(drafts: ReadonlyMap<string, Draft>, holders: Slots) {
  const waiting = new Map<string, number>()
  const releases = new Map<string, string[]>()
  for (const [id, { back }] of drafts) {
    const givers = new Set(
      [...(back.get('phones') ?? [])].flatMap((key) => [
        ...(holders.get(slotOf('phones', key)) ?? []),
      ]),
    )
    givers.delete(id)
    waiting.set(id, givers.size)
    for (const giver of givers) releases.set(giver, [...(releases.get(giver) ?? []), id])
  }
  const order = [...drafts.keys()].filter((id) => waiting.get(id) === 0)
  for (const id of order) {
    for (const next of releases.get(id) ?? []) {
      const left = (waiting.get(next) ?? 0) - 1
      waiting.set(next, left)
      if (left === 0) order.push(next)
    }
  }
  const ready = new Set(order)
  return { order, stuck: [...drafts.keys()].filter((id) => !ready.has(id)) }
}

export const CONTACT_KEYS_UNDO_PART: UndoHandlerPart = {
  entityType: 'contact',
  fields: new Set<KeyField>(KEY_FIELDS),
  async inspect(trx, records) {
    const current = await keysOfContacts(
      trx,
      records.map((r) => r.id),
    )
    return new Map(
      records.map(({ id, values }) => [
        id,
        new Map(
          values.flatMap(({ field, value }): [string, UndoFieldState][] =>
            isKeyField(field)
              ? [
                  [
                    field,
                    {
                      current: plainKeys(current.get(id))[field],
                      ...(validKeys(field, value) ? {} : { refusal: 'INVALID_VALUE' }),
                    },
                  ],
                ]
              : [],
          ),
        ),
      ]),
    )
  },
  async units(trx, ids, operationIds) {
    const { rows } = await sql<{ id: string }>`
      select distinct entity_id as id from history_operation_record
      where entity_type = 'contact' and operation_id = any(${[...operationIds]}::uuid[])
    `.execute(trx)
    const { taken, placed } = await keyMoves(
      trx,
      rows.map((row) => row.id),
      operationIds,
    )
    // Общий номер объединяет группы всех, у кого его забрали и кому поставили.
    const groups = new Map<string, Set<string>>()
    const groupOf = (id: string) => {
      const group = groups.get(id) ?? new Set([id])
      groups.set(id, group)
      return group
    }
    for (const [slot, givers] of taken) {
      const [first = '', ...rest] = [...givers, ...(placed.get(slot) ?? [])]
      const group = groupOf(first)
      for (const id of rest) {
        const other = groupOf(id)
        if (other === group) continue
        for (const member of other) {
          group.add(member)
          groups.set(member, group)
        }
      }
    }
    return [...new Set(ids.map(groupOf))].map((group) => [...group].sort())
  },
  async settle(trx, plans, operationIds) {
    let drafts = new Map(plans.map((plan) => [plan.ref.entityId, draftOf(plan)]))
    const active = [...drafts.values()].some(
      ({ plan, back }) => back.size > 0 || plan.action.kind === 'trash',
    )
    if (!active) return [...plans]

    const { taken } = await keyMoves(trx, [...drafts.keys()], operationIds)
    /** Телефон или email → кому он возвращается. */
    const wanted: Slots = new Map()
    for (const [id, { back }] of drafts) {
      for (const [field, keys] of back) for (const key of keys) add(wanted, slotOf(field, key), id)
    }
    const holders = await holdersOf(trx, new Set([...taken.keys(), ...wanted.keys()]))
    /** Контакт → забранные у других телефоны и email, которые сейчас у него. */
    const received = new Map<string, string[]>()
    for (const slot of taken.keys()) {
      for (const id of holders.get(slot) ?? []) {
        received.set(id, [...(received.get(id) ?? []), slot])
      }
    }

    /** Есть ли телефон или email у контакта после отмены по нынешним планам. */
    const keeps = (id: string, slot: string): boolean => {
      const draft = drafts.get(id)
      if (draft?.plan.action.kind === 'trash') return false
      const at = slot.indexOf(':')
      const back = draft?.back.get(slot.slice(0, at) as KeyField)
      return back ? back.has(slot.slice(at + 1)) : (holders.get(slot)?.has(id) ?? false)
    }
    const others = (id: string, slots: Slots, slot: string) =>
      [...(slots.get(slot) ?? [])].filter((other) => other !== id && keeps(other, slot))

    /** У прежних хозяев не вернулось: их строки «запись целиком» нужны и в предпросмотре. */
    const notReturned = new Set<string>()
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
      const { order, stuck } = phoneOrder(drafts, holders)
      if (blocked.length === 0) {
        blocked.push(...stuck.map((id): (typeof blocked)[number] => [id, 'phones', 'PHONE_TAKEN']))
      }
      if (blocked.length === 0) {
        return order.map((id) => {
          const { plan } = drafts.get(id) as Draft
          if (!notReturned.has(id)) return plan
          const items = plan.items.map((item) =>
            item.field === null && item.outcome === 'skipped' ? { ...item, change: null } : item,
          )
          return { ...plan, items }
        })
      }
      drafts = new Map(drafts)
      for (const [id, field, detail] of blocked) {
        drafts.set(id, block(drafts.get(id) as Draft, field, detail))
      }
    }
  },
  async revert(trx, id, values, ctx, pending = []) {
    const input: Partial<Record<KeyField, string[]>> = {}
    for (const { field, value } of values) {
      if (!isKeyField(field) || !validKeys(field, value)) {
        throw new Error(`откат контакта: поле ${field} не сверено`)
      }
      input[field] = [...new Set(value)]
    }
    refused(
      await updateContact(
        contactContext(trx, ctx),
        id,
        input,
        leavingEmails(input.emails ?? [], pending),
      ),
    )
  },
}

/** Какие из `emails` планы `pending` уберут у своих контактов. */
function leavingEmails(emails: readonly string[], pending: readonly RecordPlan[]): LeavingEmail[] {
  return pending.flatMap((plan) => {
    const back = draftOf(plan).back.get('emails')
    if (back === undefined && plan.action.kind !== 'trash') return []
    return emails
      .filter((email) => !back?.has(email))
      .map((email) => ({ contactId: plan.ref.entityId, email }))
  })
}
