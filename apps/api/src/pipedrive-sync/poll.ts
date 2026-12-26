import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { PgBoss } from 'pg-boss'
import {
  PipedriveBlocked,
  PipedriveBudgetExceeded,
  PipedriveDailyLimit,
  PipedriveError,
  PipedriveUnavailable,
} from '../pipedrive-filters/client.ts'
import { sqlState } from '../roles/roles.ts'
import type { ArchiveList } from './archive.ts'
import { mergeLinked as mergeParty, trashLinked as trashParty } from './contacts.ts'
import { trySyncLock } from './context.ts'
import { otherPersons, participantsOf, participantsUnread } from './deal-participants.ts'
import { fetchDealProducts } from './deal-products.ts'
import { mergeLinked as mergeDeal, trashLinked as trashDeal } from './deals.ts'
import { syncDictionaries } from './dictionaries.ts'
import {
  createLoadContext,
  ENTITIES,
  type EntityResult,
  emptyResult,
  entityDef,
  fetchFieldLists,
  fetchParticipants,
  fetchTaskFields,
  idField,
  isNotFound,
  type ListSource,
  type LoadClient,
  type LoadContext,
  type LoadEntity,
  maxUpdateTime,
  mergeResult,
  pipedriveStatus,
  recordId,
  refused,
  updateTime,
} from './entities.ts'
import { queueDealHistory } from './history-state.ts'
import { fetchNotes, trashLinked as trashNote } from './notes.ts'
import { wrongRoutes } from './routes.ts'
import { fetchTasks, trashTask } from './tasks.ts'
import { projectsWithLink } from './trash-links.ts'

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
//   только после записи её пачки: сбой (ошибка, PipedriveBlocked) оставляет его на месте. Курсор
//   сделок — после всех чтений, которые от них зависят (товары сделок, задачи и заметки
//   перенесённых сделок).
// - Пользователи и справочники (воронки, этапы, типы задач, товары) читаются целиком каждый
//   опрос и каждое перечитывание, до очереди pipedrive_inbox — это 5 запросов; поэтому
//   /v1/recents для типов задач не нужен. Описания полей и справочник полей задач (варианты
//   важности, task-priority.ts) — раз в час (FieldCache процесса): им запись полей, а между ними —
//   те же описания для значений. Час считается, когда поля записаны: проход, который оборвался раньше,
//   оставляет чтение следующему. Значение, которое пришло раньше своего поля, дописывает запись полей
//   (fields.ts, fillWaiting). Поле, которое база не приняла, проход не обрывает: оно пропущено с
//   проблемой, и час идёт как обычно — следующее чтение описаний пишет его снова (тикет 48).
// - Участники (тикет 36) — у изменённых сделок воронок с маршрутом, где их больше одного: запрос на
//   сделку. Их контакты без копии в проекте сделки дочитываются вместе с её контактом.
// - Изменённые сделки дают ещё один проход: задачи и заметки сделок, у которых есть копия в другом
//   проекте (перенос: их update_time в Pipedrive не меняется). Ночная сверка (reconcile.ts)
//   догоняет остальное.
// - Воронка из списка «не переносить» (routes.ts) — не проблема: её сделки, их задачи и заметки
//   пропускаются (withSkippedDeals).
// - Записи, которых нет (404, 410), — удаление: копии в корзину; запись с `merged_to_id` —
//   объединение (mergeLinked). Удалённое синхронизация не стирает (В4). Корзина и объединение —
//   только в проектах зеркала.
// - Отказ Pipedrive по одной записи (не 404 и не остановка расхода: 403 без 429, 500) — ошибка
//   этой записи в итоге (`failed`) и журнале, опрос идёт дальше. Остановка расхода
//   (PipedriveBlocked, дневной лимит, предел токенов) прерывает проход без сдвига курсора.

/** Очереди pg-boss синхронизации (jobs/jobs.ts). */
export const PIPEDRIVE_QUEUES = {
  poll: 'pipedrive-poll',
  reconcile: 'pipedrive-reconcile',
  refresh: 'pipedrive-refresh',
  /** История сделок из changelog (history.ts, тикет crm-pipedrive-sync/19). */
  history: 'pipedrive-history',
} as const

/** Сущности, которые перечитываются по одной записи. */
export const REFRESH_ENTITIES = ['organization', 'contact', 'deal', 'task', 'note'] as const
export type RefreshEntity = (typeof REFRESH_ENTITIES)[number]

export function isRefreshEntity(name: unknown): name is RefreshEntity {
  return typeof name === 'string' && (REFRESH_ENTITIES as readonly string[]).includes(name)
}

/**
 * Сущность события вебхука Pipedrive v2 (`meta.entity`) → сущность перечитывания. Map, а не
 * объект: строка `constructor` или `__proto__` из очереди не находит здесь ничего.
 */
const INBOX_ENTITIES: ReadonlyMap<string, RefreshEntity> = new Map([
  ['organization', 'organization'],
  ['person', 'contact'],
  ['deal', 'deal'],
  ['activity', 'task'],
  ['note', 'note'],
])

/** Список реестра, в котором лежит запись сущности. */
const LIST_OF: Readonly<Record<RefreshEntity, ArchiveList>> = {
  organization: 'organizations',
  contact: 'persons',
  deal: 'deals',
  task: 'activities',
  note: 'notes',
}

/** Строк pipedrive_inbox за один опрос самое большее; остальные — следующим. */
export const INBOX_BATCH = 500

/** Как часто читать описания полей. */
export const FIELDS_EVERY_MS = 60 * 60 * 1000

/** Описания полей между опросами одного процесса: читаются раз в час. */
export interface FieldCache {
  /** Когда прочитаны описания, по которым записаны поля; null — таких нет. */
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

/**
 * Запись Pipedrive по id — чтением реестра (`fetchOne`, entities.ts); нет (404, 410) — null.
 * Другой отказ — ошибка.
 */
export async function fetchRecord(
  client: LoadClient,
  entity: RefreshEntity,
  id: number,
): Promise<unknown> {
  const { fetchOne } = entityDef(entity)
  if (fetchOne === null) throw new Error(`Pipedrive: ${entity} не читается по id`)
  try {
    return await fetchOne(client, id)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** Отказ Pipedrive по одной записи: сущность, id и код (`HTTP_<код>`) — без данных записи. */
export interface RecordFailure {
  entity: RefreshEntity
  id: number
  code: string
}

/**
 * Чтение и запись одной записи `fn`. Отказ Pipedrive по этой записи (не остановка расхода, не
 * 401 и не 429: 403, 500…) — в `failed`, результат null: проход идёт дальше, запись догонит
 * следующий проход или ночная сверка. Остановка расхода (PipedriveBlocked, дневной лимит, предел
 * токенов), 401 (токен недействителен), 429 и любая другая ошибка (база, соединение) — дальше:
 * проход прерывается без сдвига курсора.
 */
export async function oneRecord<T>(
  failed: RecordFailure[],
  entity: RefreshEntity,
  id: number,
  fn: () => Promise<T>,
): Promise<T | null> {
  try {
    return await fn()
  } catch (error) {
    const status = pipedriveStatus(error)
    // Без HTTP-кода (ошибка формата ответа, база) опрос тоже прерывается: запись догонит сверка.
    if (pipedriveEndsPass(error) || status === null) throw error
    failed.push({ entity, id, code: `HTTP_${status}` })
    return null
  }
}

/**
 * Запись в журнал о незаписанных записях прохода `pass` (опрос, сверка): по сущности — число и
 * первые 20 id с кодом, без данных записей.
 */
export function logUnwritten(
  log: (message: string) => void,
  pass: string,
  entities: readonly { name: string; result: EntityResult }[],
  failed: readonly RecordFailure[],
  suffix: string,
): void {
  const line = (name: string, list: readonly { id: number | string; code: string }[]) =>
    `${pass}: ${name} — не записано ${list.length} (${list
      .slice(0, 20)
      .map((f) => `${f.id} ${f.code}`)
      .join(', ')})${suffix}`
  for (const entry of entities) {
    if (entry.result.failed.length > 0) log(line(entry.name, entry.result.failed))
  }
  for (const entity of REFRESH_ENTITIES) {
    const own = failed.filter((f) => f.entity === entity)
    if (own.length > 0) log(line(`${entity} по id`, own))
  }
}

/**
 * Записи Pipedrive нет (удалена; 404, 410): копии в проектах `projects` (проекты зеркала) — в
 * корзину, не стираются (В4). Возвращает, сколько копий ушло в корзину.
 */
async function trashRecord(
  db: Kysely<Database>,
  entity: RefreshEntity,
  id: number,
  projects: ReadonlySet<string>,
): Promise<number> {
  switch (entity) {
    case 'organization':
    case 'contact':
      return (await trashParty(db, entity, id, projects)).length
    case 'deal':
      return (await trashDeal(db, id, null, projects)).length
    case 'task':
      return (await trashTask(db, id, null, projects)).filter((w) => w.outcome === 'trashed').length
    case 'note':
      return (await trashNote(db, id, null, projects)).length
  }
}

/** Объединение в Pipedrive в проектах `projects`: проигравшая `loser` — в победителя `winner`. */
async function mergeRecord(
  db: Kysely<Database>,
  entity: RefreshEntity,
  loser: number,
  winner: number,
  projects: ReadonlySet<string>,
): Promise<void> {
  if (entity === 'organization' || entity === 'contact') {
    await mergeParty(db, entity, loser, winner, projects)
  } else if (entity === 'deal') {
    await mergeDeal(db, loser, winner, projects)
  } else {
    // Задачи и заметки в CRM не объединяются: проигравшая — как удалённая.
    await trashRecord(db, entity, loser, projects)
  }
}

/**
 * Контекст для записи задач и заметок `raws`, когда есть воронки, которые решено не переносить
 * (тикет 31): список `deals` здесь — только изменённые сделки, и сделку, которой нет ни в нём, ни в
 * CRM, спрашивает `read`. Сделка такой воронки — задача или заметка пропускается, а не ждёт её
 * (PENDING_LINK) вечно.
 */
async function withSkippedDeals(
  ctx: LoadContext,
  raws: readonly unknown[],
  read: (id: number) => Promise<unknown>,
): Promise<LoadContext> {
  const pipelines = await ctx.skippedPipelines()
  if (pipelines.size === 0) return ctx
  const known = new Set<number | null>()
  for await (const raw of ctx.brief('deals')) known.add(recordId(raw))
  const skippedDeals = new Set(await ctx.skippedDeals())
  for (const raw of raws) {
    const id = idField(raw, 'deal_id')
    if (id === null || known.has(id)) continue
    known.add(id)
    if ((await projectsWithLink(ctx.db, 'deal', id)).length > 0) continue
    if (pipelines.has(idField(await read(id), 'pipeline_id') ?? 0)) skippedDeals.add(id)
  }
  return { ...ctx, skippedDeals: async () => skippedDeals }
}

/**
 * Участники сделок `raws` (fetchParticipants) — для списка `deal_participants`. Отказ Pipedrive
 * по одной сделке — в `failed`, её участников спросит ночная сверка.
 */
export async function fetchDealParticipants(
  opts: Pick<SyncOptions, 'db' | 'client'>,
  ctx: LoadContext,
  raws: readonly unknown[],
  failed: RecordFailure[],
): Promise<unknown[]> {
  const routes = await ctx.routes()
  const found: unknown[] = []
  for (const raw of uniqueById([...raws])) {
    const id = recordId(raw)
    if (id === null) continue
    const own = await oneRecord(failed, 'deal', id, () =>
      fetchParticipants(opts.client, routes, [raw]),
    )
    if (own === null) await participantsUnread(opts.db, id)
    else found.push(...own)
  }
  return found
}

/** Пишет записи `raws` сущности `entity` обычным путём (сделка — и её товары и участники). */
export async function writeRecords(
  opts: Pick<SyncOptions, 'client'>,
  ctx: LoadContext,
  entity: RefreshEntity,
  raws: unknown[],
): Promise<EntityResult> {
  const ids = new Set(raws.map((raw) => recordId(raw) ?? 0))
  ctx.setList(LIST_OF[entity], raws)
  const own =
    entity === 'task' || entity === 'note'
      ? await withSkippedDeals(ctx, raws, (id) => fetchRecord(opts.client, 'deal', id))
      : ctx
  const result = await entityDef(entity).write(own, ids)
  if (entity === 'deal') {
    ctx.setList('deal_products', await fetchDealProducts(opts.client, raws))
    mergeResult(result, await entityDef('deal_product').write(ctx, ids))
    ctx.setList('deal_participants', await fetchParticipants(opts.client, await ctx.routes(), raws))
    mergeResult(result, await entityDef('deal_participant').write(ctx, ids))
  }
  return result
}

/**
 * Перечитывает запись по id и пишет её обычным путём: нет в Pipedrive — удаление, объединена
 * (`merged_to_id`) — объединение, иначе запись (удалённая `is_deleted` — тоже удаление, его
 * делает запись модуля сущности с временем удаления). Корзина и объединение — в проектах
 * контекста (проекты зеркала). `known` — запись, которую этот проход по id уже прочитал (null — её нет).
 */
export async function refreshRecord(
  opts: SyncOptions,
  ctx: LoadContext,
  entity: RefreshEntity,
  id: number,
  known?: unknown,
): Promise<'trashed' | 'merged' | 'written' | 'skipped'> {
  const raw = known === undefined ? await fetchRecord(opts.client, entity, id) : known
  if (raw === null || raw === undefined) {
    await trashRecord(opts.db, entity, id, ctx.projects)
    return 'trashed'
  }
  const winner = idField(raw, 'merged_to_id')
  if (winner !== null && winner !== id) {
    await mergeRecord(opts.db, entity, id, winner, ctx.projects)
    return 'merged'
  }
  if (recordId(raw) !== id) return 'skipped'
  if (entity === 'organization' || entity === 'contact' || entity === 'deal') {
    ctx.confirmed[entity].add(id)
  }
  await writeRecords(opts, ctx, entity, [raw])
  return 'written'
}

// ─── Контекст записи ─────────────────────────────────────────────────────────────────────────

/**
 * Контекст записи проектов `projects`: пользователи и справочники (воронки, этапы, типы задач,
 * товары) — из Pipedrive каждый запуск, до очереди pipedrive_inbox и перечитывания: задаче
 * нужны типы задач, иначе она ждала бы тип (PENDING_LINK). Описания полей — из FieldCache, если
 * им меньше часа, иначе из Pipedrive. `writeFields` — описания прочитаны сейчас: записать поля, и только
 * после этого описания свежие; null — писать нечего. `source` — откуда длинные списки (сверка); у опроса
 * они в памяти.
 */
export async function prepareContext(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
  source: ListSource | ListSource['read'] = async () => null,
): Promise<{ ctx: LoadContext; writeFields: (() => Promise<EntityResult>) | null }> {
  const ctx = createLoadContext(opts.db, projects, source, opts.now())
  ctx.fresh = true
  const put = (lists: Partial<Record<ArchiveList, unknown[]>>) => {
    for (const [list, items] of Object.entries(lists)) ctx.setList(list as ArchiveList, items ?? [])
  }
  put(await entityDef('user').fetchAll(opts.client, ctx))
  put(await entityDef('dictionary').fetchAll(opts.client, ctx))
  const fields = entityDef('field')
  const cache = opts.fieldCache ?? newFieldCache()
  const now = opts.now()
  const fresh = cache.at !== null && now.getTime() - cache.at.getTime() < FIELDS_EVERY_MS
  if (!fresh) {
    cache.at = null
    const known = cache.lists.activity_fields ?? []
    cache.lists = await fetchFieldLists(opts.client, async (client) => {
      try {
        return await fetchTaskFields(client)
      } catch (error) {
        // Справочник нужен только важности задач: без него опрос и сверка идут дальше (тикет 35), а
        // стоящую важность не трогают (task-priority.ts).
        if (pipedriveEndsPass(error) || !refused(error)) throw error
        opts.log(`Справочник полей задач не прочитан: ${(error as Error).message}`)
        return known
      }
    })
  }
  for (const list of fields.lists) ctx.setList(list, cache.lists[list] ?? [])
  const writeFields = async () => {
    const result = await fields.write(ctx)
    cache.at = now
    return result
  }
  return { ctx, writeFields: fresh ? null : writeFields }
}

// ─── Курсоры ─────────────────────────────────────────────────────────────────────────────────

/**
 * Курсоры опроса: сущность → `last_update_time` (null — записей ещё не было). Курсора `deal`
 * нет — первичной загрузки не было.
 */
export async function readCursors(db: Kysely<Database>): Promise<Map<string, Date | null>> {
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

/**
 * Проект загруженной воронки изменили мимо `route set` (routes.ts) — опрос, сверка и перечитывание
 * останавливаются до первого запроса и записи. Причина — и в журнале: ошибку задачи pg-boss держит
 * только в своей таблице.
 */
export async function stopOnWrongRoutes({ db, log }: SyncOptions): Promise<void> {
  const wrong = await wrongRoutes(db)
  if (wrong === null) return
  const text = `${wrong.reason}. Нужна верная привязка воронки или новая база — раздел «Проект загруженной воронки» в docs/setup/pipedrive-sync.md`
  log(`Синхронизация Pipedrive остановлена: ${text}`)
  throw new Error(text)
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
  /** Записи, которые не прочитались по id (очередь, контакты сделок). */
  failed: RecordFailure[]
}

const skipped = (status: PollResult['status']): PollResult => ({
  status,
  inbox: 0,
  entities: [],
  failed: [],
})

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
  await stopOnWrongRoutes(opts)
  const { ctx, writeFields } = await prepareContext(opts, projects)
  const failed: RecordFailure[] = []
  const inbox = await processInbox(opts, ctx, failed)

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
  for (const [list, items] of changed) ctx.setList(list, items)
  if (polled.has('deal')) {
    const deals = await ctx.list('deals')
    ctx.setList('deal_participants', await fetchDealParticipants(opts, ctx, deals, failed))
  }
  if (polled.has('deal') && polled.has('contact') && polled.has('organization')) {
    // Контакты и организации изменённых сделок и лидов, у которых нет копии в проекте маршрута сделки
    // (сделку перенесли в другой проект): их версия не менялась, но без копии там сделка ждала
    // бы досвязывания (PENDING_LINK) до ночной сверки. Курсор они не двигают.
    await addMissingParties(opts, ctx, failed)
  }

  const out: PollResult['entities'] = []
  const done = async (name: LoadEntity, records: unknown[], result: EntityResult) => {
    await saveCursor(opts.db, name, maxUpdateTime(records), startedAt)
    out.push({ name, records: records.length, result })
  }

  await done('user', await ctx.list('users'), (await ctx.users()).result)
  await done('dictionary', [], await writeDictionaries(ctx))
  if (writeFields) await done('field', [], await writeFields())
  for (const name of ['organization', 'contact'] as const) {
    if (!polled.has(name)) continue
    await done(name, changed.get(LIST_OF[name]) ?? [], await entityDef(name).write(ctx))
  }

  if (polled.has('deal')) {
    const deals = await ctx.list('deals')
    const result = await entityDef('deal').write(ctx)
    ctx.setList('deal_products', await fetchDealProducts(opts.client, deals))
    const products = await entityDef('deal_product').write(ctx)
    const participants = await entityDef('deal_participant').write(ctx)

    // Задачи и заметки сделок, перенесённых в другой проект: их update_time не меняется.
    const moved = await movedDeals(ctx, deals)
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
    // Курсор сделок — после всех чтений, которые от них зависят (товары, задачи и заметки
    // перенесённых сделок): остановка расхода там (429, 403) оставляет его на месте, и
    // следующий опрос перечитает эти сделки.
    // История сделок (тикет 19): сделка не старше курсора, уже пройденная историей, — на повтор;
    // до сохранения курсора: падение между ними не теряет постановку (опрос перечитает сделки).
    const since = cursors.get('deal') ?? new Date(0)
    await queueDealHistory(
      opts.db,
      deals.flatMap((raw) => {
        const at = updateTime(raw)
        return at !== null && at >= since ? (recordId(raw) ?? []) : []
      }),
      opts.log,
    )
    await done('deal', deals, result)
    await done('deal_product', [], products)
    await done('deal_participant', [], participants)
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
    const own = await withSkippedDeals(ctx, await ctx.list(LIST_OF[name]), (id) =>
      oneRecord(failed, 'deal', id, () => fetchRecord(opts.client, 'deal', id)),
    )
    const result = await entityDef(name).write(own)
    await done(name, changed.get(LIST_OF[name]) ?? [], result)
  }

  logUnwritten(opts.log, 'Опрос Pipedrive', out, failed, '; догонит ночная сверка')
  return { status: 'done', inbox, entities: out, failed }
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
 * Дописывает в списки персон и организаций контекста те, на которые ссылаются изменённые сделки,
 * их участники и изменённые лиды (и организации этих персон), если в проекте маршрута сделки (у
 * лида — в проекте по умолчанию) у них нет копии. Нет в Pipedrive или отказ по записи (в `failed`) —
 * пропуск: удаление найдёт сверка, отказ — следующий проход.
 */
async function addMissingParties(
  opts: SyncOptions,
  ctx: LoadContext,
  failed: RecordFailure[],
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
    const raw = await oneRecord(failed, entity, id, () => fetchRecord(opts.client, entity, id))
    if (raw === null || recordId(raw) !== id || idField(raw, 'merged_to_id') !== null) return null
    added[entity].push(raw)
    return raw
  }
  /** Люди записи с их организациями и её организация. */
  const parties = async (people: (number | null)[], org: number | null, project: string) => {
    for (const id of people) {
      const person = await ensure('contact', id, project)
      if (person !== null) await ensure('organization', idField(person, 'org_id'), project)
    }
    await ensure('organization', org, project)
  }
  const participants = new Map<number, number[]>()
  for (const raw of await ctx.list('deal_participants')) {
    const record = participantsOf(raw)
    if (record) participants.set(record.id, otherPersons(record))
  }
  for (const raw of await ctx.list('deals')) {
    const deal = raw as { pipeline_id?: unknown; is_deleted?: unknown }
    if (deal.is_deleted === true) continue
    const project = routes.get(Number(deal.pipeline_id))
    if (project === undefined || !ctx.projects.has(project)) continue
    const others = participants.get(recordId(raw) ?? 0) ?? []
    await parties([idField(raw, 'person_id'), ...others], idField(raw, 'org_id'), project)
  }
  const leadProject = await ctx.defaultProject()
  for (const raw of ctx.projects.has(leadProject) ? await ctx.list('leads') : []) {
    await parties([idField(raw, 'person_id')], idField(raw, 'organization_id'), leadProject)
  }
  if (added.contact.length > 0) ctx.setList('persons', [...lists.contact, ...added.contact])
  if (added.organization.length > 0) {
    ctx.setList('organizations', [...lists.organization, ...added.organization])
  }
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
async function processInbox(
  opts: SyncOptions,
  ctx: LoadContext,
  failed: RecordFailure[],
): Promise<number> {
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
    const entity = INBOX_ENTITIES.get(row.entity)
    const id = Number(row.pipedrive_id)
    const key = `${row.entity}:${row.pipedrive_id}`
    // Сущность, которую синхронизация не пишет, или id не того вида — строка просто отмечается.
    if (done.has(key)) {
      // Повтор события о той же записи в пачке: перечитана один раз.
    } else if (entity !== undefined && Number.isSafeInteger(id) && id > 0) {
      done.add(key)
      await oneRecord(failed, entity, id, () => refreshRecord(opts, ctx, entity, id))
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
    await stopOnWrongRoutes(opts)
    const { ctx, writeFields } = await prepareContext(opts, projects)
    // Иначе каждое перечитывание до ближайшего опроса читало бы описания заново.
    const result = await writeFields?.()
    const fields = result ? [{ name: 'field', result }] : []
    logUnwritten(opts.log, 'Перечитывание Pipedrive', fields, [], '')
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
 * Ошибка Pipedrive, после которой проход не продолжается, чья бы запись ни была в работе:
 * остановка расхода, 401 (токен недействителен), 429 (лимит не отпустил), запрос не дошёл до
 * Pipedrive (сеть). Общая для опроса (`oneRecord`) и истории сделок (`history.ts`).
 */
export function pipedriveEndsPass(error: unknown): boolean {
  if (isPipedriveStop(error) || error instanceof PipedriveUnavailable) return true
  const status = pipedriveStatus(error)
  return status === 401 || status === 429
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
