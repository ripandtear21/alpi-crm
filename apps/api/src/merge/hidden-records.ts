import { can } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'
import { dealInScope } from '../deals/scope.ts'
import { registrationInScope } from '../registrations/scope.ts'
import { type MergeActor, type MovedItem, moved, skipped, type UndoSkip } from './registry.ts'

// Чужие сделки и заявки контакта в ответах слияния (тикет crm-deals/30; .scratch/crm-mvp/spec.md,
// 13.0.5, пункт 27). Контакт виден и его владельцу, а сделки контакта — только по своему охвату.
// Слияние переносит все сделки, заявки и просмотры, поэтому ответ говорит о закрытых от роли только,
// что они есть: без id, числа и названий. Задачи — так же, merge/tasks.ts.

/** Сделки в предпросмотре. */
export interface DealCounts {
  /** Сделки, где слитый основной, и сделки, где он участник, — из тех, которые пользователь видит. */
  deals: number
  participations: number
  /** Перейдут и закрытые от него; сколько их, ответ не говорит. */
  dealsHidden: boolean
}

const DEAL_KINDS: readonly string[] = ['deal', 'deal_participant', 'survivor_participant']

const itemIds = (items: readonly MovedItem[]) => [
  ...new Set(items.flatMap((item) => (item.itemId ? [item.itemId] : []))),
]

/** Какие из сделок `ids` в охвате чтения сделок пользователя; стёртых здесь нет. */
async function visibleDealIds(actor: MergeActor, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0 || !can(actor.permissions, 'deals', 'view')) return new Set()
  const rows = await actor.db
    .selectFrom('deal')
    .select('id')
    .where('id', 'in', [...ids])
    .where(dealInScope(sql.ref('deal.owner_id'), actor.permissions.scopes.deals.read, actor.viewer))
    .execute()
  return new Set(rows.map((row) => row.id))
}

export async function dealCounts(
  actor: MergeActor,
  items: readonly MovedItem[],
): Promise<DealCounts> {
  const deals = items.filter((item) => item.kind === 'deal' || item.kind === 'deal_participant')
  const visible = await visibleDealIds(actor, itemIds(deals))
  const seen = (kind: string) =>
    deals.filter((item) => item.kind === kind && visible.has(item.itemId ?? '')).length
  return {
    deals: seen('deal'),
    participations: seen('deal_participant'),
    dealsHidden: deals.some((item) => !visible.has(item.itemId ?? '')),
  }
}

/** Какие из заявок или просмотров `ids` видны пользователю — по правилу registrations/scope.ts. */
async function visibleRegistrationIds(
  actor: MergeActor,
  table: 'registration' | 'webinar_view',
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const inScope: RawBuilder<unknown> = can(actor.permissions, 'deals', 'view')
    ? registrationInScope(actor.permissions.scopes.deals.read, actor.viewer)
    : sql`false`
  const { rows } = await (table === 'registration'
    ? sql<{ id: string }>`
        select r.id from registration r left join deal d on d.id = r.deal_id
        where r.id = any(${[...ids]}::uuid[]) and ${inScope}`
    : sql<{ id: string }>`
        select v.id from webinar_view v
        left join registration r on r.id = v.registration_id
        left join deal d on d.id = r.deal_id
        where v.id = any(${[...ids]}::uuid[]) and (v.registration_id is null or ${inScope})`
  ).execute(actor.db)
  return new Set(rows.map((row) => row.id))
}

/** Строка итога отката вместо сделок, заявок и просмотров, закрытых от роли: без id и числа. */
export const HIDDEN_RECORD = skipped(moved('hidden_record', {}), 'changed')

/**
 * Невернувшиеся сделки, заявки и просмотры для ответа отката слияния контактов: закрытые от роли —
 * одной строкой `hidden_record`. У стёртой записи охвата уже не узнать: её называют только тому, кто
 * видит все сделки.
 */
export async function visibleRecordSkips(
  actor: MergeActor,
  skips: readonly UndoSkip[],
): Promise<UndoSkip[]> {
  const of = (kinds: readonly string[]) => itemIds(skips.filter((s) => kinds.includes(s.kind)))
  const deals = await visibleDealIds(actor, of(DEAL_KINDS))
  const registrations = await visibleRegistrationIds(actor, 'registration', of(['registration']))
  const views = await visibleRegistrationIds(actor, 'webinar_view', of(['webinar_view']))
  const seesAll =
    can(actor.permissions, 'deals', 'view') && actor.permissions.scopes.deals.read === 'all'
  const shown = (skip: UndoSkip): boolean => {
    const ids = DEAL_KINDS.includes(skip.kind)
      ? deals
      : skip.kind === 'registration'
        ? registrations
        : skip.kind === 'webinar_view'
          ? views
          : null
    return ids === null || ids.has(skip.itemId ?? '') || (seesAll && skip.reason === 'gone')
  }
  const visible = skips.filter(shown)
  return visible.length === skips.length ? visible : [...visible, HIDDEN_RECORD]
}
