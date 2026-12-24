import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType, raiseIssue } from './links.ts'

// Созданное в CRM у сделки, которую Pipedrive перенёс в другой проект (тикет crm-pipedrive-sync/42).
// Записи из Pipedrive едут за сделкой, а эти остаются у прежней копии в корзине. Чтобы очистка корзины
// не стёрла их молча, у копии открыта проблема CRM_RECORDS_LEFT: пока она открыта, плановая очистка
// (trash/purgers.ts) копию не трогает. Закрывает её человек (status-routes.ts), возврат копии из корзины
// или окончательное удаление рукой.

export const CRM_RECORDS_LEFT = 'CRM_RECORDS_LEFT'

/**
 * Сущность проблемы: её `pipedrive_id` — id сделки CRM, а не номер Pipedrive. Проблема держит копию, а
 * номер после переезда — уже у другой; и ночная сверка не перечитывает сделку из-за неё.
 */
export const DEAL_COPY = 'deal_copy'

/** Сколько живых записей сделки создано в CRM: ссылки Pipedrive у них нет. */
export interface LeftRecords {
  notes: number
  tasks: number
  files: number
  products: number
  participants: number
  /** Значения своих полей CRM: поля нет в Pipedrive. */
  fields: number
}

/** У строки `r` нет ссылки Pipedrive ни одного из типов `types`. */
const madeInCrm = (...types: PipedriveEntityType[]) => sql`not exists (
  select from external_link l
  where l.project_id = r.project_id and l.source = ${PIPEDRIVE_SOURCE}
    and l.entity_type in (${sql.join(types)}) and l.entity_id = r.id::text
)`

/** Созданное в CRM у сделок `dealIds` — одним запросом: id сделки → числа. */
export async function leftRecords(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, LeftRecords>> {
  if (dealIds.length === 0) return new Map()
  const own = sql`r.project_id = d.project_id and r.deal_id = d.id`
  const { rows } = await sql<LeftRecords & { id: string }>`
    select d.id,
      (select count(*)::int from note r
        where ${own} and r.deleted_at is null and ${madeInCrm('note')}) as notes,
      (select count(*)::int from task r
        where ${own} and r.deleted_at is null and ${madeInCrm('task')}) as tasks,
      (select count(*)::int from file r
        where ${own} and r.deleted_at is null and ${madeInCrm('file')}) as files,
      (select count(*)::int from deal_product r
        where ${own} and ${madeInCrm('deal_product', 'deal_product_field')}) as products,
      (select count(*)::int from deal_participant r
        where ${own} and ${madeInCrm('deal_participant')}) as participants,
      (select count(*)::int from field_definition r
        where r.project_id = d.project_id and r.entity = 'deal' and d.custom ? r.code
          and ${madeInCrm('field')}) as fields
    from deal d where d.id = any(${[...dealIds]}::uuid[])
  `.execute(db)
  return new Map(rows.map(({ id, ...left }) => [id, left]))
}

/** Копия `dealId` ушла из проекта в другой: открывает проблему, если у неё осталось созданное в CRM. */
export async function raiseLeft(
  trx: Transaction<Database>,
  projectId: string,
  dealId: string,
): Promise<void> {
  const left = (await leftRecords(trx, [dealId])).get(dealId)
  if (!left || Object.values(left).every((n) => n === 0)) return
  await raiseIssue(trx, {
    entity: DEAL_COPY,
    pipedriveId: dealId,
    projectId,
    code: CRM_RECORDS_LEFT,
    blocking: false,
  })
}

/** Копии `dealIds` вернулись из корзины или стёрты рукой: проблема закрывается. */
export async function resolveLeft(db: Kysely<Database>, dealIds: readonly string[]): Promise<void> {
  await db
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('entity', '=', DEAL_COPY)
    .where('pipedrive_id', 'in', [...dealIds])
    .where('code', '=', CRM_RECORDS_LEFT)
    .where('resolved_at', 'is', null)
    .execute()
}

/** Сделку `deal` держит в корзине открытая проблема CRM_RECORDS_LEFT. */
export const heldInTrash = sql<boolean>`exists (
  select from pipedrive_issue i
  where i.entity = ${DEAL_COPY} and i.pipedrive_id = deal.id::text and i.code = ${CRM_RECORDS_LEFT}
    and i.project_id = deal.project_id and i.resolved_at is null
)`

/**
 * Человек закрывает проблему `issueId` проекта. null — в проекте такой нет; `closed` — закрыта сейчас,
 * а не раньше.
 */
export async function closeLeft(
  db: Kysely<Database>,
  projectId: string,
  issueId: string,
): Promise<{ dealId: string; closed: boolean } | null> {
  const issue = await db
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'resolved_at'])
    .where('id', '=', issueId)
    .where('project_id', '=', projectId)
    .where('code', '=', CRM_RECORDS_LEFT)
    .forUpdate()
    .executeTakeFirst()
  if (!issue) return null
  if (issue.resolved_at === null) await resolveLeft(db, [issue.pipedrive_id])
  return { dealId: issue.pipedrive_id, closed: issue.resolved_at === null }
}
