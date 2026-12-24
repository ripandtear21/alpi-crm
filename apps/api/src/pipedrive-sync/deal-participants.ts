import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { PIPEDRIVE_REQUESTS_PER_SECOND } from '../pipedrive-filters/client.ts'
import { trashedBySomeone } from '../trash/mark.ts'
import { withSyncProject } from './context.ts'
import { isNotFound, type LoadClient } from './entities.ts'
import {
  newIssues,
  PARTICIPANT_ENTITY,
  PENDING_LINK,
  type PendingIssues,
  withIssues,
} from './issues.ts'
import {
  findLinked,
  PIPEDRIVE_SOURCE,
  type PipedriveIssue,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import { optionalIdSchema, parse, pipedriveIdSchema } from './pd-schema.ts'
import { projectIds, trashedBySync } from './trash-links.ts'

// Участники сделок из Pipedrive (тикет crm-pipedrive-sync/36; прежнее «участники не переносятся»
// отменено 2026-12-24, 13.0.5).
//
// - Списком участников Pipedrive не отдаёт: на каждую сделку — свой запрос, 10 единиц лимита
//   (docs/research/pipedrive-sync.md, раздел 2). Спрашиваются только сделки, где участников больше
//   одного (`participants_count`) или их число неизвестно: единственный участник — основной контакт.
//   Сделка без основного контакта спрашивается и с одним участником.
// - Ответы — свой список архива `deal_participants`: одна строка на сделку (DealParticipants), и у
//   той, которую не спрашивали. Продолжение загрузки спрашивает только сделки, которых в списке нет.
//   В строке только номера: имена и телефоны участников в ней не нужны, они — в списке персон. Участник
//   не той формы — null вместо номера: загрузка не встаёт, а сделка — в ошибках записи (FORMAT).
// - Основной контакт участником не пишется (как в CRM, 0010_deals). Роли Pipedrive не отдаёт —
//   пустая; роль, которую задали в CRM, не трогается.
// - Своя строка — та, на которую ведёт ссылка `deal_participant` (`<сделка>:<персона>`): Pipedrive
//   участника убрал — уходит она и ссылка. Строка без ссылки добавлена в CRM и остаётся, даже если тот
//   же человек потом появился и пропал в Pipedrive.
// - Участника, которого убрали в CRM (change_log), синхронизация не возвращает.
// - Контакта участника в проекте сделки нет — блокирующая PENDING_LINK с id сделки; остальные
//   участники пишутся. Ту же проблему открывает опрос, если Pipedrive не отдал участников сделки: ночная
//   сверка спросит их снова. Контакт в корзине CRM — не участник и не ожидание, если его
//   убрал человек; убрала синхронизация — ожидание: контакт, живой в Pipedrive, возвращается (тикет 39).
// - Запись — withSyncProject: «Час оновлення» сделки не сдвигается, событий и журнала нет.

/** Единиц лимита на сделку. */
export const PARTICIPANTS_TOKENS = 10

/** Сколько самое меньшее займут запросы по `deals` сделкам, секунд. */
export const participantsSeconds = (deals: number) =>
  Math.ceil(deals / PIPEDRIVE_REQUESTS_PER_SECOND)

/** Участников в одном ответе. */
const PAGE = 500

const dealSchema = z.object({
  id: pipedriveIdSchema,
  status: z.string().nullish(),
  is_deleted: z.boolean().nullish(),
  person_id: optionalIdSchema,
  pipeline_id: optionalIdSchema,
  participants_count: z.number().int().nonnegative().nullish(),
})

const participantsSchema = z.object({
  id: pipedriveIdSchema,
  person_id: pipedriveIdSchema.nullable(),
  pipeline_id: pipedriveIdSchema.nullable(),
  asked: z.boolean(),
  participants: z.array(pipedriveIdSchema).nullable(),
})

/** Участники одной сделки — строка списка `deal_participants`. */
export type DealParticipants = z.infer<typeof participantsSchema>

/**
 * Строка живой сделки `raw` до запроса; `asked` — запрос нужен (askParticipants). Строки нет — null — у
 * удалённой сделки: её участники не меняются, — у сделки не той формы: её не запишет сама запись
 * сделок, — и у сделки воронки без маршрута в `routes`: её в CRM нет, и запрос был бы напрасным.
 */
export function participantsAsk(
  raw: unknown,
  routes: ReadonlyMap<number, string>,
): DealParticipants | null {
  const deal = dealSchema.safeParse(raw).data
  if (!deal || deal.is_deleted === true || deal.status === 'deleted') return null
  const { id, person_id, pipeline_id } = deal
  if (!routes.has(pipeline_id ?? 0)) return null
  const count = deal.participants_count ?? null
  const asked = count === null || count > (person_id === null ? 0 : 1)
  return { id, person_id, pipeline_id, asked, participants: [] }
}

/** Строка списка; не той формы — undefined. */
export const participantsOf = (raw: unknown): DealParticipants | undefined =>
  participantsSchema.safeParse(raw).data

export const readParticipants = (raw: unknown): DealParticipants =>
  parse(participantsSchema, PARTICIPANT_ENTITY, raw)

/** Персоны строки, кроме основного контакта сделки. */
export const otherPersons = ({ participants, person_id }: DealParticipants): number[] =>
  (participants ?? []).filter((id) => id !== person_id)

// Участник сделки (`GET /v1/deals/{id}/participants`): только персона и признаки удаления.
const itemSchema = z.object({
  person_id: z
    .union([
      pipedriveIdSchema,
      z.object({ value: pipedriveIdSchema, active_flag: z.boolean().nullish() }),
    ])
    .nullish(),
  active_flag: z.boolean().nullish(),
})

/**
 * Строка сделки `record` (participantsAsk) с её участниками из Pipedrive; запрос не нужен — как есть;
 * сделки там уже нет — `participants` null.
 */
export async function askParticipants(
  client: Pick<LoadClient, 'get'>,
  record: DealParticipants,
): Promise<unknown> {
  if (!record.asked) return record
  let items: unknown
  try {
    // shortcut: одной страницей, when у сделки бывает больше 500 участников — читать getAll (в клиенте
    // страница списка v1 считается за 20 единиц, а этот запрос стоит 10).
    items = await client.get(`/v1/deals/${record.id}/participants`, { limit: PAGE })
  } catch (error) {
    if (isNotFound(error)) return { ...record, participants: null }
    throw error
  }
  const persons = new Set<number | null>()
  for (const raw of Array.isArray(items) ? items : []) {
    const item = itemSchema.safeParse(raw).data
    if (!item) {
      persons.add(null)
      continue
    }
    const { person_id: person, active_flag } = item
    const id = typeof person === 'number' ? person : person?.value
    const active = typeof person === 'object' ? person?.active_flag : true
    if (id !== undefined && active !== false && active_flag !== false) persons.add(id)
  }
  return { ...record, participants: [...persons] }
}

// ─── Запись ──────────────────────────────────────────────────────────────────────────────────

/** Что известно о сделках пачки в одном проекте до записи: id Pipedrive сделок. */
interface ProjectView {
  /** Копия в проекте живая. */
  live: Set<number>
  /** Копию в проекте убрал в корзину человек. */
  trashed: Set<number>
  /** У копии есть свои участники (ссылка `deal_participant`). */
  linked: Set<number>
  /** Открыта PENDING_LINK участников. */
  issues: Set<number>
}

/** Что известно о сделках пачки. */
export interface ParticipantsView {
  projects: ReadonlyMap<string, ProjectView>
  /** Сделки с открытой PENDING_LINK участников без проекта. */
  account: ReadonlySet<number>
}

/** Сделки `ids` во всех проектах — одним чтением на пачку: у большинства писать нечего. */
export async function participantsView(
  db: Kysely<Database>,
  ids: readonly number[],
): Promise<ParticipantsView> {
  const keys = ids.map(String)
  const projects = new Map<string, ProjectView>()
  for (const projectId of await projectIds(db)) {
    projects.set(projectId, await withProject(db, projectId, (trx) => projectView(trx, keys)))
  }
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_account_issues()
    where entity = ${PARTICIPANT_ENTITY} and code = ${PENDING_LINK} and resolved_at is null
  `.execute(db)
  return { projects, account: new Set(rows.map((r) => Number(r.pipedrive_id))) }
}

async function projectView(trx: Transaction<Database>, keys: string[]): Promise<ProjectView> {
  const wanted = sql`cast(${keys} as text[])`
  const { rows: copies } = await sql<{
    id: string
    pipedrive_id: string
    live: boolean
    deleted_by: string | null
    deleted_by_api_key_id: string | null
  }>`
    select d.id, l.external_id as pipedrive_id, d.deleted_at is null as live,
      d.deleted_by, d.deleted_by_api_key_id
    from external_link l join deal d on d.id = l.entity_id::uuid
    where l.entity_type = 'deal' and l.source = ${PIPEDRIVE_SOURCE}
      and l.external_id = any(${wanted})
  `.execute(trx)
  const deals = copies.filter((copy) => copy.live)
  const rows =
    deals.length === 0
      ? []
      : await trx
          .selectFrom('deal_participant')
          .select(['id', 'deal_id'])
          .where(
            'deal_id',
            'in',
            deals.map((d) => d.id),
          )
          .execute()
  // Ссылки — готовыми значениями: приведение uuid к text под row-level security не уходит в индекс.
  const links =
    rows.length === 0
      ? []
      : await trx
          .selectFrom('external_link')
          .select('entity_id')
          .where('entity_type', '=', PARTICIPANT_ENTITY)
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where(
            'entity_id',
            'in',
            rows.map((r) => r.id),
          )
          .execute()
  const linkedRows = new Set(links.map((l) => l.entity_id))
  const linkedDeals = new Set(rows.filter((r) => linkedRows.has(r.id)).map((r) => r.deal_id))
  const open = await trx
    .selectFrom('pipedrive_issue')
    .select('pipedrive_id')
    .where('entity', '=', PARTICIPANT_ENTITY)
    .where('code', '=', PENDING_LINK)
    .where('resolved_at', 'is', null)
    .where('pipedrive_id', 'in', keys)
    .execute()
  const ids = (list: { pipedrive_id: string }[]) =>
    new Set(list.map((row) => Number(row.pipedrive_id)))
  return {
    live: ids(deals),
    trashed: ids(copies.filter(trashedBySomeone)),
    linked: ids(deals.filter((d) => linkedDeals.has(d.id))),
    issues: ids(open),
  }
}

/** Участников сделки прочитать не удалось: открытая проблема напомнит о ней ночной сверке. */
export const participantsUnread = (db: Kysely<Database>, deal: number): Promise<void> =>
  raiseIssue(db, pendingIssue(null, deal))

const pendingIssue = (projectId: string | null, dealPipedriveId: number): PipedriveIssue => ({
  entity: PARTICIPANT_ENTITY,
  pipedriveId: dealPipedriveId,
  projectId,
  code: PENDING_LINK,
  blocking: true,
})

/** Что стало с участником: строка добавлена, убрана, та же или ждёт контакт. */
export type ParticipantOutcome = 'created' | 'deleted' | 'unchanged' | 'pending'

/**
 * Приводит участников сделки к строке `record` — своя транзакция в каждом проекте её живой копии (из
 * `projects`). `skipped` — воронку сделки не переносят: копии у неё и не должно быть.
 */
export async function writeParticipants(
  db: Kysely<Database>,
  record: DealParticipants,
  view: ParticipantsView,
  projects: ReadonlySet<string>,
  skipped: boolean,
): Promise<ParticipantOutcome[]> {
  const { id } = record
  // Сделки в Pipedrive уже нет: её копию уберёт удаление сделки, участники — вместе с ней. Ждать их
  // больше незачем.
  if (record.participants === null) {
    for (const [projectId, { issues }] of view.projects) {
      if (issues.has(id)) await resolveIssue(db, pendingIssue(projectId, id))
    }
    if (view.account.has(id)) await resolveIssue(db, pendingIssue(null, id))
    return []
  }
  const wanted = otherPersons(record).length
  const outcomes: ParticipantOutcome[] = []
  let copies = 0
  let inTrash = false
  for (const [projectId, { live, trashed, linked, issues }] of view.projects) {
    if (trashed.has(id)) inTrash = true
    if (!live.has(id)) {
      // Сделки здесь нет (удалена, перенесена): ждать её участников некому.
      if (issues.has(id)) await resolveIssue(db, pendingIssue(projectId, id))
      continue
    }
    copies += 1
    if (!projects.has(projectId)) continue
    if (wanted === 0 && !linked.has(id) && !issues.has(id)) continue
    const found = newIssues()
    outcomes.push(
      ...(await withSyncProject(db, projectId, (trx) =>
        withIssues(trx, found, () => writeInProject(trx, projectId, record, found)),
      )),
    )
  }
  // Копию убрал в корзину человек — участников никто не ждёт; синхронизация — потеря, её видно.
  if (copies === 0 && !inTrash && wanted > 0 && !skipped) {
    await raiseIssue(db, pendingIssue(null, id))
    return ['pending']
  }
  if (view.account.has(id)) await resolveIssue(db, pendingIssue(null, id))
  return outcomes
}

/** Чего участникам копии сделки не хватает и что в них лишнее. */
interface Plan {
  dealId: string
  /** Участники, у которых в проекте есть живой контакт, а строки нет: персона и контакт. */
  add: { person: number; contactId: string }[]
  /** Свои строки, которых в Pipedrive больше нет. */
  remove: string[]
  /** Персон без контакта в проекте. */
  pending: number
  same: number
}

/**
 * Сравнивает участников копии сделки в проекте транзакции со строкой `record`; копии нет или это
 * копия сделки, в которую Pipedrive слил эту, — null. `lock` — перед записью: сделку не уведут в
 * корзину посреди неё.
 */
async function planOf(
  trx: Transaction<Database>,
  record: DealParticipants,
  lock: boolean,
): Promise<Plan | null> {
  const linkedDeal = await findLinked(trx, 'deal', record.id)
  if (linkedDeal === null) return null
  const deal = await trx
    .selectFrom('deal')
    .select(['id', 'primary_contact_id'])
    .where('id', '=', linkedDeal)
    .where('deleted_at', 'is', null)
    .$if(lock, (qb) => qb.forUpdate())
    .executeTakeFirst()
  if (!deal || (await pipedriveIds(trx, 'deal', [deal.id])).get(deal.id) !== record.id) return null

  const plan: Plan = { dealId: deal.id, add: [], remove: [], pending: 0, same: 0 }
  /** Контакты участников: слитых персон — один. */
  const wanted = new Map<string, number>()
  for (const person of otherPersons(record)) {
    const contactId = await findLinked(trx, 'contact', person)
    if (contactId === null) plan.pending += 1
    else if (contactId !== deal.primary_contact_id && !wanted.has(contactId)) {
      wanted.set(contactId, person)
    }
  }
  const rows = await trx
    .selectFrom('deal_participant')
    .select(['id', 'contact_id'])
    .where('deal_id', '=', deal.id)
    .execute()
  const present = new Set(rows.map((row) => row.contact_id))
  const extra = rows.filter((row) => !wanted.has(row.contact_id)).map((row) => row.id)
  if (extra.length > 0) {
    const links = await trx
      .selectFrom('external_link')
      .select('entity_id')
      .where('entity_type', '=', PARTICIPANT_ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('entity_id', 'in', extra)
      .execute()
    plan.remove = [...new Set(links.map((link) => link.entity_id))]
  }
  const absent = [...wanted.keys()].filter((contactId) => !present.has(contactId))
  plan.same = wanted.size - absent.length
  if (absent.length === 0) return plan
  const alive = await trx
    .selectFrom('contact')
    .select(['id', 'deleted_at', trashedBySync('contact', 'contact').as('trashed_by_sync')])
    .where('id', 'in', absent)
    .execute()
  const removed = await removedByHand(trx, deal.id)
  for (const contactId of absent) {
    const person = wanted.get(contactId) ?? 0
    const contact = alive.find((row) => row.id === contactId)
    // Контакт стёрла очистка корзины, а ссылка осталась; или в корзину его убрала синхронизация — он
    // может вернуться.
    if (!contact || contact.trashed_by_sync) plan.pending += 1
    else if (contact.deleted_at === null && !removed.has(contactId)) {
      plan.add.push({ person, contactId })
    } else plan.same += 1
  }
  return plan
}

/** Контакты, которых из участников сделки убрали в CRM: последняя такая правка их не вернула. */
async function removedByHand(trx: Transaction<Database>, dealId: string): Promise<Set<string>> {
  const { rows } = await sql<{ contact: string; stays: boolean }>`
    select distinct on (contact) contact, stays from (
      select c.occurred_at, c.id, b.value ->> 'contactId' as contact,
        exists (
          select 1 from jsonb_array_elements(c.after) a where a.value -> 'contactId' = b.value -> 'contactId'
        ) as stays
      from change_log c, jsonb_array_elements(c.before) b
      where c.entity_type = 'deal' and c.entity_id = ${dealId}::uuid and c.field = 'participants'
        and jsonb_typeof(c.before) = 'array' and jsonb_typeof(c.after) = 'array'
    ) change
    order by contact, occurred_at desc, id desc
  `.execute(trx)
  return new Set(rows.filter((row) => !row.stays).map((row) => row.contact))
}

async function writeInProject(
  trx: Transaction<Database>,
  projectId: string,
  record: DealParticipants,
  issues: PendingIssues,
): Promise<ParticipantOutcome[]> {
  const plan = await planOf(trx, record, true)
  const key = pendingIssue(projectId, record.id)
  if (plan === null || plan.pending === 0) issues.resolve.push(key)
  else issues.raise.push(key)
  if (plan === null) return []
  if (plan.remove.length > 0) {
    await trx.deleteFrom('deal_participant').where('id', 'in', plan.remove).execute()
    await trx
      .deleteFrom('external_link')
      .where('entity_type', '=', PARTICIPANT_ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('entity_id', 'in', plan.remove)
      .execute()
  }
  for (const { person, contactId } of plan.add) {
    const row = await trx
      .insertInto('deal_participant')
      .values({ project_id: projectId, deal_id: plan.dealId, contact_id: contactId })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Ссылка могла остаться от строки, которой уже нет, — переводится.
    await relink(trx, PARTICIPANT_ENTITY, row.id, participantKey(record.id, person))
  }
  const times = (outcome: ParticipantOutcome, n: number) => Array.from({ length: n }, () => outcome)
  return [
    ...times('created', plan.add.length),
    ...times('deleted', plan.remove.length),
    ...times('unchanged', plan.same),
    ...times('pending', plan.pending),
  ]
}

/** Номер ссылки строки участника. */
export const participantKey = (deal: number, person: number) => `${deal}:${person}`

/** Участники сделки в проекте `projectId` такие, какими их записала бы загрузка (load-check.ts). */
export async function participantsSettled(
  db: Kysely<Database>,
  projectId: string,
  record: DealParticipants,
): Promise<boolean> {
  const plan = await withProject(db, projectId, (trx) => planOf(trx, record, false))
  return plan === null || plan.add.length + plan.remove.length + plan.pending === 0
}
