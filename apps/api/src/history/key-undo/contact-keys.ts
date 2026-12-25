import type { Database } from '@alpi/db'
import { normalizeEmail, phoneKey, phoneText } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { updateContact } from '../../contacts/contacts.ts'
import { keysOfContacts, plainKeys } from '../../contacts/keys.ts'
import type { LeavingEmail } from '../../contacts/match.ts'
import type { RecordPlan } from '../undo/engine.ts'
import { contactContext, refused } from '../undo/records.ts'
import type { UndoFieldState, UndoHandlerPart } from '../undo/registry.ts'
import { type FoundUndone, returningFromTrash } from '../undo/returning.ts'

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

interface KeyRow {
  id: string
  entity_id: string
  field: KeyField
  before: unknown
  after: unknown
  own: boolean
  /** Строка операции, которую отменили, или самой отмены. */
  withdrawn: boolean
}

/** История телефонов и email контактов: из неё movesOf считает, что забрали и поставили операции. */
interface KeyHistory {
  rows: KeyRow[]
  /** Контакты, созданные операциями. */
  createdIds: string[]
  /** Телефоны и email созданных контактов сейчас. */
  current: Awaited<ReturnType<typeof keysOfContacts>>
}

async function keyHistory(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<KeyHistory> {
  const ops = sql`${[...operationIds]}::uuid[]`
  const { rows } = await sql<KeyRow>`
    select c.id, c.entity_id, c.field, c.before, c.after,
      coalesce(c.operation_id = any(${ops}), false) as own,
      coalesce(o.undone_by is not null or o.kind = 'undo', false) as withdrawn
    from change_log c
    left join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
    where c.entity_type = 'contact' and c.entity_id = any(${[...ids]}::uuid[])
      and c.field in ('phones', 'emails') and c.source is null
    order by c.entity_id, coalesce(c.recorded_at, c.occurred_at), c.id
  `.execute(trx)
  const created = await sql<{ id: string }>`
    select entity_id as id from history_operation_created
    where entity_type = 'contact' and entity_id = any(${[...ids]}::uuid[])
      and operation_id = any(${ops})
  `.execute(trx)
  const createdIds = created.rows.map((row) => row.id)
  return { rows, createdIds, current: await keysOfContacts(trx, createdIds) }
}

/**
 * Что операции забрали и поставили. Строки `skipped` пропускаются: номер, который убрала и вернула
 * отменённая позже операция, остаётся за отменяемыми.
 */
function movesOf(
  { rows: all, createdIds, current }: KeyHistory,
  skipped: (row: KeyRow) => boolean = () => false,
): KeyMoves {
  const moves: KeyMoves = { taken: new Map(), placed: new Map() }
  const rows = all.filter((row) => !skipped(row))
  /** «Контакт/поле» → телефоны или email, которые сейчас стоят там из-за операций. */
  const placed = new Map<string, Set<string>>()
  // Контакт, созданный операциями: его первые номера — от них. Создание в историю их не пишет: это
  // `before` первой правки, а правок нет — номера сейчас.
  const first = new Map<string, unknown>()
  for (const { entity_id, field, before } of rows) {
    const place = `${entity_id}/${field}`
    if (!first.has(place)) first.set(place, before)
  }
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
 * `operationIds` вернёт из корзины, и у `written` — чьи списки она меняет, даже в корзине. `found` —
 * отменённые позже строки, уже найденные у контактов порции.
 */
async function holdersOf(
  trx: Transaction<Database>,
  slots: Iterable<string>,
  operationIds: readonly string[],
  written: ReadonlySet<string>,
  found: FoundUndone,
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
  const returning = await returningFromTrash(trx, 'contact', trashed, operationIds, found)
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
    const history = await keyHistory(
      trx,
      rows.map((row) => row.id),
      operationIds,
    )
    // Какие отменённые операции не мешают, здесь ещё неизвестно (undone.ts — уже по группам порции):
    // группа берётся с запасом — и со строками всех отменённых, и без них. У одного контакта они могут
    // мешать, а у другого нет, поэтому прежние хозяева и новые берутся из обоих расчётов сразу. Лишний
    // контакт в группе решения не меняет, а без нужного номер не вернулся бы или пропал.
    const variants = [movesOf(history)]
    if (history.rows.some((row) => row.withdrawn && !row.own)) {
      variants.push(movesOf(history, (row) => row.withdrawn && !row.own))
    }
    // Общий номер объединяет группы всех, у кого его забрали и кому поставили.
    const groups = new Map<string, Set<string>>()
    const groupOf = (id: string) => {
      const group = groups.get(id) ?? new Set([id])
      groups.set(id, group)
      return group
    }
    for (const slot of new Set(variants.flatMap(({ taken }) => [...taken.keys()]))) {
      const [first = '', ...rest] = variants.flatMap(({ taken, placed }) => [
        ...(taken.get(slot) ?? []),
        ...(placed.get(slot) ?? []),
      ])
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

    const ids = new Set(drafts.keys())
    const history = await keyHistory(trx, [...ids], operationIds)
    const { taken } = movesOf(history, (row) => undone.has(row.id))
    /** Телефон или email → кому он возвращается. */
    const wanted: Slots = new Map()
    for (const [id, { back }] of drafts) {
      for (const slots of back.values()) for (const slot of slots) add(wanted, slot, id)
    }
    const written = new Set([...drafts].flatMap(([id, { back }]) => (back.size > 0 ? [id] : [])))
    const holders = await holdersOf(trx, taken.keys(), operationIds, written, { ids, undone })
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
