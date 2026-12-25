import type { Database } from '@alpi/db'
import { normalizeEmail, phoneKey, phoneText } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { updateContact } from '../../contacts/contacts.ts'
import { keysOfContacts, plainKeys } from '../../contacts/keys.ts'
import type { LeavingEmail } from '../../contacts/match.ts'
import type { RecordPlan } from '../undo/engine.ts'
import { contactContext, refused } from '../undo/records.ts'
import type { UndoFieldState, UndoHandlerPart } from '../undo/registry.ts'
import { returningFromTrash } from '../undo/returning.ts'
import { type UndoneRows, undoneRows } from '../undo/undone.ts'

// Телефоны и email контакта, которые возвращает отмена изменений ключа API (тикет crm-history/16).
//
// - История хранит список целиком: основной — первым, остальные — по алфавиту (contacts/keys.ts).
//   Поэтому список возвращается тоже целиком: основной — тот же, что до ключа, а номер, который у
//   контакта остался, второй раз не появляется.
// - Список — одно поле, и конфликт у него общий: человек добавил номер или сменил основной после
//   ключа — весь список остаётся как есть, вместе с этим номером (движок, undo/engine.ts).
// - Пишет обычная правка контакта (contacts/contacts.ts, updateContact): те же проверки, история,
//   отметка «возможный дубль» и поиск дублей.
// - Телефон возвращается как был введён, вместе с подписью, даже если он теперь есть и у другого
//   контакта (тикет crm-deals/18): один номер бывает у нескольких клиентов. Отказа PHONE_TAKEN больше
//   нет, он остался только в отчётах прежних откатов.
// - Номер сравнивается по ключу (phoneKey): `0671234567` и `+380671234567` — один номер, и новая
//   запись того же номера — не перенос.
// - Ключ перенёс номер или email с одного контакта на другой: оба — одна группа (`units`) и решаются
//   вместе (`settle`). У нового телефон забирают, только если он вернётся каждому прежнему контакту
//   или уже есть у него: такой же номер у кого-то третьего (муж и жена) прежнему его не возвращает.
//   Email — ещё и если он теперь у кого-то третьего: email — признак одного человека. Иначе —
//   CONTACT_KEY_NOT_RETURNED, и номер остаётся у нового. После отмены пропадают только номера,
//   которые добавил сам ключ.
// - Хозяин номера — живой контакт или тот, которого эта же отмена вернёт из корзины. Контакт,
//   которого она в корзину кладёт (создал или вернул ключ), номер теряет: если его больше ни у
//   кого не будет, контакт остаётся живым.
// - Контакт, который и до отмены, и после неё в корзине (ключ вернул его, правил и снова убрал),
//   получает прежний список там же, в корзине. Забранный у другого номер он тоже держит: пропасть
//   и ему нельзя.
// - Порядка в группе нет: номер, который ещё не ушёл от другого контакта, записи не мешает. Правка
//   знает, какие email сейчас уйдут от других контактов группы, и «возможного дубля» с ними не видит
//   (contacts/match.ts, `leaving`).

const KEY_FIELDS = ['phones', 'emails'] as const
type KeyField = (typeof KEY_FIELDS)[number]

const NORMALIZE = { phones: phoneText, emails: normalizeEmail }

/** Прежний список годится: каждый ключ — в том виде, в каком его записала бы правка. */
const validKeys = (field: KeyField, value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((key) => typeof key === 'string' && NORMALIZE[field](key) === key)

const isKeyField = (field: string): field is KeyField => field === 'phones' || field === 'emails'

/** Телефон (ключом номера) или email вместе с видом: ключ карт ниже. */
const slotOf = (field: KeyField, key: string) =>
  `${field}:${field === 'phones' ? (phoneKey(key) ?? key) : key}`

/** Телефон или email → id контактов. */
type Slots = Map<string, Set<string>>

function add(slots: Slots, slot: string, contactId: string): void {
  const ids = slots.get(slot)
  if (ids) ids.add(contactId)
  else slots.set(slot, new Set([contactId]))
}

/** Телефоны или email списка `value` из истории. */
const slotsIn = (field: KeyField, value: unknown): Set<string> =>
  new Set(
    Array.isArray(value)
      ? value.filter((key) => typeof key === 'string').map((key) => slotOf(field, key))
      : [],
  )

/** Что откатываемые операции сделали с телефонами и email. */
interface KeyMoves {
  /** У кого операции их забрали — то, что поставили не они сами. */
  taken: Slots
  /** У кого они есть, потому что их поставили операции. */
  placed: Slots
}

/**
 * Строки истории телефонов и email контактов `ids`, которые отмене операций `operationIds` не мешают:
 * их операцию саму потом отменили (undone.ts).
 */
const undoneKeys = (
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
) =>
  undoneRows(trx, {
    type: 'contact',
    ids,
    operationIds,
    fields: KEY_FIELDS,
    async current() {
      const keys = await keysOfContacts(trx, ids)
      return new Map(ids.map((id) => [id, new Map(Object.entries(plainKeys(keys.get(id))))]))
    },
  })

/**
 * Телефоны и email контактов `ids` по их истории: что операции `operationIds` забрали и поставили.
 * Строки `undone` пропускаются: номер, который убрала и вернула отменённая позже операция, остаётся за
 * `operationIds`. Вызывающий их не нашёл — ищет сама.
 */
async function keyMoves(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
  undone?: UndoneRows,
): Promise<KeyMoves> {
  const moves: KeyMoves = { taken: new Map(), placed: new Map() }
  const ops = sql`${[...operationIds]}::uuid[]`
  const history = await sql<{
    id: string
    entity_id: string
    field: KeyField
    before: unknown
    after: unknown
    own: boolean
    in_operation: boolean
  }>`
    select id, entity_id, field, before, after, operation_id is not null as in_operation,
      coalesce(operation_id = any(${ops}), false) as own
    from change_log
    where entity_type = 'contact' and entity_id = any(${[...ids]}::uuid[])
      and field in ('phones', 'emails') and source is null
    order by entity_id, coalesce(recorded_at, occurred_at), id
  `.execute(trx)
  const edited = history.rows.filter((row) => row.in_operation && !row.own)
  const editedIds = [...new Set(edited.map((row) => row.entity_id))]
  const skipped = undone ?? (await undoneKeys(trx, editedIds, operationIds))
  const rows = history.rows.filter((row) => !skipped.has(row.id))
  const created = await sql<{ id: string }>`
    select entity_id as id from history_operation_created
    where entity_type = 'contact' and entity_id = any(${[...ids]}::uuid[])
      and operation_id = any(${ops})
  `.execute(trx)

  /** «Контакт/поле» → телефоны или email, которые сейчас стоят там из-за операций. */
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
      const value = first.has(place) ? first.get(place) : plainKeys(current.get(id))[field]
      placed.set(place, slotsIn(field, value))
    }
  }
  for (const { entity_id, field, before, after, own } of rows) {
    const place = `${entity_id}/${field}`
    const mine = placed.get(place) ?? new Set<string>()
    placed.set(place, mine)
    const [from, to] = [slotsIn(field, before), slotsIn(field, after)]
    for (const slot of from) {
      if (to.has(slot)) continue
      if (own && !mine.has(slot)) add(moves.taken, slot, entity_id)
      mine.delete(slot)
    }
    for (const slot of to) {
      if (from.has(slot)) continue
      if (own) mine.add(slot)
      else mine.delete(slot)
    }
  }
  for (const [place, slots] of placed) {
    const [id = ''] = place.split('/')
    for (const slot of slots) add(moves.placed, slot, id)
  }
  return moves
}

/**
 * У каких контактов сейчас есть телефоны и email `slots`: у живых, у тех, кого отмена операций
 * `operationIds` вернёт из корзины, и у `written` — чьи списки она меняет, даже в корзине.
 */
async function holdersOf(
  trx: Transaction<Database>,
  slots: Iterable<string>,
  operationIds: readonly string[],
  written: ReadonlySet<string>,
): Promise<Slots> {
  const keys: Record<KeyField, string[]> = { phones: [], emails: [] }
  for (const slot of slots) {
    const at = slot.indexOf(':')
    keys[slot.slice(0, at) as KeyField].push(slot.slice(at + 1))
  }
  const { rows } = await sql<{ field: KeyField; key: string; id: string; live: boolean }>`
    select k.field, k.key, c.id, c.deleted_at is null as live
    from (
      select 'phones' as field, phone_key as key, contact_id from contact_phone
      where phone_key = any(${keys.phones}::text[])
      union all
      select 'emails', email, contact_id from contact_email where email = any(${keys.emails}::text[])
    ) k
    join contact c on c.id = k.contact_id and c.merged_into_id is null
  `.execute(trx)
  const trashed = rows.flatMap((row) => (row.live ? [] : [row.id]))
  const returning = await returningFromTrash(trx, 'contact', trashed, operationIds)
  const holders: Slots = new Map()
  for (const { field, key, id, live } of rows) {
    if (live || returning.has(id) || written.has(id)) add(holders, `${field}:${key}`, id)
  }
  return holders
}

/** План контакта: что из телефонов и email к нему вернётся. */
interface Draft {
  plan: RecordPlan
  /** Телефоны и email (slotOf), которые вернёт план. */
  back: Map<KeyField, ReadonlySet<string>>
  /**
   * План кладёт контакт в корзину: созданный — целиком (null), возвращённый ключом — полем
   * `deletedAt`; иначе — undefined.
   */
  leaves: null | 'deletedAt' | undefined
}

function draftOf(plan: RecordPlan): Draft {
  const back: Draft['back'] = new Map()
  let leaves: Draft['leaves'] = plan.action.kind === 'trash' ? null : undefined
  if (plan.action.kind === 'revert') {
    for (const { field, value } of plan.action.values) {
      if (isKeyField(field)) back.set(field, slotsIn(field, value))
      if (field === 'deletedAt' && value !== null) leaves = field
    }
  }
  return { plan, back, leaves }
}

/**
 * Поле `field` (null — созданный контакт целиком, `deletedAt` — контакт остаётся живым) остаётся
 * как есть: номера не вернуть прежнему контакту.
 */
function block(draft: Draft, field: KeyField | 'deletedAt' | null): Draft {
  const { ref, items, action } = draft.plan
  const values = action.kind === 'revert' ? action.values.filter((v) => v.field !== field) : []
  return draftOf({
    ref,
    items: items.map((item) =>
      item.field === field && item.outcome === 'reverted'
        ? {
            ...item,
            outcome: 'skipped',
            reason: 'REFUSED',
            detail: 'CONTACT_KEY_NOT_RETURNED',
            ...(field === 'deletedAt' ? {} : { change: null }),
          }
        : item,
    ),
    action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
  })
}

/**
 * Подписи телефонов контакта `id`, которые он терял вместе с номером: {номер → подпись}. В истории
 * список номеров — без подписей, они рядом (change_log.phone_labels); берётся последняя известная.
 */
async function lostPhoneLabels(
  trx: Transaction<Database>,
  id: string,
): Promise<ReadonlyMap<string, string>> {
  const { rows } = await sql<{ phone: string; label: string }>`
    select distinct on (l.key) l.key as phone, l.value as label
    from change_log c, jsonb_each_text(c.phone_labels) l
    where c.entity_type = 'contact' and c.entity_id = ${id}::uuid and c.field = 'phones'
    order by l.key, coalesce(c.recorded_at, c.occurred_at) desc, c.id desc
  `.execute(trx)
  return new Map(rows.map(({ phone, label }) => [phone, label]))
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
  async settle(trx, plans, operationIds, undone) {
    let drafts = new Map(plans.map((plan) => [plan.ref.entityId, draftOf(plan)]))
    const active = [...drafts.values()].some(
      ({ back, leaves }) => back.size > 0 || leaves !== undefined,
    )
    if (!active) return [...plans]

    const { taken } = await keyMoves(trx, [...drafts.keys()], operationIds, undone)
    /** Телефон или email → кому он возвращается. */
    const wanted: Slots = new Map()
    for (const [id, { back }] of drafts) {
      for (const slots of back.values()) for (const slot of slots) add(wanted, slot, id)
    }
    const written = new Set([...drafts].flatMap(([id, { back }]) => (back.size > 0 ? [id] : [])))
    const holders = await holdersOf(trx, taken.keys(), operationIds, written)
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
      const back = draft?.back.get(slot.slice(0, slot.indexOf(':')) as KeyField)
      if (back) return back.has(slot)
      return draft?.leaves === undefined && (holders.get(slot)?.has(id) ?? false)
    }
    const others = (id: string, slots: Slots, slot: string) =>
      [...(slots.get(slot) ?? [])].filter((other) => other !== id && keeps(other, slot))
    /** Пропадёт ли телефон или email, если `id` его отдаст. */
    const lostFrom = (id: string, field: KeyField, slot: string): boolean =>
      field === 'phones'
        ? [...(taken.get(slot) ?? [])].some((giver) => !keeps(giver, slot))
        : others(id, holders, slot).length + others(id, wanted, slot).length === 0

    /** У прежних хозяев не вернулось: их строки «запись целиком» нужны и в предпросмотре. */
    const notReturned = new Set<string>()
    for (;;) {
      const blocked: [id: string, field: KeyField | 'deletedAt' | null][] = []
      for (const [id, { back, leaves }] of drafts) {
        for (const field of KEY_FIELDS) {
          // Что отнимает номер: возврат прежнего списка, а без него — корзина.
          const cause = back.has(field) ? field : leaves
          if (cause === undefined) continue
          const lost = (received.get(id) ?? []).filter(
            (slot) => slot.startsWith(`${field}:`) && !keeps(id, slot) && lostFrom(id, field, slot),
          )
          if (lost.length === 0) continue
          for (const slot of lost) for (const giver of taken.get(slot) ?? []) notReturned.add(giver)
          blocked.push([id, cause])
        }
      }
      if (blocked.length === 0) {
        return [...drafts].map(([id, { plan }]) => {
          if (!notReturned.has(id)) return plan
          const items = plan.items.map((item) =>
            item.field === null && item.outcome === 'skipped' ? { ...item, change: null } : item,
          )
          return { ...plan, items }
        })
      }
      drafts = new Map(drafts)
      for (const [id, field] of blocked) {
        drafts.set(id, block(drafts.get(id) as Draft, field))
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
      await updateContact(contactContext(trx, ctx), id, input, {
        inTrash: true,
        leaving: leavingEmails(input.emails ?? [], pending),
        ...(input.phones === undefined ? {} : { phoneLabels: await lostPhoneLabels(trx, id) }),
      }),
    )
  },
}

/** Какие из `emails` планы `pending` уберут у своих контактов. */
function leavingEmails(emails: readonly string[], pending: readonly RecordPlan[]): LeavingEmail[] {
  return pending.flatMap((plan) => {
    const { back: lists, leaves } = draftOf(plan)
    const back = lists.get('emails')
    if (back === undefined && leaves === undefined) return []
    return emails
      .filter((email) => !back?.has(slotOf('emails', email)))
      .map((email) => ({ contactId: plan.ref.entityId, email }))
  })
}
