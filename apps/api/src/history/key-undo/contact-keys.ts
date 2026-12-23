import type { Database } from '@alpi/db'
import { normalizeEmail, normalizePhone } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { updateContact } from '../../contacts/contacts.ts'
import { keysOfContacts, plainKeys } from '../../contacts/keys.ts'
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
//   одним телефоном правка не создаёт. Ключ перенёс номер с одного контакта на другой — сначала
//   откатывается тот, у кого номер сейчас (`order`), иначе номер пропал бы у обоих.

type KeyField = 'phones' | 'emails'

const NORMALIZE = { phones: normalizePhone, emails: normalizeEmail }

/** Прежний список годится: каждый ключ — в том виде, в каком его записала бы правка. */
const validKeys = (field: KeyField, value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((key) => typeof key === 'string' && NORMALIZE[field](key) === key)

const isKeyField = (field: string): field is KeyField => field === 'phones' || field === 'emails'

/** Чужой живой контакт с телефоном, который возвращается контакту `contactId`. */
interface Holder {
  contactId: string
  holderId: string
  /** Этот же откат уберёт контакт в корзину: его создали откатываемые операции. */
  removed: boolean
  /** Этот же откат вернёт ему список без этого номера, если вернёт его телефоны. */
  released: boolean
}

/** У кого сейчас телефоны `wanted` и освободит ли их откат операций `operationIds`. */
async function phoneHolders(
  trx: Transaction<Database>,
  wanted: readonly { contactId: string; phone: string }[],
  operationIds: readonly string[],
): Promise<Holder[]> {
  if (wanted.length === 0) return []
  const ops = sql`${[...operationIds]}::uuid[]`
  const at = (alias: string) => sql.raw(`coalesce(${alias}.recorded_at, ${alias}.occurred_at)`)
  const { rows } = await sql<Holder>`
    select w.contact_id as "contactId", c.id as "holderId", exists (
      select from history_operation_created h
      where h.entity_type = 'contact' and h.entity_id = c.id and h.operation_id = any(${ops})
        and not exists (
          select from change_log e
          where e.entity_type = 'contact' and e.entity_id = c.id and e.source is null
            and ${at('e')} > h.created_at
            and (e.operation_id is null or not e.operation_id = any(${ops}))
        )
    ) as removed, coalesce((
      select not f.before @> to_jsonb(w.phone) and not exists (
        select from change_log e
        where e.entity_type = 'contact' and e.entity_id = c.id and e.field = 'phones'
          and e.source is null and ${at('e')} >= ${at('f')}
          and (e.operation_id is null or not e.operation_id = any(${ops}))
      )
      from change_log f
      where f.entity_type = 'contact' and f.entity_id = c.id and f.field = 'phones'
        and f.source is null and f.operation_id = any(${ops})
      order by ${at('f')}, f.id
      limit 1
    ), false) as released
    from unnest(${wanted.map((w) => w.contactId)}::uuid[], ${wanted.map((w) => w.phone)}::text[])
      as w (contact_id, phone)
    join contact_phone k on k.phone = w.phone and k.contact_id <> w.contact_id
    join contact c on c.id = k.contact_id and c.deleted_at is null and c.merged_into_id is null
    order by c.id
  `.execute(trx)
  return rows
}

/** Телефоны, которые откат операций `operationIds` вернёт контактам `ids`. */
async function wantedPhones(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<{ contactId: string; phone: string }[]> {
  const { rows } = await sql<{ entity_id: string; before: unknown }>`
    select distinct on (entity_id) entity_id, before
    from change_log
    where entity_type = 'contact' and field = 'phones' and source is null
      and entity_id = any(${[...ids]}::uuid[])
      and operation_id = any(${[...operationIds]}::uuid[])
    order by entity_id, coalesce(recorded_at, occurred_at), id
  `.execute(trx)
  return rows.flatMap((row) =>
    validKeys('phones', row.before)
      ? row.before.map((phone) => ({ contactId: row.entity_id, phone }))
      : [],
  )
}

/**
 * Каким контактам телефоны `wanted` вернуть нельзя: номер у другого, и откат его не освободит. Для
 * предпросмотра — в нём ещё ничего не сделано: номер освободится, если откат уберёт того, у кого он
 * сейчас, или вернёт ему прежние телефоны, а им, в свою очередь, никто не мешает. Номера по кругу
 * (ключ поменял их местами) не освобождает никто.
 */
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

export const CONTACT_KEYS_UNDO_PART: UndoHandlerPart = {
  entityType: 'contact',
  fields: new Set<KeyField>(['phones', 'emails']),
  async inspect(trx, records, _ctx, operationIds, { lock }) {
    const current = await keysOfContacts(
      trx,
      records.map((r) => r.id),
    )
    const wanted = records.flatMap(({ id, values }) =>
      values.flatMap(({ field, value }) =>
        field === 'phones' && validKeys(field, value)
          ? value.map((phone) => ({ contactId: id, phone }))
          : [],
      ),
    )
    // При откате тот, кто освобождает номер, уже обработан: у кого он есть сейчас, у того и останется.
    const taken = lock
      ? new Set((await phoneHolders(trx, wanted, operationIds)).map((h) => h.contactId))
      : await keepPhones(trx, wanted, operationIds)
    return new Map(
      records.map(({ id, values }) => [
        id,
        new Map(
          values.flatMap(({ field, value }): [string, UndoFieldState][] => {
            if (!isKeyField(field)) return []
            const refusal = !validKeys(field, value)
              ? 'INVALID_VALUE'
              : field === 'phones' && taken.has(id)
                ? 'PHONE_TAKEN'
                : undefined
            return [
              [
                field,
                {
                  current: plainKeys(current.get(id))[field],
                  ...(refusal === undefined ? {} : { refusal }),
                },
              ],
            ]
          }),
        ),
      ]),
    )
  },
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
  async revert(trx, id, values, ctx) {
    const input: Partial<Record<KeyField, string[]>> = {}
    for (const { field, value } of values) {
      if (!isKeyField(field) || !validKeys(field, value)) {
        throw new Error(`откат контакта: поле ${field} не сверено`)
      }
      input[field] = [...new Set(value)]
    }
    refused(await updateContact(contactContext(trx, ctx), id, input))
  },
}
