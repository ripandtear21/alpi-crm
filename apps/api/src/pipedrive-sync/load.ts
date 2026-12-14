import { type Database, setPipedriveMirror, withProject } from '@alpi/db'
import {
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely'
import { QUEUES } from '../jobs/jobs.ts'
import { PipedriveError } from '../pipedrive-filters/client.ts'
import {
  type ArchiveList,
  createRun,
  hasList,
  isRunName,
  readList,
  runExists,
  writeList,
} from './archive.ts'
import { DEFAULT_PROJECT_CODE, defaultProjectId as findDefaultProject } from './contacts.ts'
import {
  createLoadContext,
  ENTITIES,
  type EntityResult,
  emptyResult,
  entityDef,
  LOAD_ENTITIES,
  type LoadClient,
  type LoadContext,
  type LoadEntity,
  maxUpdateTime,
  recordId,
} from './entities.ts'
import { PENDING_LINK } from './issues.ts'
import { listRoutes } from './routes.ts'

// Первичная загрузка из Pipedrive (тикет crm-pipedrive-sync/15; spec.md, «Первичная загрузка»;
// ADR 0008): шаг 1 — списки в архив (archive.ts), шаг 2 — запись из архива по реестру
// (entities.ts), шаг 3 — досвязывание (PENDING_LINK) до трёх проходов. Итог — числа без
// персональных данных.
//
// - Проекты загрузки задаёт владелец (`--project <код>=<id>`); загрузка не начинается, если
//   маршрут воронки или проект по умолчанию (ALPI) ведёт в проект не из их числа: туда
//   синхронизация писала бы мимо зеркала.
// - До первой записи проекты загрузки ставятся в зеркало (`setPipedriveMirror`, служебная роль):
//   API отказывает в изменениях (тикет 04). Задачи pg-boss, которые меняют данные проекта и
//   поставлены до зеркала (массовая операция, удаление и смена типа поля, повтор входящих), API
//   уже не остановит: пока такая задача в очереди или идёт, загрузка не начинается (зеркало
//   остаётся включённым — новых таких задач не будет).
// - Состояние запуска — строка `pipedrive_cursor` с entity = 'load': папка архива и записанные
//   сущности. Оборванная загрузка (ошибка Pipedrive, базы, процесс убит) продолжается со
//   следующего запуска: списки, которые уже в архиве, не перечитываются из Pipedrive, записанные
//   сущности не пишутся заново. После записи сущности — её курсор опроса (`last_update_time` —
//   наибольший `update_time` архива, `last_full_at` — время запуска).
// - `--dry-run` — та же запись одной транзакцией роли приложения, которая в конце откатывается
//   (createDryRunDb): в базе не остаётся ничего, зеркало не включается (флаг ставит служебная
//   роль своей транзакцией — его не откатить; запись синхронизации флаг не проверяет).
// - Загрузки не идут одновременно: advisory lock служебной роли на время загрузки.

/** Сущность строки состояния загрузки в `pipedrive_cursor`. */
export const LOAD_STATE_ENTITY = 'load'
/** Проходов досвязывания самое большее (тикет 15). */
export const MAX_RELINK_PASSES = 3
/**
 * Очереди pg-boss, задачи которых меняют данные проекта (jobs/jobs.ts): массовая операция,
 * окончательное удаление и смена типа поля, повтор входящих.
 */
export const DATA_QUEUES = [
  QUEUES.bulk,
  QUEUES.fieldPurge,
  QUEUES.fieldRetype,
  QUEUES.inboundReplay,
] as const

/** Ошибка, которую видит владелец: без данных записей и без токена. */
export class LoadError extends Error {
  override name = 'LoadError'
}

export interface LoadProject {
  code: string
  id: string
}

export interface LoadOptions {
  /** Роль приложения (DATABASE_URL); для --dry-run — createDryRunDb. */
  db: Kysely<Database>
  /** Служебная роль (MIGRATION_DATABASE_URL): зеркало проектов и очередь pg-boss. */
  serviceDb: Kysely<Database>
  client: LoadClient
  /** Папка архива (PIPEDRIVE_SYNC_ARCHIVE_DIR). */
  archiveRoot: string
  projects: LoadProject[]
  /** Сущности; не задано — все (LOAD_ENTITIES). */
  entities?: readonly LoadEntity[]
  dryRun: boolean
  /** Имя папки запуска в архиве (`--from-archive`): писать из неё. */
  fromArchive?: string
  /** Токен: строки архива с ним пишутся с `***`. */
  secret: string
  now: () => Date
  log(message: string): void
}

/** Сделки одного этапа и валюты: число и сумма (в копейках/центах). */
export interface PipelineRow {
  pipelineId: number | null
  stageId: number
  currency: string
  pipedrive: { count: number; cents: number }
  crm: { count: number; cents: number }
}

export interface LoadResult {
  run: string
  dryRun: boolean
  /** Продолжена оборванная загрузка (или --from-archive той же папки). */
  resumed: boolean
  projects: (LoadProject & { mirror: boolean })[]
  archived: { list: ArchiveList; count: number; fetched: boolean }[]
  entities: { name: LoadEntity; records: number; skipped: boolean; result: EntityResult }[]
  relink: {
    passes: number
    fetched: number
    notFound: number
    entities: { name: LoadEntity; result: EntityResult }[]
  }
  pipelines: PipelineRow[]
  /** Открытые проблемы: код проекта (`account` — без проекта), код проблемы, число. */
  issues: { project: string; code: string; open: number }[]
  /** Задачи pg-boss проектов в очереди (--dry-run только предупреждает). */
  pendingJobs: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROJECT_CODE = /^[a-z0-9][a-z0-9_-]{0,39}$/

/** `<код>=<id проекта>` из `--project`; не того вида — LoadError. */
export function parseProjectArg(arg: string): LoadProject {
  const [code = '', id = '', ...rest] = arg.split('=')
  if (rest.length > 0 || !PROJECT_CODE.test(code) || !UUID.test(id)) {
    throw new LoadError('--project — <код проекта>=<id проекта (uuid)>, например alpi=…')
  }
  return { code, id: id.toLowerCase() }
}

// ─── --dry-run: вся запись — одна транзакция с откатом ───────────────────────────────────────

/**
 * Драйвер --dry-run: все запросы идут одним соединением `conn`, на котором уже открыта
 * транзакция; транзакции модулей (withProject, withSyncProject) — точки сохранения внутри неё.
 * Настройки транзакции (`set_config(…, true)`) живут до конца внешней транзакции, поэтому после
 * каждой транзакции модуля верхнего уровня проект и флаг синхронизации сбрасываются — как при её
 * настоящем конце.
 */
class DryRunDriver implements Driver {
  readonly #connection: DatabaseConnection
  #depth = 0

  constructor(conn: Kysely<Database>) {
    this.#connection = {
      executeQuery: <R>(query: CompiledQuery) => conn.executeQuery<R>(query),
      streamQuery: () => {
        throw new Error('--dry-run: потоковые запросы не поддержаны')
      },
    }
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.#connection
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    this.#depth += 1
    await connection.executeQuery(CompiledQuery.raw(`savepoint dry_run_${this.#depth}`))
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw(`release savepoint dry_run_${this.#depth}`))
    await this.#end(connection)
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    const name = `dry_run_${this.#depth}`
    await connection.executeQuery(CompiledQuery.raw(`rollback to savepoint ${name}`))
    await connection.executeQuery(CompiledQuery.raw(`release savepoint ${name}`))
    await this.#end(connection)
  }

  async #end(connection: DatabaseConnection): Promise<void> {
    this.#depth -= 1
    if (this.#depth === 0) {
      await connection.executeQuery(
        CompiledQuery.raw(
          "select set_config('app.project_id', '', true), set_config('app.sync_source', '', true)",
        ),
      )
    }
  }

  /** Соединение принадлежит withDryRun: его не отпускают и не закрывают здесь. */
  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}

/**
 * Выполняет `fn` с подключением --dry-run: одно соединение `db` (роль приложения), одна
 * транзакция, которая в конце откатывается всегда — и после успеха, и после ошибки. В базе не
 * остаётся ничего из записанного через это подключение.
 */
export async function withDryRun<T>(
  db: Kysely<Database>,
  fn: (dry: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return db.connection().execute(async (conn) => {
    await sql`begin`.execute(conn)
    try {
      const driver = new DryRunDriver(conn)
      const dialect: Dialect = {
        createAdapter: () => new PostgresAdapter(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (introspected) => new PostgresIntrospector(introspected),
        createDriver: () => driver,
      }
      return await fn(new Kysely<Database>({ dialect }))
    } finally {
      await sql`rollback`.execute(conn)
    }
  })
}

// ─── Блокировка загрузки ─────────────────────────────────────────────────────────────────────

/**
 * Выполняет `fn` под advisory lock служебной роли: вторая загрузка в это время не начинается.
 * Блокировка сессии — на отдельном соединении, на время всей загрузки.
 */
export async function withLoadLock<T>(
  serviceDb: Kysely<Database>,
  fn: () => Promise<T>,
): Promise<T> {
  return serviceDb.connection().execute(async (conn) => {
    const { rows } = await sql<{ locked: boolean }>`
      select pg_try_advisory_lock(hashtext('alpi.pipedrive-sync.load')) as locked
    `.execute(conn)
    if (rows[0]?.locked !== true) {
      throw new LoadError('Загрузка уже идёт в другом процессе: дождитесь её конца')
    }
    try {
      return await fn()
    } finally {
      await sql`select pg_advisory_unlock(hashtext('alpi.pipedrive-sync.load'))`.execute(conn)
    }
  })
}

// ─── Проверки до записи ──────────────────────────────────────────────────────────────────────

/**
 * Проекты загрузки: каждый есть и у него этот код; есть маршруты, и все они ведут в проекты
 * загрузки; проект по умолчанию — среди них.
 */
async function checkProjects(db: Kysely<Database>, projects: LoadProject[]): Promise<void> {
  if (projects.length === 0) throw new LoadError('Нужен хотя бы один --project <код>=<id проекта>')
  const ids = new Set(projects.map((p) => p.id))
  if (ids.size !== projects.length) throw new LoadError('Проект в --project указан дважды')
  const rows = await db
    .selectFrom('project')
    .select(['id', 'code'])
    .where('id', 'in', [...ids])
    .execute()
  for (const project of projects) {
    const row = rows.find((r) => r.id === project.id)
    if (!row) throw new LoadError(`Проекта ${project.id} нет`)
    if (row.code !== project.code) {
      throw new LoadError(`У проекта ${project.id} код «${row.code}», а не «${project.code}»`)
    }
  }
  const routes = await listRoutes(db)
  if (routes.length === 0) {
    throw new LoadError(
      'Маршрутов воронок нет: сначала pipedrive-sync route set <id воронки> <код проекта>',
    )
  }
  for (const route of routes) {
    if (!ids.has(route.projectId)) {
      throw new LoadError(
        `Маршрут воронки ${route.pipedrivePipelineId} ведёт в проект «${route.projectCode}», которого нет среди --project`,
      )
    }
  }
  let fallback: string
  try {
    fallback = await findDefaultProject(db)
  } catch {
    throw new LoadError(
      `Нет проекта по умолчанию «${DEFAULT_PROJECT_CODE}»: туда идут контакты без сделок`,
    )
  }
  if (!ids.has(fallback)) {
    throw new LoadError(
      `Проект по умолчанию «${DEFAULT_PROJECT_CODE}» (контакты без сделок, задачи и заметки двух проектов) должен быть среди --project`,
    )
  }
}

/** Задачи pg-boss проектов `ids`, которые меняют данные и ещё не закончились. */
async function countPendingJobs(serviceDb: Kysely<Database>, ids: string[]): Promise<number> {
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from pgboss.job
    where name in (${sql.join([...DATA_QUEUES])})
      and state in ('created', 'retry', 'active')
      and data->>'projectId' in (${sql.join(ids)})
  `.execute(serviceDb)
  return rows[0]?.n ?? 0
}

// ─── Состояние и курсоры ─────────────────────────────────────────────────────────────────────

interface LoadState {
  run: string
  written: LoadEntity[]
}

async function readState(db: Kysely<Database>): Promise<LoadState | null> {
  const row = await db
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', LOAD_STATE_ENTITY)
    .executeTakeFirst()
  const state = row?.backfill_state as { run?: unknown; written?: unknown } | null | undefined
  if (!state || typeof state.run !== 'string' || !isRunName(state.run)) return null
  const written = Array.isArray(state.written)
    ? state.written.filter((n): n is LoadEntity => LOAD_ENTITIES.includes(n as LoadEntity))
    : []
  return { run: state.run, written }
}

async function saveState(db: Kysely<Database>, state: LoadState | null, at?: Date): Promise<void> {
  const backfill = state === null ? null : JSON.stringify(state)
  await db
    .insertInto('pipedrive_cursor')
    .values({
      entity: LOAD_STATE_ENTITY,
      backfill_state: backfill,
      ...(at ? { last_full_at: at } : {}),
    })
    .onConflict((oc) =>
      oc.column('entity').doUpdateSet({
        backfill_state: backfill,
        ...(at ? { last_full_at: at } : {}),
      }),
    )
    .execute()
}

/** Курсор опроса сущности: наибольший `update_time` записанного (не меньше прежнего). */
async function saveCursor(db: Kysely<Database>, entity: LoadEntity, last: Date | null, at: Date) {
  await db
    .insertInto('pipedrive_cursor')
    .values({ entity, last_update_time: last, last_full_at: at })
    .onConflict((oc) =>
      oc.column('entity').doUpdateSet({
        last_update_time: sql`greatest(pipedrive_cursor.last_update_time, excluded.last_update_time)`,
        last_full_at: at,
      }),
    )
    .execute()
}

// ─── Досвязывание ────────────────────────────────────────────────────────────────────────────

/** Открытые PENDING_LINK проектов загрузки и аккаунта: сущность проблемы → id Pipedrive. */
async function openPendingLinks(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
): Promise<Map<string, Set<number>>> {
  const found = new Map<string, Set<number>>()
  const put = (entity: string, id: string) => {
    const n = Number(id)
    if (!Number.isSafeInteger(n) || n <= 0) return
    const set = found.get(entity) ?? new Set<number>()
    set.add(n)
    found.set(entity, set)
  }
  for (const projectId of projects) {
    const rows = await withProject(db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select(['entity', 'pipedrive_id'])
        .where('code', '=', PENDING_LINK)
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const r of rows) put(r.entity, r.pipedrive_id)
  }
  const { rows } = await sql<{ entity: string; pipedrive_id: string }>`
    select entity, pipedrive_id from pipedrive_account_issues()
    where code = ${PENDING_LINK} and resolved_at is null
  `.execute(db)
  for (const r of rows) put(r.entity, r.pipedrive_id)
  return found
}

/** Список, в котором ищутся записи сущности по id досвязывания (товары сделок — по сделке). */
function idList(name: LoadEntity): ArchiveList {
  const def = entityDef(name)
  return name === 'deal_product' ? 'deals' : (def.cursorList ?? def.lists[0] ?? 'users')
}

/** Ответ Pipedrive «записи нет» в тексте PipedriveError (client.ts: «Pipedrive ответил <код> на …»). */
const NOT_FOUND = /^Pipedrive ответил (404|410) /

/** Сущности, которые досвязывание умеет дочитать из Pipedrive по id, в порядке зависимостей. */
const FETCHABLE: readonly LoadEntity[] = ['organization', 'contact', 'deal']

function mergeInto(target: EntityResult, source: EntityResult): void {
  for (const [k, v] of Object.entries(source.outcomes)) {
    target.outcomes[k] = (target.outcomes[k] ?? 0) + v
  }
  target.failed.push(...source.failed)
}

/**
 * Шаг 3 — до MAX_RELINK_PASSES проходов: записи с открытой PENDING_LINK пишутся из архива
 * заново (та же версия досвязывает), а записи, на которые они ссылаются и которых в архиве нет
 * (созданы в Pipedrive, пока шла выгрузка), дочитываются по id, дописываются в архив и пишутся
 * первыми.
 */
async function relink(
  options: LoadOptions,
  ctx: LoadContext,
  run: string,
  entities: ReadonlySet<LoadEntity>,
): Promise<LoadResult['relink']> {
  const out: LoadResult['relink'] = { passes: 0, fetched: 0, notFound: 0, entities: [] }
  const resultOf = (name: LoadEntity) => {
    let entry = out.entities.find((e) => e.name === name)
    if (!entry) {
      entry = { name, result: emptyResult() }
      out.entities.push(entry)
    }
    return entry.result
  }
  for (let pass = 1; pass <= MAX_RELINK_PASSES; pass++) {
    const pending = await openPendingLinks(options.db, ctx.projects)
    const work = new Map<LoadEntity, Set<number>>()
    for (const def of ENTITIES) {
      const ids = def.issueEntity ? pending.get(def.issueEntity) : undefined
      if (entities.has(def.name) && ids && ids.size > 0) work.set(def.name, new Set(ids))
    }
    if (work.size === 0) break
    out.passes = pass
    options.log(`Досвязывание, проход ${pass}`)

    const archived = async (name: LoadEntity) =>
      new Map((await ctx.list(idList(name))).map((raw) => [recordId(raw), raw]))
    const missing = new Map<LoadEntity, Set<number>>()
    const need = (name: LoadEntity, id: number) => {
      const set = missing.get(name) ?? new Set<number>()
      set.add(id)
      missing.set(name, set)
    }
    for (const [name, ids] of work) {
      const records = await archived(name)
      for (const id of ids) {
        const raw = records.get(id)
        if (raw === undefined) {
          // Строк товаров ждёт сделка, которой нет в архиве: дочитать сделку.
          if (name === 'deal_product') need('deal', id)
          continue
        }
        for (const [ref, refIds] of Object.entries(entityDef(name).references(raw))) {
          const refName = ref as LoadEntity
          if (!entities.has(refName)) continue
          const known = await archived(refName)
          for (const refId of refIds ?? []) if (!known.has(refId)) need(refName, refId)
        }
      }
    }

    const fetchedIds = new Map<LoadEntity, Set<number>>()
    for (const name of FETCHABLE) {
      const ids = missing.get(name)
      const def = entityDef(name)
      if (!ids || !def.fetchOne) continue
      const list = idList(name)
      const added: unknown[] = []
      for (const id of ids) {
        let raw: unknown
        try {
          raw = await def.fetchOne(options.client, id)
        } catch (error) {
          // Нет в Pipedrive (404, 410 — удалена): проблема останется в итоге. Остальное (сбой,
          // лимит, блокировка) — остановка: следующий запуск повторит досвязывание.
          if (!(error instanceof PipedriveError) || !NOT_FOUND.test(error.message)) throw error
          out.notFound += 1
          continue
        }
        if (recordId(raw) !== id) {
          out.notFound += 1
          continue
        }
        added.push(raw)
        const set = fetchedIds.get(name) ?? new Set<number>()
        set.add(id)
        fetchedIds.set(name, set)
      }
      if (added.length > 0) {
        const items = [...(await ctx.list(list)), ...added]
        await writeList(options.archiveRoot, run, list, items, options.secret)
        ctx.setList(list, items)
        out.fetched += added.length
      }
    }

    for (const def of ENTITIES) {
      if (!entities.has(def.name)) continue
      const ids = new Set([...(work.get(def.name) ?? []), ...(fetchedIds.get(def.name) ?? [])])
      if (ids.size === 0) continue
      mergeInto(resultOf(def.name), await def.write(ctx, ids))
    }
  }
  return out
}

// ─── Итог: сделки по воронкам и этапам, проблемы ─────────────────────────────────────────────

const cents = (value: unknown) => {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

async function pipelineRows(ctx: LoadContext): Promise<PipelineRow[]> {
  const stagePipeline = new Map<number, number>()
  for (const raw of await ctx.list('stages')) {
    const stage = raw as { id?: unknown; pipeline_id?: unknown }
    if (typeof stage.id === 'number' && typeof stage.pipeline_id === 'number') {
      stagePipeline.set(stage.id, stage.pipeline_id)
    }
  }
  const rows = new Map<string, PipelineRow>()
  const row = (stageId: number, currency: string, pipelineId: number | null) => {
    const key = `${stageId}:${currency}`
    let r = rows.get(key)
    if (!r) {
      r = {
        pipelineId: pipelineId ?? stagePipeline.get(stageId) ?? null,
        stageId,
        currency,
        pipedrive: { count: 0, cents: 0 },
        crm: { count: 0, cents: 0 },
      }
      rows.set(key, r)
    }
    return r
  }
  // Pipedrive: живые сделки архива (открытые и архивные списки; повтор id — последний).
  const deals = new Map<number, Record<string, unknown>>()
  for (const raw of await ctx.list('deals')) {
    const id = recordId(raw)
    if (id) deals.set(id, raw as Record<string, unknown>)
  }
  for (const deal of deals.values()) {
    if (deal.is_deleted === true || deal.status === 'deleted') continue
    if (typeof deal.stage_id !== 'number') continue
    const currency = typeof deal.currency === 'string' ? deal.currency.trim() : ''
    const r = row(
      deal.stage_id,
      currency,
      typeof deal.pipeline_id === 'number' ? deal.pipeline_id : null,
    )
    r.pipedrive.count += 1
    r.pipedrive.cents += cents(deal.value)
  }
  // CRM: живые сделки со ссылкой Pipedrive (и архивные) по этапу Pipedrive.
  for (const projectId of ctx.projects) {
    const { rows: found } = await withProject(ctx.db, projectId, (trx) =>
      sql<{ stage: string; currency: string; n: number; total: string }>`
        select s.external_id as stage, d.currency, count(*)::int as n,
          coalesce(sum(d.amount), 0)::text as total
        from deal d
        join external_link s on s.project_id = d.project_id and s.entity_type = 'stage'
          and s.source = 'pipedrive' and s.entity_id = d.stage_id::text
        where d.deleted_at is null
          and exists (
            select 1 from external_link l
            where l.project_id = d.project_id and l.entity_type = 'deal'
              and l.source = 'pipedrive' and l.entity_id = d.id::text
          )
        group by 1, 2
      `.execute(trx),
    )
    for (const f of found) {
      const r = row(Number(f.stage), f.currency, null)
      r.crm.count += f.n
      r.crm.cents += cents(f.total)
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      (a.pipelineId ?? 0) - (b.pipelineId ?? 0) ||
      a.stageId - b.stageId ||
      a.currency.localeCompare(b.currency),
  )
}

async function openIssues(
  db: Kysely<Database>,
  projects: LoadProject[],
): Promise<LoadResult['issues']> {
  const out: LoadResult['issues'] = []
  for (const project of projects) {
    const rows = await withProject(db, project.id, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select(['code', (eb) => eb.fn.countAll<number>().as('n')])
        .where('resolved_at', 'is', null)
        .groupBy('code')
        .orderBy('code')
        .execute(),
    )
    for (const r of rows) out.push({ project: project.code, code: r.code, open: Number(r.n) })
  }
  const { rows } = await sql<{ code: string; n: number }>`
    select code, count(*)::int as n from pipedrive_account_issues()
    where resolved_at is null group by code order by code
  `.execute(db)
  for (const r of rows) out.push({ project: 'account', code: r.code, open: r.n })
  return out
}

// ─── Загрузка ────────────────────────────────────────────────────────────────────────────────

/** Первичная загрузка: архив, запись по реестру, досвязывание, итог. */
export async function runLoad(options: LoadOptions): Promise<LoadResult> {
  const startedAt = options.now()
  const requested = new Set(options.entities ?? LOAD_ENTITIES)
  const { db } = options
  await checkProjects(db, options.projects)
  const ids = options.projects.map((p) => p.id)

  if (!options.dryRun) {
    for (const id of ids) await setPipedriveMirror(options.serviceDb, id, true)
  }
  const pendingJobs = await countPendingJobs(options.serviceDb, ids)
  if (pendingJobs > 0 && !options.dryRun) {
    throw new LoadError(
      `В очереди ${pendingJobs} фоновых задач проектов, которые меняют данные (массовые операции, удаление или смена типа поля, повтор входящих). Зеркало уже включено, новых таких задач не будет: дождитесь их конца и запустите load снова`,
    )
  }

  const root = options.archiveRoot
  const state = await readState(db)
  let run: string
  let resumed = false
  if (options.fromArchive !== undefined) {
    if (!isRunName(options.fromArchive) || !(await runExists(root, options.fromArchive))) {
      throw new LoadError(`Папки архива «${options.fromArchive}» нет в PIPEDRIVE_SYNC_ARCHIVE_DIR`)
    }
    run = options.fromArchive
    resumed = state?.run === run
  } else if (state && (await runExists(root, state.run))) {
    run = state.run
    resumed = true
  } else {
    run = await createRun(root, startedAt)
  }
  const written = new Set<LoadEntity>(resumed && state ? state.written : [])
  const save = () => saveState(db, { run, written: [...written] })
  await save()
  options.log(`${resumed ? 'Продолжение загрузки' : 'Загрузка'}: архив ${run}`)

  const ctx = createLoadContext(db, new Set(ids), (name) => readList(root, run, name))

  // Шаг 1 — архив: недостающие списки, нужные выбранным сущностям.
  const needed = new Set<ArchiveList>()
  for (const def of ENTITIES) if (requested.has(def.name)) for (const l of def.needs) needed.add(l)
  const archived: LoadResult['archived'] = []
  for (const def of ENTITIES) {
    const lists = def.lists.filter((l) => needed.has(l))
    const missing: ArchiveList[] = []
    for (const l of lists) if (!(await hasList(root, run, l))) missing.push(l)
    if (missing.length > 0) {
      options.log(`Выгрузка из Pipedrive: ${missing.join(', ')}`)
      const fetched = await def.fetchAll(options.client, ctx)
      for (const l of missing) {
        const items = fetched[l] ?? []
        await writeList(root, run, l, items, options.secret)
        ctx.setList(l, items)
      }
    }
    for (const l of lists) {
      archived.push({ list: l, count: (await ctx.list(l)).length, fetched: missing.includes(l) })
    }
  }

  // Шаг 2 — запись по порядку зависимостей; записанное в прошлом запуске не повторяется.
  const entities: LoadResult['entities'] = []
  for (const def of ENTITIES) {
    if (!requested.has(def.name)) continue
    let records = 0
    for (const l of def.lists) records += (await ctx.list(l)).length
    if (written.has(def.name)) {
      entities.push({ name: def.name, records, skipped: true, result: emptyResult() })
      continue
    }
    options.log(`Запись: ${def.name}`)
    const result = await def.write(ctx)
    const last = def.cursorList ? maxUpdateTime(await ctx.list(def.cursorList)) : null
    await saveCursor(db, def.name, last, startedAt)
    written.add(def.name)
    await save()
    entities.push({ name: def.name, records, skipped: false, result })
  }

  // Шаг 3 — досвязывание.
  const relinked = await relink(options, ctx, run, requested)

  await saveState(db, null, options.now())
  return {
    run,
    dryRun: options.dryRun,
    resumed,
    projects: options.projects.map((p) => ({ ...p, mirror: !options.dryRun })),
    archived,
    entities,
    relink: relinked,
    pipelines: await pipelineRows(ctx),
    issues: await openIssues(db, options.projects),
    pendingJobs,
  }
}

// ─── Итог для человека ───────────────────────────────────────────────────────────────────────

const money = (c: number) => (c / 100).toFixed(2)

function outcomes(result: EntityResult): string {
  const parts = Object.entries(result.outcomes)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
  return parts.length > 0 ? parts.join(', ') : '—'
}

/** Записи, которые записать не удалось: сущность, id Pipedrive, код. */
export function failedRecords(
  result: LoadResult,
): { entity: LoadEntity; id: number; code: string }[] {
  return [
    ...result.entities.flatMap((e) => e.result.failed.map((f) => ({ entity: e.name, ...f }))),
    ...result.relink.entities.flatMap((e) =>
      e.result.failed.map((f) => ({ entity: e.name, ...f })),
    ),
  ]
}

/**
 * Итог `load-<папка>.md`: только числа, коды, id воронок и этапов Pipedrive и коды проектов —
 * без имён, названий, телефонов и email.
 */
export function renderLoadReport(result: LoadResult): string {
  const lines: string[] = [
    `# Первичная загрузка Pipedrive — ${result.run}`,
    '',
    result.dryRun
      ? 'Режим: проверка `--dry-run` — всё записанное откатилось, зеркало не включалось.'
      : 'Режим: запись.',
    `Продолжение прерванной загрузки: ${result.resumed ? 'да' : 'нет'}.`,
    `Проекты: ${result.projects.map((p) => `${p.code} (зеркало ${p.mirror ? 'включено' : 'не включалось'})`).join(', ')}.`,
  ]
  if (result.pendingJobs > 0) {
    lines.push(
      `Внимание: в очереди ${result.pendingJobs} фоновых задач проектов, которые меняют данные; настоящая загрузка их дождётся.`,
    )
  }
  lines.push(
    '',
    '## Архив',
    '',
    '| Список | Записей | Выгружено в этом запуске |',
    '|---|---:|---|',
  )
  for (const a of result.archived)
    lines.push(`| ${a.list} | ${a.count} | ${a.fetched ? 'да' : 'нет'} |`)
  lines.push(
    '',
    '## Запись',
    '',
    '| Сущность | Записей в архиве | Итог записи | Ошибки записи |',
    '|---|---:|---|---:|',
  )
  for (const e of result.entities) {
    const what = e.skipped ? 'записано в прошлом запуске' : outcomes(e.result)
    lines.push(`| ${e.name} | ${e.records} | ${what} | ${e.result.failed.length} |`)
  }
  lines.push(
    '',
    '## Досвязывание',
    '',
    `Проходов: ${result.relink.passes} из ${MAX_RELINK_PASSES}; дочитано из Pipedrive: ${result.relink.fetched}; не найдено в Pipedrive: ${result.relink.notFound}.`,
  )
  if (result.relink.entities.length > 0) {
    lines.push('', '| Сущность | Итог записи |', '|---|---|')
    for (const e of result.relink.entities) lines.push(`| ${e.name} | ${outcomes(e.result)} |`)
  }
  lines.push(
    '',
    '## Сделки по воронкам и этапам',
    '',
    'Живые сделки (открытые, выигранные, проигранные, архивные); id воронок и этапов — Pipedrive.',
    '',
    '| Воронка | Этап | Валюта | Pipedrive: сделок | Pipedrive: сумма | CRM: сделок | CRM: сумма |',
    '|---:|---:|---|---:|---:|---:|---:|',
  )
  for (const r of result.pipelines) {
    lines.push(
      `| ${r.pipelineId ?? '—'} | ${r.stageId} | ${r.currency || '—'} | ${r.pipedrive.count} | ${money(r.pipedrive.cents)} | ${r.crm.count} | ${money(r.crm.cents)} |`,
    )
  }
  lines.push('', '## Открытые проблемы синхронизации', '')
  if (result.issues.length === 0) lines.push('Нет.')
  else {
    lines.push('| Проект | Код | Число |', '|---|---|---:|')
    for (const i of result.issues) lines.push(`| ${i.project} | ${i.code} | ${i.open} |`)
  }
  const failed = failedRecords(result)
  lines.push('', '## Ошибки записи', '')
  if (failed.length === 0) lines.push('Нет.')
  else {
    lines.push('| Сущность | id Pipedrive | Код |', '|---|---:|---|')
    for (const f of failed) lines.push(`| ${f.entity} | ${f.id} | ${f.code} |`)
  }
  return `${lines.join('\n')}\n`
}

/** Короткий итог для вывода команды: те же числа, что в файле, без таблиц. */
export function loadSummary(result: LoadResult): string[] {
  const lines = result.entities.map(
    (e) =>
      `${e.name}: в архиве ${e.records}; ${e.skipped ? 'записано в прошлом запуске' : outcomes(e.result)}${e.result.failed.length > 0 ? `; ошибок ${e.result.failed.length}` : ''}`,
  )
  const sum = (pick: (r: PipelineRow) => number) =>
    result.pipelines.reduce((s, r) => s + pick(r), 0)
  lines.push(
    `Сделки: Pipedrive ${sum((r) => r.pipedrive.count)}, CRM ${sum((r) => r.crm.count)}`,
    `Досвязывание: проходов ${result.relink.passes}, дочитано ${result.relink.fetched}, не найдено ${result.relink.notFound}`,
  )
  const byCode = new Map<string, number>()
  for (const i of result.issues) byCode.set(i.code, (byCode.get(i.code) ?? 0) + i.open)
  lines.push(
    `Открытые проблемы: ${byCode.size === 0 ? 'нет' : [...byCode].map(([c, n]) => `${c} ${n}`).join(', ')}`,
  )
  return lines
}
