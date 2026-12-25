import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType, raiseIssue } from './links.ts'

// Созданное в CRM у сделки, которую Pipedrive перенёс в другой проект (тикет crm-pipedrive-sync/42).
// Записи из Pipedrive едут за сделкой, а эти остаются у прежней копии в корзине. Чтобы очистка корзины
// не стёрла их молча, у копии открыта проблема CRM_RECORDS_LEFT: пока она открыта, плановая очистка
// (trash/purgers.ts) копию не трогает. Закрывает её человек (status-routes.ts), возврат копии из корзины
// или окончательное удаление рукой.
//
// Файл, приложенный в CRM к задаче из Pipedrive (тикет 46), остаётся у прежней копии задачи: у сделки он
// считается среди файлов, а саму такую задачу плановая очистка не стирает (tasksWithCrmFiles).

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
  /** Файлы сделки и её задач. */
  files: number
  products: number
  participants: number
  /** Значения своих полей CRM: поля нет в Pipedrive. */
  fields: number
}

/** Типы ссылок Pipedrive у этих записей (`deal_product_field` — строка товара из поля сделки). */
const LINKED: PipedriveEntityType[] = [
  'note',
  'task',
  'file',
  'deal_product',
  'deal_product_field',
  'deal_participant',
  'field',
]

const count = (kind: keyof LeftRecords) =>
  sql`(count(*) filter (where o.kind = ${kind}::text))::int`

/**
 * Созданное в CRM у сделок `dealIds` — одним запросом: id сделки → числа. Сначала записи сделок с id
 * готовым текстом, потом ссылки по этому списку: сравнение `entity_id = r.id::text` под row-level
 * security в условие индекса external_link_record_idx не попадает, и читались бы все ссылки проекта
 * (план — left-records-plan.test.ts).
 */
export async function leftRecords(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, LeftRecords>> {
  if (dealIds.length === 0) return new Map()
  const ids = sql`any(${[...dealIds]}::uuid[])`
  const { rows } = await sql<LeftRecords & { id: string }>`
    with record as materialized (
      select deal_id, 'notes' as kind, id::text as id from note
        where deal_id = ${ids} and deleted_at is null
      union all select deal_id, 'tasks', id::text from task
        where deal_id = ${ids} and deleted_at is null
      union all select deal_id, 'files', id::text from file
        where deal_id = ${ids} and deleted_at is null
      union all select t.deal_id, 'files', f.id::text
        from task t join file f on f.task_id = t.id
        where t.deal_id = ${ids} and f.deleted_at is null
          and num_nonnulls(t.deleted_by, t.deleted_by_api_key_id) = 0
      union all select deal_id, 'products', id::text from deal_product where deal_id = ${ids}
      union all select deal_id, 'participants', id::text from deal_participant
        where deal_id = ${ids}
      union all select d.id, 'fields', f.id::text
        from deal d join field_definition f on f.project_id = d.project_id
        where d.id = ${ids} and f.entity = 'deal' and d.custom ? f.code
    ),
    linked as materialized (
      select l.entity_id from external_link l
      where l.source = ${PIPEDRIVE_SOURCE} and l.entity_type in (${sql.join(LINKED)})
        and l.entity_id = any(array(select r.id from record r))
    ),
    own as (
      select r.deal_id, r.kind from record r
      where not exists (select from linked l where l.entity_id = r.id)
    )
    select d.id, ${count('notes')} as notes, ${count('tasks')} as tasks,
      ${count('files')} as files, ${count('products')} as products,
      ${count('participants')} as participants, ${count('fields')} as fields
    from deal d left join own o on o.deal_id = d.id
    where d.id = ${ids}
    group by d.id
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

/**
 * Задачи проекта транзакции, убранные синхронизацией в корзину раньше `cutoff`, у которых остались живые
 * файлы, приложенные в CRM: плановая очистка их не стирает, иначе файл пропал бы молча. Стереть или
 * вернуть такую задачу может человек из корзины. Ссылки — по готовому списку id (leftRecords).
 */
export async function tasksWithCrmFiles(
  trx: Transaction<Database>,
  cutoff: Date,
): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    with attached as materialized (
      select t.id as task_id, f.id::text as id
      from task t join file f on f.task_id = t.id
      where t.deleted_at < ${cutoff} and f.deleted_at is null
        and num_nonnulls(t.deleted_by, t.deleted_by_api_key_id) = 0
    ),
    linked as materialized (
      select l.entity_id from external_link l
      where l.source = ${PIPEDRIVE_SOURCE} and l.entity_type = 'file'
        and l.entity_id = any(array(select a.id from attached a))
    )
    select distinct a.task_id as id from attached a
    where not exists (select from linked l where l.entity_id = a.id)
  `.execute(trx)
  return rows.map((row) => row.id)
}

/** Открытая проблема CRM_RECORDS_LEFT `i`. */
const openLeft = sql`i.entity = ${DEAL_COPY} and i.code = ${CRM_RECORDS_LEFT}
  and i.resolved_at is null`

/** У сделки `deal` запроса открыта проблема CRM_RECORDS_LEFT. */
export const holdsLeft = sql<boolean>`exists (
  select from pipedrive_issue i where ${openLeft} and i.pipedrive_id = deal.id::text
)`

/**
 * Сделки проекта транзакции, которые очистка корзины не стирает: проблема CRM_RECORDS_LEFT открыта у
 * самой сделки или у слитой в неё — та стирается вместе с ней.
 */
export async function heldInTrash(trx: Transaction<Database>): Promise<Set<string>> {
  const { rows } = await sql<{ id: string }>`
    with recursive held(id) as (
      select i.pipedrive_id::uuid from pipedrive_issue i where ${openLeft}
      union
      select d.merged_into_id from deal d join held on held.id = d.id
      where d.merged_into_id is not null
    )
    select id from held
  `.execute(trx)
  return new Set(rows.map((row) => row.id))
}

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
