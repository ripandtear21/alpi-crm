import { isDeepStrictEqual } from 'node:util'
import type { Database } from '@alpi/db'
import { can } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { diffFields, recordChanges } from '../../change-log/record.ts'
import { UUID } from '../../contacts/http.ts'
import { contactScopePredicate } from '../../contacts/scope.ts'
import { MAX_ROLE_LENGTH } from '../../deals/store.ts'
import {
  type UndoContext,
  type UndoFieldState,
  type UndoFieldValue,
  type UndoHandlerPart,
  UndoRefusal,
} from '../undo/registry.ts'
import { returningFromTrash } from '../undo/returning.ts'

// Люди сделки, которых возвращает отмена изменений ключа API: основной контакт (тикет crm-deals/20)
// и участники (тикет crm-integrations-api/30). Одна часть на оба поля: ключ мог сделать участника
// основным, и вернуть их по очереди нельзя — один контакт в сделке бывает только одним из двух.
//
// - Правила — те же, что у правки сделки (deals/deals.ts): контакт, которого в сделке сейчас нет, не
//   в корзине, не слит и в охвате изменения контактов откатывающего — иначе один отказ на все случаи,
//   CONTACT_NOT_FOUND; основной и участник сразу — CONTACT_IS_PARTICIPANT или CONTACT_IS_PRIMARY.
//   Прежнее «контакта нет» возвращается всегда.
// - Контакт, который отмена сама вернёт из корзины, предпросмотр считает вернувшимся.
// - Люди возвращаются раньше самой сделки (`beforeBase`): из корзины её не вернуть, пока там её
//   нынешний основной контакт (deals/deals.ts, restoreDeal).
// - Строки контактов держит блокировка порции (undo/locks.ts), строку сделки — план.

/** Участник, как в истории и ответах API (deals/store.ts, DealParticipantView). */
interface Participant {
  contactId: string
  role: string | null
}

interface People {
  primaryContactId: string | null
  participants: Participant[]
}

const FIELDS = ['primaryContactId', 'participants'] as const
type PeopleField = (typeof FIELDS)[number]

const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

function isParticipants(value: unknown): value is Participant[] {
  if (!Array.isArray(value)) return false
  const ids = new Set(value.map((p) => p?.contactId))
  return (
    ids.size === value.length &&
    value.every(
      (p) =>
        isId(p?.contactId) &&
        (p.role === null || (typeof p.role === 'string' && p.role.length <= MAX_ROLE_LENGTH)),
    )
  )
}

/** Основной контакт и участники сделок `ids` сейчас. */
async function peopleOf(
  trx: Transaction<Database>,
  ids: readonly string[],
): Promise<Map<string, People>> {
  const deals = await trx
    .selectFrom('deal')
    .select(['id', 'primary_contact_id'])
    .where('id', 'in', [...ids])
    .execute()
  // Порядок — как в ответе API (deals/store.ts, dealViews): история сравнивается с ним.
  const rows = await trx
    .selectFrom('deal_participant')
    .select(['deal_id', 'contact_id', 'role'])
    .where('deal_id', 'in', [...ids])
    .orderBy('created_at')
    .orderBy('contact_id')
    .execute()
  return new Map(
    deals.map((deal) => [
      deal.id,
      {
        primaryContactId: deal.primary_contact_id,
        participants: rows
          .filter((row) => row.deal_id === deal.id)
          .map((row) => ({ contactId: row.contact_id, role: row.role })),
      },
    ]),
  )
}

/** Люди сделки после возврата `values`; прежнее значение из истории не годится — null. */
function peopleAfter(now: People, values: readonly UndoFieldValue[]): People | null {
  const after = { ...now }
  for (const { field, value } of values) {
    if (field === 'primaryContactId') {
      if (value !== null && !isId(value)) return null
      after.primaryContactId = value
    } else if (isParticipants(value)) after.participants = value
    else return null
  }
  return after
}

/** Контакты, которых отмена поставит в сделку: новый основной и участники, которых в ней нет. */
function comers(now: People, after: People): string[] {
  const here = new Set([now.primaryContactId, ...now.participants.map((p) => p.contactId)])
  const { primaryContactId } = after
  return [
    ...(primaryContactId === null || primaryContactId === now.primaryContactId
      ? []
      : [primaryContactId]),
    ...after.participants.flatMap(({ contactId }) => (here.has(contactId) ? [] : [contactId])),
  ]
}

const seesContacts = (ctx: UndoContext) => can(ctx.access.permissions, 'contacts', 'view')

/** Какие из контактов `ids` откатывающий может поставить в сделку. */
async function available(
  trx: Transaction<Database>,
  ids: readonly string[],
  ctx: UndoContext,
  returning: ReadonlySet<string>,
): Promise<Set<string>> {
  if (ids.length === 0 || !seesContacts(ctx)) return new Set()
  const { read, write } = ctx.access.permissions.scopes.contacts
  const rows = await trx
    .selectFrom('contact')
    .select(['id', 'deleted_at'])
    .where('id', 'in', [...ids])
    .where((eb) => contactScopePredicate(eb, read, ctx.viewer))
    .where((eb) => contactScopePredicate(eb, write, ctx.viewer))
    .execute()
  return new Set(
    rows.filter((row) => row.deleted_at === null || returning.has(row.id)).map((row) => row.id),
  )
}

/** Почему поле `field` не вернуть; null — можно. */
function refusalOf(
  field: PeopleField,
  now: People,
  after: People,
  allowed: ReadonlySet<string>,
): string | null {
  const only = field === 'primaryContactId' ? { participants: [] } : { primaryContactId: null }
  if (comers(now, { ...after, ...only }).some((id) => !allowed.has(id))) return 'CONTACT_NOT_FOUND'
  if (!after.participants.some((p) => p.contactId === after.primaryContactId)) return null
  return field === 'primaryContactId' ? 'CONTACT_IS_PARTICIPANT' : 'CONTACT_IS_PRIMARY'
}

const isPeopleField = (field: string): field is PeopleField => FIELDS.some((f) => f === field)

export const DEAL_PEOPLE_UNDO_PART: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(FIELDS),
  beforeBase: true,
  async inspect(trx, records, ctx, operationIds, { lock }) {
    const people = await peopleOf(
      trx,
      records.map((r) => r.id),
    )
    const plans = records.flatMap(({ id, values }) => {
      const now = people.get(id)
      return now ? [{ id, values, now, after: peopleAfter(now, values) }] : []
    })
    const wanted = plans.flatMap(({ now, after }) => (after ? comers(now, after) : []))
    const returning = lock
      ? new Set<string>()
      : await returningFromTrash(trx, 'contact', wanted, operationIds)
    const allowed = await available(trx, wanted, ctx, returning)
    const hidden = seesContacts(ctx) ? {} : { hidden: true }
    return new Map(
      plans.map(({ id, values, now, after }) => [
        id,
        new Map(
          values.flatMap(({ field }): [string, UndoFieldState][] => {
            if (!isPeopleField(field)) return []
            const refusal = after ? refusalOf(field, now, after, allowed) : 'INVALID_VALUE'
            return [
              [field, { current: now[field], ...(refusal === null ? {} : { refusal }), ...hidden }],
            ]
          }),
        ),
      ]),
    )
  },
  async revert(trx, id, values, ctx) {
    const now = (await peopleOf(trx, [id])).get(id)
    if (!now) throw new UndoRefusal('DEAL_NOT_FOUND')
    const after = peopleAfter(now, values)
    if (!after) throw new UndoRefusal('INVALID_VALUE')
    if (isDeepStrictEqual(now, after)) return
    // Сверка считала, что вернутся оба поля; одно могло остаться из-за чужой правки.
    const allowed = await available(trx, comers(now, after), ctx, new Set())
    for (const { field } of values) {
      const refusal = isPeopleField(field) ? refusalOf(field, now, after, allowed) : null
      if (refusal !== null) throw new UndoRefusal(refusal)
    }
    const staying = after.participants.map((p) => p.contactId)
    await trx
      .deleteFrom('deal_participant')
      .where('deal_id', '=', id)
      .$if(staying.length > 0, (query) => query.where('contact_id', 'not in', staying))
      .execute()
    // Участники «Час оновлення» не сдвигают — как и на экране (deals.ts, changeParticipants).
    if (after.primaryContactId !== now.primaryContactId) {
      await trx
        .updateTable('deal')
        .set({ primary_contact_id: after.primaryContactId, updated_at: sql`now()` })
        .where('id', '=', id)
        .execute()
    }
    for (const { contactId, role } of after.participants) {
      const known = now.participants.find((p) => p.contactId === contactId)
      if (known?.role === role) continue
      const query = known
        ? trx
            .updateTable('deal_participant')
            .set({ role })
            .where('deal_id', '=', id)
            .where('contact_id', '=', contactId)
        : trx.insertInto('deal_participant').values({
            project_id: ctx.projectId,
            deal_id: id,
            contact_id: contactId,
            role,
            created_by: ctx.actorId,
          })
      await query.execute()
    }
    const written = (await peopleOf(trx, [id])).get(id) ?? after
    // Автор — тот, кто откатывает; операцию отката ставит триггер базы. Поля — списком на месте: его
    // читает проверка названий полей (apps/web/src/test/api-history-fields.ts).
    await recordChanges(
      { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
      { type: 'deal', id },
      diffFields(now, written, ['primaryContactId', 'participants']),
    )
  },
}
