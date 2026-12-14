import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { PgBoss } from 'pg-boss'
import {
  PipedriveBlocked,
  PipedriveBudgetExceeded,
  PipedriveDailyLimit,
  PipedriveError,
} from '../pipedrive-filters/client.ts'
import { sqlState } from '../roles/roles.ts'
import type { ArchiveList } from './archive.ts'
import { mergeLinked as mergeParty, trashLinked as trashParty } from './contacts.ts'
import { trySyncLock } from './context.ts'
import { DEAL_PRODUCTS_INCLUDE_FIELDS, fetchDealProducts } from './deal-products.ts'
import { mergeLinked as mergeDeal, OPEN_DEAL_CONFLICT, trashLinked as trashDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import {
  createLoadContext,
  ENTITIES,
  type EntityResult,
  emptyResult,
  entityDef,
  type LoadClient,
  type LoadContext,
  type LoadEntity,
  maxUpdateTime,
  mergeResult,
  recordId,
} from './entities.ts'
import { fetchPdFields } from './fields.ts'
import { fetchNotes, trashLinked as trashNote } from './notes.ts'
import { fetchTasks, trashTask } from './tasks.ts'
import { projectsWithLink } from './trash-links.ts'
import { fetchUsers } from './users.ts'

// Опрос изменений Pipedrive (тикет crm-pipedrive-sync/16; spec.md, «Поток изменений»; ADR 0008)
// и перечитывание одной записи (очередь pipedrive_inbox и задача pipedrive-refresh — для
// приёмника вебхука эпика запуска).
//
// - Пишет только в проекты зеркала (`project.pipedrive_mirror`); их нет — ничего не читает и не
//   пишет. Без первичной загрузки (курсоров `pipedrive_cursor` нет) — тоже.
// - Запись синхронизации — под advisory lock (trySyncLock, context.ts): опрос, ночная сверка,
//   перечитывание и загрузка не идут одновременно и не блокируют друг друга (40P01). Занято —
//   опрос пропускается, следующий — по расписанию.
// - Порядок: очередь pipedrive_inbox (каждая строка — перечитать запись по id и записать,
//   `processed_at`), затем по реестру (entities.ts) «изменённые с last_update_time» всех
//   сущностей с курсором, потом запись по порядку зависимостей. Курсор сущности
//   (`last_update_time` — наибольший `update_time` прочитанного, не меньше прежнего) сдвигается
//   только после записи её пачки: сбой (ошибка, PipedriveBlocked) оставляет его на месте.
// - Пользователи и справочники (воронки, этапы, типы задач, товары) читаются целиком каждый
//   опрос — это 5 запросов; поэтому /v1/recents для типов задач не нужен. Описания полей — раз в
//   час (FieldCache процесса): им запись полей, а между ними — те же описания для значений.
// - Изменённые сделки дают ещё два прохода: сделки с открытой OPEN_DEAL_CONFLICT (вытесненная
//   сделка открывается, когда соперницу закрыли, а её версия не меняется) и задачи и заметки
//   сделок, у которых есть копия в другом проекте (перенос: их update_time в Pipedrive не
//   меняется). Ночная сверка (reconcile.ts) догоняет остальное.
// - Записи, которых нет (404, 410), — удаление: копии в корзину; запись с `merged_to_id` —
//   объединение (mergeLinked). Удалённое синхронизация не стирает (В4).

/** Очереди pg-boss синхронизации (jobs/jobs.ts). */
export const PIPEDRIVE_QUEUES = {
  poll: 'pipedrive-poll',
  reconcile: 'pipedrive-reconcile',
  refresh: 'pipedrive-refresh',
} as const

/** Сущности, которые перечитываются по одной записи. */
export const REFRESH_ENTITIES = ['organization', 'contact', 'deal', 'task', 'note'] as const
export type RefreshEntity = (typeof REFRESH_ENTITIES)[number]

export function isRefreshEntity(name: unknown): name is RefreshEntity {
  return typeof name === 'string' && (REFRESH_ENTITIES as readonly string[]).includes(name)
}

/** Сущность события вебхука Pipedrive v2 (`meta.entity`) → сущность перечитывания. */
const INBOX_ENTITIES: Readonly<Record<string, RefreshEntity>> = {
  organization: 'organization',
  person: 'contact',
  deal: 'deal',
  activity: 'task',
  note: 'note',
}

/** Список реестра, в котором лежит запись сущности. */
const LIST_OF: Readonly<Record<RefreshEntity, ArchiveList>> = {
  organization: 'organizations',
  contact: 'persons',
  deal: 'deals',
  task: 'activities',
  note: 'notes',
}

/**
 * Предел страниц списка v1 (`getAll`, по 500) клиента опроса и сверки: сверке нужен весь список
 * заметок — тот же предел, что у первичной загрузки (LOAD_MAX_PAGES, load.ts).
 */
export const SYNC_MAX_PAGES = 10_000

/** Строк pipedrive_inbox за один опрос самое большее; остальные — следующим. */
export const INBOX_BATCH = 500

/** Как часто читать описания полей. */
export const FIELDS_EVERY_MS = 60 * 60 * 1000

const FIELD_LISTS = ['deal_fields', 'person_fields', 'organization_fields'] as const

/** Описания полей между опросами одного процесса: читаются раз в час. */
export interface FieldCache {
  at: Date | null
  lists: Partial<Record<ArchiveList, unknown[]>>
}

export const newFieldCache = (): FieldCache => ({ at: null, lists: {} })

export interface SyncOptions {
  /** Роль приложения. */
  db: Kysely<Database>
  client: LoadClient
  now: () => Date
  log: (message: string) => void
  /** Описания полей процесса; не задан — читаются каждый запуск. */
  fieldCache?: FieldCache
}

/** Проекты зеркала: запись синхронизации — только в них. */
export async function mirrorProjects(db: Kysely<Database>): Promise<Set<string>> {
  const rows = await db
    .selectFrom('project')
    .select('id')
    .where('pipedrive_mirror', '=', true)
    .orderBy('id')
    .execute()
  return new Set(rows.map((r) => r.id))
}

// ─── Одна запись: перечитать, удалить, объединить ────────────────────────────────────────────

/** Ответ Pipedrive «записи нет» (client.ts: «Pipedrive ответил <код> на …»). */
const NOT_FOUND = /^Pipedrive ответил (404|410) /

/** Запись Pipedrive по id; нет (404, 410) — null. Другой отказ — ошибка. */
export async function fetchRecord(
  client: LoadClient,
  entity: RefreshEntity,
  id: number,
): Promise<unknown> {
  try {
    if (entity === 'task') return await client.get(`/api/v2/activities/${id}`)
    if (entity === 'note') return await client.get(`/v1/notes/${id}`)
    if (entity === 'deal') {
      return await client.get(`/api/v2/deals/${id}`, {
        include_fields: DEAL_PRODUCTS_INCLUDE_FIELDS,
      })
    }
    const path = entity === 'contact' ? 'persons' : 'organizations'
    return await client.get(`/api/v2/${path}/${id}`)
  } catch (error) {
    if (error instanceof PipedriveError && NOT_FOUND.test(error.message)) return null
    throw error
  }
}

/** id победителя объединения (`merged_to_id`) или null. */
export function mergedTo(raw: unknown): number | null {
  const value = (raw as { merged_to_id?: unknown } | null)?.merged_to_id
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Записи Pipedrive нет (удалена; 404, 410): копии во всех проектах — в корзину, не стираются
 * (В4). `at` — время удаления, если известно. Возвращает, сколько копий ушло в корзину.
 */
export async function trashRecord(
  db: Kysely<Database>,
  entity: RefreshEntity,
  id: number,
  at: Date | null,
): Promise<number> {
  switch (entity) {
    case 'organization':
    case 'contact':
      return (await trashParty(db, entity, id)).length
    case 'deal':
      return (await trashDeal(db, id, at)).length
    case 'task':
      return (await trashTask(db, id, at)).filter((w) => w.outcome === 'trashed').length
    case 'note':
      return (await trashNote(db, id, at)).length
  }
}

/** Объединение в Pipedrive: проигравшая `loser` — в победителя `winner`. */
async function mergeRecord(
  db: Kysely<Database>,
  entity: RefreshEntity,
  loser: number,
  winner: number,
): Promise<void> {
  if (entity === 'organization' || entity === 'contact') {
    await mergeParty(db, entity, loser, winner)
  } else if (entity === 'deal') {
    await mergeDeal(db, loser, winner)
  } else {
    // Задачи и заметки в CRM не объединяются: проигравшая — как удалённая.
    await trashRecord(db, entity, loser, null)
  }
}

/** Пишет записи `raws` сущности `entity` обычным путём (сделка — и её товары). */
export async function writeRecords(
  opts: Pick<SyncOptions, 'client'>,
  ctx: LoadContext,
  entity: RefreshEntity,
  raws: unknown[],
): Promise<EntityResult> {
  const ids = new Set(raws.map((raw) => recordId(raw) ?? 0))
  ctx.setList(LIST_OF[entity], raws)
  const result = await entityDef(entity).write(ctx, ids)
  if (entity === 'deal') {
    ctx.setList('deal_products', await fetchDealProducts(opts.client, raws))
    mergeResult(result, await entityDef('deal_product').write(ctx, ids))
  }
  return result
}

/**
 * Перечитывает запись по id и пишет её обычным путём: нет в Pipedrive — удаление, объединена
 * (`merged_to_id`) — объединение, иначе запись (удалённая `is_deleted` — тоже удаление, его
 * делает запись модуля сущности с временем удаления).
 */
export async function refreshRecord(
  opts: SyncOptions,
  ctx: LoadContext,
  entity: RefreshEntity,
  id: number,
): Promise<'trashed' | 'merged' | 'written' | 'skipped'> {
  const raw = await fetchRecord(opts.client, entity, id)
  if (raw === null || raw === undefined) {
    await trashRecord(opts.db, entity, id, null)
    return 'trashed'
  }
  const winner = mergedTo(raw)
  if (winner !== null && winner !== id) {
    await mergeRecord(opts.db, entity, id, winner)
    return 'merged'
  }
  if (recordId(raw) !== id) return 'skipped'
  await writeRecords(opts, ctx, entity, [raw])
  return 'written'
}

// ─── Контекст записи ─────────────────────────────────────────────────────────────────────────

/**
 * Контекст записи проектов `projects`: пользователи — из Pipedrive (каждый запуск), описания
 * полей — из FieldCache, если им меньше часа, иначе из Pipedrive. `fieldsFetched` — описания
 * прочитаны сейчас (опрос пишет поля). `completeLists` — в контекст лягут полные списки (сверка).
 */
export async function prepareContext(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
  completeLists = false,
): Promise<{ ctx: LoadContext; fieldsFetched: boolean }> {
  const ctx = createLoadContext(opts.db, projects, async () => null)
  if (!completeLists) {
    // Указатель воронок — по изменённым сделкам и персонам, а не по всем (contacts.ts).
    const index = ctx.index
    ctx.index = async () => ({ ...(await index()), complete: false })
  }
  ctx.setList('users', await fetchUsers(opts.client))
  const cache = opts.fieldCache ?? newFieldCache()
  const now = opts.now()
  const fresh = cache.at !== null && now.getTime() - cache.at.getTime() < FIELDS_EVERY_MS
  if (!fresh) {
    cache.lists = {
      deal_fields: await fetchPdFields(opts.client, 'deal'),
      person_fields: await fetchPdFields(opts.client, 'contact'),
      organization_fields: await fetchPdFields(opts.client, 'organization'),
    }
    cache.at = now
  }
  for (const list of FIELD_LISTS) ctx.setList(list, cache.lists[list] ?? [])
  return { ctx, fieldsFetched: !fresh }
}

// ─── Курсоры ─────────────────────────────────────────────────────────────────────────────────

/** Курсоры опроса: сущность → `last_update_time` (null — записей ещё не было). */
async function readCursors(db: Kysely<Database>): Promise<Map<string, Date | null>> {
  const rows = await db
    .selectFrom('pipedrive_cursor')
    .select(['entity', 'last_update_time'])
    .execute()
  return new Map(
    rows.map((r) => [r.entity, r.last_update_time === null ? null : new Date(r.last_update_time)]),
  )
}

/** Курсор сущности после записи пачки: `last_update_time` не меньше прежнего, `last_poll_at`. */
async function saveCursor(
  db: Kysely<Database>,
  entity: LoadEntity,
  last: Date | null,
  at: Date,
): Promise<void> {
  await db
    .insertInto('pipedrive_cursor')
    .values({ entity, last_update_time: last, last_poll_at: at })
    .onConflict((oc) =>
      oc.column('entity').doUpdateSet({
        last_update_time: sql`greatest(pipedrive_cursor.last_update_time, excluded.last_update_time)`,
        last_poll_at: at,
      }),
    )
    .execute()
}

// ─── Опрос ───────────────────────────────────────────────────────────────────────────────────

export interface PollResult {
  /**
   * `done` — опрос прошёл; `no-mirror` — проектов в зеркале нет; `no-load` — первичной загрузки
   * не было (курсоров нет); `busy` — идёт загрузка, сверка или другой опрос.
   */
  status: 'done' | 'no-mirror' | 'no-load' | 'busy'
  /** Обработано строк pipedrive_inbox. */
  inbox: number
  entities: { name: LoadEntity; records: number; result: EntityResult }[]
}

const skipped = (status: PollResult['status']): PollResult => ({ status, inbox: 0, entities: [] })

/** Опрос изменений Pipedrive: очередь pipedrive_inbox, затем изменённые с курсоров. */
export async function runPoll(opts: SyncOptions): Promise<PollResult> {
  const projects = await mirrorProjects(opts.db)
  if (projects.size === 0) return skipped('no-mirror')
  const run = await trySyncLock(opts.db, () => poll(opts, projects))
  if (!run.locked) {
    opts.log('Опрос Pipedrive пропущен: идёт загрузка, сверка или другой опрос')
    return skipped('busy')
  }
  return run.value
}

async function poll(opts: SyncOptions, projects: ReadonlySet<string>): Promise<PollResult> {
  const startedAt = opts.now()
  const cursors = await readCursors(opts.db)
  if (!cursors.has('deal')) {
    opts.log('Опрос Pipedrive пропущен: первичной загрузки не было (pipedrive-sync load)')
    return skipped('no-load')
  }
  const { ctx, fieldsFetched } = await prepareContext(opts, projects)
  const inbox = await processInbox(opts, ctx)

  // Сначала все изменённые списки (указатель воронок контактов строится по изменённым сделкам
  // и персонам), потом запись по порядку зависимостей.
  const changed = new Map<ArchiveList, unknown[]>()
  const polled = new Set<LoadEntity>()
  for (const def of ENTITIES) {
    if (def.cursorList === null || def.name === 'deal_product' || !cursors.has(def.name)) continue
    const since = cursors.get(def.name) ?? new Date(0)
    const lists = await def.fetchChanged(opts.client, since, ctx)
    for (const [list, items] of Object.entries(lists)) changed.set(list as ArchiveList, items ?? [])
    polled.add(def.name)
  }
  const dictionaries = await entityDef('dictionary').fetchAll(opts.client, ctx)
  for (const [list, items] of Object.entries(dictionaries)) ctx.setList(list as ArchiveList, items)
  for (const [list, items] of changed) ctx.setList(list, items)
  if (polled.has('deal') && polled.has('contact') && polled.has('organization')) {
    // Контакты и организации изменённых сделок, у которых нет копии в проекте маршрута сделки
    // (сделку перенесли в другой проект): их версия не менялась, но без копии там сделка ждала
    // бы досвязывания (PENDING_LINK) до ночной сверки. Курсор они не двигают.
    await addMissingParties(opts, ctx, projects)
  }

  const out: PollResult['entities'] = []
  const done = async (name: LoadEntity, records: unknown[], result: EntityResult) => {
    await saveCursor(opts.db, name, maxUpdateTime(records), startedAt)
    out.push({ name, records: records.length, result })
  }

  await done('user', await ctx.list('users'), (await ctx.users()).result)
  await done('dictionary', [], await writeDictionaries(ctx))
  if (fieldsFetched) await done('field', [], await entityDef('field').write(ctx))
  for (const name of ['organization', 'contact'] as const) {
    if (!polled.has(name)) continue
    await done(name, changed.get(LIST_OF[name]) ?? [], await entityDef(name).write(ctx))
  }

  if (polled.has('deal')) {
    const deals = await ctx.list('deals')
    const result = await entityDef('deal').write(ctx)
    // Вытесненные сделки (OPEN_DEAL_CONFLICT): их версия не меняется, когда соперницу закрыли.
    const extra = await displacedDeals(opts, projects, deals)
    if (extra.length > 0) {
      ctx.setList('deals', [...deals, ...extra])
      mergeResult(
        result,
        await entityDef('deal').write(ctx, new Set(extra.map(recordId) as number[])),
      )
    }
    // Курсор — по изменённым сделкам: перечитанные вытесненные его не двигают.
    await done('deal', deals, result)
    const all = await ctx.list('deals')
    ctx.setList('deal_products', await fetchDealProducts(opts.client, all))
    await done('deal_product', [], await entityDef('deal_product').write(ctx))

    // Задачи и заметки сделок, перенесённых в другой проект: их update_time не меняется.
    const moved = await movedDeals(ctx, all)
    for (const [name, fetchOf] of [
      ['task', (id: number) => fetchTasks(opts.client, { deal_id: id })],
      ['note', (id: number) => fetchNotes(opts.client, { deal_id: id })],
    ] as const) {
      if (!polled.has(name) || moved.length === 0) continue
      const list = LIST_OF[name]
      const own = await ctx.list(list)
      const more: unknown[] = []
      for (const id of moved) more.push(...(await fetchOf(id)))
      ctx.setList(list, uniqueById([...own, ...more]))
      // Курсор — по изменённым: перечитанные записи перенесённых сделок его не двигают.
      changed.set(list, own)
    }
  }

  // Изменённые активные лиды — после контактов, организаций и сделок (entities.ts). Архивные
  // опрос не читает (у списка нет updated_since), удалённые в списке не видны: лид, ушедший в
  // архив или превращённый в сделку, догоняет сверка (reconcile.ts, до записи сделок).
  if (polled.has('lead')) {
    ctx.setList('archived_leads', [])
    await done('lead', changed.get('leads') ?? [], await entityDef('lead').write(ctx))
  }

  for (const name of ['task', 'note'] as const) {
    if (!polled.has(name)) continue
    const result = await entityDef(name).write(ctx)
    await done(name, changed.get(LIST_OF[name]) ?? [], result)
  }

  for (const entry of out) {
    if (entry.result.failed.length > 0) {
      opts.log(
        `Опрос Pipedrive: ${entry.name} — не записано ${entry.result.failed.length} (${entry.result.failed
          .slice(0, 20)
          .map((f) => `${f.id} ${f.code}`)
          .join(', ')}); догонит ночная сверка`,
      )
    }
  }
  return { status: 'done', inbox, entities: out }
}

/** Записи по id, каждая один раз (последняя). */
function uniqueById(records: unknown[]): unknown[] {
  const byId = new Map<number, unknown>()
  for (const raw of records) byId.set(recordId(raw) ?? 0, raw)
  return [...byId.values()]
}

/**
 * Справочники опроса: изменённые сделки дают только тексты причин проигрыша (архив воронок по
 * пустоте — только по полному списку, ночная сверка). Каталог товаров — в проекты, где он уже
 * есть, и в проекты изменённых сделок с товарами (как у первичной загрузки).
 */
async function writeDictionaries(ctx: LoadContext): Promise<EntityResult> {
  const deals = await ctx.list('deals')
  const routes = await ctx.routes()
  const productProjectIds = new Set<string>()
  for (const { id: projectId } of await ctx.db.selectFrom('project').select('id').execute()) {
    const hasProducts = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('external_link')
        .select('id')
        .where('entity_type', '=', 'product')
        .where('source', '=', 'pipedrive')
        .executeTakeFirst(),
    )
    if (hasProducts) productProjectIds.add(projectId)
  }
  for (const raw of deals) {
    const deal = raw as { pipeline_id?: unknown; products_count?: unknown; is_deleted?: unknown }
    if (deal.is_deleted === true || deal.products_count === 0) continue
    const project = routes.get(Number(deal.pipeline_id))
    if (project) productProjectIds.add(project)
  }
  const reports = await syncDictionaries(ctx.db, {
    pipelines: await ctx.list('pipelines'),
    stages: await ctx.list('stages'),
    activityTypes: await ctx.list('activity_types'),
    products: await ctx.list('products'),
    deals,
    dealsComplete: false,
    productProjectIds,
  })
  const result = emptyResult()
  const add = (outcome: string, n: number) => {
    result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + n
  }
  for (const r of reports) {
    add('pipelines', r.pipelines)
    add('stages', r.stages)
    add('lost_reasons', r.lostReasons)
    add('task_types', r.taskTypes)
    add('products', r.products)
    add('issues', r.issues.length)
  }
  return result
}

/**
 * Сделки с открытой OPEN_DEAL_CONFLICT в проектах зеркала, которых нет среди изменённых: их
 * перечитывают по id (вытесненная сделка снова открывается той же версией, если соперницу
 * закрыли, deals.ts). Нет в Pipedrive — пропуск: удаление найдёт сверка.
 */
async function displacedDeals(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
  changed: unknown[],
): Promise<unknown[]> {
  const seen = new Set(changed.map((raw) => recordId(raw)))
  const ids = new Set<number>()
  for (const projectId of projects) {
    const rows = await withProject(opts.db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select('pipedrive_id')
        .where('entity', '=', 'deal')
        .where('code', '=', OPEN_DEAL_CONFLICT)
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const r of rows) {
      const id = Number(r.pipedrive_id)
      if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) ids.add(id)
    }
  }
  const out: unknown[] = []
  for (const id of ids) {
    const raw = await fetchRecord(opts.client, 'deal', id)
    if (raw !== null && recordId(raw) === id && mergedTo(raw) === null) out.push(raw)
  }
  return out
}

/**
 * Дописывает в списки персон и организаций контекста те, на которые ссылаются изменённые сделки
 * (и организации этих персон), если в проекте маршрута сделки у них нет копии. Нет в Pipedrive —
 * пропуск: удаление найдёт сверка.
 */
async function addMissingParties(
  opts: SyncOptions,
  ctx: LoadContext,
  projects: ReadonlySet<string>,
): Promise<void> {
  const routes = await ctx.routes()
  const lists = {
    contact: await ctx.list('persons'),
    organization: await ctx.list('organizations'),
  }
  const known = {
    contact: new Set(lists.contact.map(recordId)),
    organization: new Set(lists.organization.map(recordId)),
  }
  const added = { contact: [] as unknown[], organization: [] as unknown[] }
  const ensure = async (
    entity: 'contact' | 'organization',
    id: number | null,
    project: string,
  ): Promise<unknown> => {
    if (id === null || known[entity].has(id)) return null
    if ((await projectsWithLink(ctx.db, entity, id)).includes(project)) return null
    known[entity].add(id)
    const raw = await fetchRecord(opts.client, entity, id)
    if (raw === null || recordId(raw) !== id || mergedTo(raw) !== null) return null
    added[entity].push(raw)
    return raw
  }
  for (const raw of await ctx.list('deals')) {
    const deal = raw as { pipeline_id?: unknown; is_deleted?: unknown }
    if (deal.is_deleted === true) continue
    const project = routes.get(Number(deal.pipeline_id))
    if (project === undefined || !projects.has(project)) continue
    const person = await ensure('contact', positiveId(raw, 'person_id'), project)
    if (person !== null) await ensure('organization', positiveId(person, 'org_id'), project)
    await ensure('organization', positiveId(raw, 'org_id'), project)
  }
  if (added.contact.length > 0) ctx.setList('persons', [...lists.contact, ...added.contact])
  if (added.organization.length > 0) {
    ctx.setList('organizations', [...lists.organization, ...added.organization])
  }
}

/** Целый id больше нуля из поля записи Pipedrive (`person_id`, `org_id`) или null. */
function positiveId(raw: unknown, key: string): number | null {
  const value = (raw as Record<string, unknown> | null)?.[key]
  const id =
    typeof value === 'object' && value !== null ? (value as { value?: unknown }).value : value
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * Изменённые сделки, у которых ссылка есть и в проекте, куда их маршрут не ведёт: сделку
 * переносили между проектами. Их задачи и заметки перечитываются.
 */
async function movedDeals(ctx: LoadContext, deals: unknown[]): Promise<number[]> {
  const routes = await ctx.routes()
  const moved: number[] = []
  for (const raw of deals) {
    const id = recordId(raw)
    const deal = raw as { pipeline_id?: unknown; is_deleted?: unknown }
    if (id === null || deal.is_deleted === true) continue
    const route = routes.get(Number(deal.pipeline_id))
    if (route === undefined) continue
    const linked = await projectsWithLink(ctx.db, 'deal', id)
    if (linked.some((projectId) => projectId !== route)) moved.push(id)
  }
  return moved
}

/**
 * Очередь pipedrive_inbox: каждая строка — перечитать запись и записать, затем `processed_at`.
 * События о лидах (id — uuid) только отмечаются: клиент Pipedrive не пускает путь с uuid
 * (`/v1/leads/<uuid>`); удалённый или превращённый в сделку лид догоняет сверка (reconcile.ts).
 */
async function processInbox(opts: SyncOptions, ctx: LoadContext): Promise<number> {
  const rows = await opts.db
    .selectFrom('pipedrive_inbox')
    .select(['id', 'entity', 'pipedrive_id'])
    .where('processed_at', 'is', null)
    .orderBy('received_at')
    .orderBy('id')
    .limit(INBOX_BATCH)
    .execute()
  const done = new Set<string>()
  for (const row of rows) {
    const entity = INBOX_ENTITIES[row.entity]
    const id = Number(row.pipedrive_id)
    const key = `${row.entity}:${row.pipedrive_id}`
    // Сущность, которую синхронизация не пишет, или id не того вида — строка просто отмечается.
    if (done.has(key)) {
      // Повтор события о той же записи в пачке: перечитана один раз.
    } else if (entity !== undefined && Number.isSafeInteger(id) && id > 0) {
      done.add(key)
      await refreshRecord(opts, ctx, entity, id)
    }
    await opts.db
      .updateTable('pipedrive_inbox')
      .set({ processed_at: sql`now()` })
      .where('id', '=', row.id)
      .execute()
  }
  return rows.length
}

// ─── Перечитывание записи задачей pg-boss ────────────────────────────────────────────────────

export interface RefreshMessage {
  entity: RefreshEntity
  pipedriveId: number
}

/**
 * Ставит перечитывание записи Pipedrive в очередь pg-boss (им пользуется приёмник вебхука в
 * эпике запуска). Одна задача на запись в каждом состоянии (очередь `stately`, ключ — сущность и
 * id): повтор события, пока задача ждёт, новой не ставит.
 */
export async function requestRefresh(
  boss: Pick<PgBoss, 'send'>,
  entity: RefreshEntity,
  pipedriveId: number,
): Promise<string | null> {
  if (!isRefreshEntity(entity) || !Number.isSafeInteger(pipedriveId) || pipedriveId <= 0) {
    throw new Error('перечитывание Pipedrive: неизвестная сущность или id не целое больше нуля')
  }
  const message: RefreshMessage = { entity, pipedriveId }
  return boss.send(PIPEDRIVE_QUEUES.refresh, message, {
    singletonKey: `${entity}:${pipedriveId}`,
  })
}

/** Запись синхронизации занята (загрузка, опрос, сверка): задача повторится позже. */
export class SyncBusy extends Error {
  override name = 'SyncBusy'
}

/** Перечитывание одной записи (задача pipedrive-refresh). */
export async function runRefresh(
  opts: SyncOptions,
  message: RefreshMessage,
): Promise<'trashed' | 'merged' | 'written' | 'skipped' | 'no-mirror'> {
  const { entity, pipedriveId } = message
  if (!isRefreshEntity(entity) || !Number.isSafeInteger(pipedriveId) || pipedriveId <= 0) {
    return 'skipped'
  }
  const projects = await mirrorProjects(opts.db)
  if (projects.size === 0) return 'no-mirror'
  const run = await trySyncLock(opts.db, async () => {
    const { ctx } = await prepareContext(opts, projects)
    return refreshRecord(opts, ctx, entity, pipedriveId)
  })
  if (!run.locked) throw new SyncBusy('запись синхронизации Pipedrive занята: повтор позже')
  return run.value
}

// ─── Задача pg-boss ──────────────────────────────────────────────────────────────────────────

/** Остановка расхода Pipedrive: задача завершается, следующая — по расписанию (тикет 01). */
export function isPipedriveStop(error: unknown): boolean {
  return (
    error instanceof PipedriveBlocked ||
    error instanceof PipedriveDailyLimit ||
    error instanceof PipedriveBudgetExceeded
  )
}

/**
 * Текст ошибки задачи без токена и без данных записей: ошибка базы — только SQLSTATE (в DETAIL
 * базы бывают значения записи), остальное — сообщение с `***` вместо токена.
 */
export function safeErrorText(error: unknown, secret: string): string {
  const code = sqlState(error)
  const text =
    typeof code === 'string' && !(error instanceof PipedriveError)
      ? `ошибка базы ${code}`
      : error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error)
  return secret ? text.replaceAll(secret, '***') : text
}

/**
 * Выполняет задачу синхронизации `fn`. Остановка расхода Pipedrive (PipedriveBlocked, дневной
 * лимит, предел токенов) — запись в журнал и конец задачи без ошибки: курсоры уже записанных
 * сущностей сдвинуты, текущей — нет; следующая задача — по расписанию. Другая ошибка — новая
 * ошибка с безопасным текстом (pg-boss хранит ошибку задачи в своей таблице): без токена, без
 * DETAIL базы.
 */
export async function runSyncJob(
  name: string,
  fn: () => Promise<unknown>,
  secret: string,
  log: (message: string) => void,
): Promise<void> {
  try {
    await fn()
  } catch (error) {
    if (isPipedriveStop(error)) {
      log(
        `${name}: Pipedrive остановил расход — ${safeErrorText(error, secret)}; следующий запуск по расписанию`,
      )
      return
    }
    throw new Error(`${name}: ${safeErrorText(error, secret)}`)
  }
}
