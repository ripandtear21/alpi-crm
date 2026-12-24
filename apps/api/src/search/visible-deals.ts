import type { Database } from '@alpi/db'
import { SCOPES, type Scope } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { pipedriveLinked } from '../contacts/contacts.ts'
import { likePattern } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import type { Viewer } from '../roles/scope.ts'
import { CONTACT_NAME, GROUP_SIZE } from './match.ts'
import type { SearchQuery } from './search.ts'

// Полный поиск сделок по тексту у роли со списком воронок (тикет crm-build/33). Похожих на запрос во всём
// проекте — десятки тысяч, а роли видна малая часть: обычный запрос (search.ts) перебирает всех
// похожих и только потом отбрасывает чужие. Здесь наоборот: сначала видимые сделки, а похожесть —
// только у них и у их контактов. Выдача и порядок те же (search.test.ts).

/**
 * Больше видимых сделок — обычный запрос. Считаются сделки, видимые роли, а не все сделки воронки. До
 * предела новый путь по замеру укладывается в 200 мс; выше растёт и он, и цена самой проверки: она
 * читает до `FEW_DEALS + 1` сделок, прежде чем уступить обычному запросу (тикет crm-build/33, «Скорость»).
 */
export const FEW_DEALS = 5_000

/** Сделка группы выдачи: столбцы DEAL_COLUMNS (search.ts). */
export interface DealRow {
  id: string
  title: string
  status: string
  archived_at: Date | string | null
  primary_contact_id: string | null
}

/**
 * Первые строки группы сделок. `byContact` — ищется и имя основного контакта (dealsByNameQuery),
 * иначе только название (dealsQuery). null — видимых сделок больше `limit`. Порог похожести
 * (setSimilarityThreshold) ставит вызывающий.
 */
export async function visibleDeals(
  db: Kysely<Database>,
  query: SearchQuery,
  scopes: { deals: Scope; contacts: Scope | null },
  viewer: Viewer,
  { byContact, limit = FEW_DEALS }: { byContact: boolean; limit?: number },
): Promise<DealRow[] | null> {
  const pattern = query.kind === 'text' ? query.pattern : likePattern(query.q)
  const linked = query.pipedriveId === null ? null : pipedriveLinked('deal', query.pipedriveId)
  // Видимых слишком много — сравнений нет, запрос только считает.
  const few = sql`(select n from size) <= ${limit}`
  let found = sql`select id, word_similarity(${query.q}, title) as rank from visible
    where ${few} and (title ilike ${pattern} or ${query.q} <% title)`
  if (linked !== null) {
    // Сделка по номеру Pipedrive — первой: у обычных запросов так же.
    const rank = byContact ? sql`2` : sql`word_similarity(${query.q}, title)`
    found = sql`${found} union all select id, ${rank} from visible where ${few} and id in ${linked}`
  }
  let contacts = sql``
  if (byContact && scopes.contacts !== null) {
    const scope = scopes.contacts
    // MATERIALIZED: иначе планировщик считает похожесть у всех контактов проекта.
    contacts = sql`, near as materialized (
      select id, ${CONTACT_NAME} as name from contact
      where id in (select primary_contact_id from visible where ${few})
        and deleted_at is null and merged_into_id is null
    ), similar_contact as materialized (
      select id, word_similarity(${query.q}, name) as rank from near
      where name ilike ${pattern} or ${query.q} <% name
    )`
    // Видимая сделка сама открывает свой основной контакт охвату контактов не уже её (DEAL_RULE,
    // contacts/scope.ts); у более узкого охвата правило контакта проверяется — только у похожих.
    const allowed =
      SCOPES.indexOf(scope) >= SCOPES.indexOf(scopes.deals)
        ? sql`true`
        : sql`c.id in ${db
            .selectFrom('contact')
            .select('id')
            .where('id', 'in', sql<string>`(select id from similar_contact)`)
            .where((eb) => contactScopePredicate(eb, scope, viewer))}`
    found = sql`${found} union all
      select v.id, c.rank from similar_contact c join visible v on v.primary_contact_id = c.id
      where ${allowed}`
  }
  const first = !byContact && linked !== null ? sql`v.id in ${linked}` : sql`false`
  const { rows } = await sql<{ n: number } & (DealRow | { [column in keyof DealRow]: null })>`
    with visible as materialized (
      select id, title, status, archived_at, primary_contact_id from deal
      where deleted_at is null and merged_into_id is null
        and ${dealInScope(dealColumns(), scopes.deals, viewer)}
      limit ${limit + 1}
    ), size as materialized (select count(*)::int as n from visible)${contacts},
    found as (${found})
    select size.n, r.* from size left join (
      select v.id, v.title, v.status, v.archived_at, v.primary_contact_id, f.rank, ${first} as linked
      from (select id, max(rank) as rank from found group by id) f join visible v on v.id = f.id
      order by linked desc, f.rank desc, v.title, v.id limit ${GROUP_SIZE + 1}
    ) r on true
    order by r.linked desc, r.rank desc, r.title, r.id`.execute(db)
  if ((rows[0]?.n ?? 0) > limit) return null
  return rows.flatMap((row) => {
    if (row.id === null) return []
    const { id, title, status, archived_at, primary_contact_id } = row
    return [{ id, title, status, archived_at, primary_contact_id }]
  })
}
