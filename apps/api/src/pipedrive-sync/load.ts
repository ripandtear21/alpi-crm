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
import { z } from 'zod'
import { QUEUES } from '../jobs/jobs.ts'
import {
  type ArchiveList,
  countList,
  createRun,
  hasList,
  isRunName,
  listItems,
  listsStamp,
  readList,
  runExists,
  writeList,
} from './archive.ts'
import { DEFAULT_PROJECT_CODE, defaultProjectId as findDefaultProject } from './contacts.ts'
import { trySyncLock } from './context.ts'
import {
  createLoadContext,
  ENTITIES,
  type EntityDef,
  type EntityResult,
  emptyResult,
  entityDef,
  isNotFound,
  LOAD_ENTITIES,
  type LoadClient,
  type LoadContext,
  type LoadEntity,
  maxUpdateTime,
  mergeResult,
  PLACE_STEP,
  recordId,
  type WritePlace,
} from './entities.ts'
import { closeFilledFields } from './fields.ts'
import { PENDING_LINK } from './issues.ts'
import { checkLists, type ListCheck } from './load-check.ts'
import { type PipelineRow, pipelineRows } from './pipeline-report.ts'
import { listRoutes } from './routes.ts'

// Первичная загрузка из Pipedrive (тикет crm-pipedrive-sync/15; spec.md, «Первичная загрузка»;
// ADR 0008): шаг 1 — списки в архив (archive.ts), шаг 2 — запись из архива по реестру
// (entities.ts), шаг 3 — досвязывание (PENDING_LINK) до трёх проходов. Итог — числа без
// персональных данных.
//
// - Проекты загрузки задаёт владелец (`--project <код>=<id>`); загрузка не начинается, если
//   маршрут воронки, проект по умолчанию (ALPI) или ссылка Pipedrive (external_link) — в
//   проекте не из их числа: туда синхронизация писала бы мимо зеркала (задачи и заметки идут в
//   проект живой копии своей записи, tasks.ts и notes.ts).
// - После выгрузки архива и до первой записи проекты загрузки ставятся в зеркало
//   (`setPipedriveMirror`, служебная роль): API отказывает в изменениях (тикет 04). Ошибка
//   выгрузки (опечатка в `--from-archive`, токен, лимит) зеркало не включает. Задачи pg-boss,
//   которые меняют данные проекта и поставлены до зеркала (массовая операция, удаление и смена
//   типа поля, повтор входящих), API уже не остановит: пока такая задача в очереди или идёт,
//   запись не начинается (зеркало остаётся включённым — новых таких задач не будет).
// - Состояние запуска — строка `pipedrive_cursor` с entity = 'load': папка архива и записанные
//   сущности. Оборванная загрузка (ошибка Pipedrive, базы, процесс убит) продолжается со
//   следующего запуска: списки, которые уже в архиве, не перечитываются из Pipedrive, записанные
//   сущности не пишутся заново и их списки не читаются. Сущность, на которой запись оборвалась,
//   продолжается с места, сохранённого после последних PLACE_STEP записей (entities.ts; тикет
//   31), а не с начала списка; маршруты, проекты или файлы её списков с тех пор другие — с
//   начала. С начала — и всё, что записано или начато раньше сущности, от которой зависит
//   (`--entities deal`, обрыв, затем полная загрузка — restartAfter). Запуск с `--entities`, который
//   прерванную загрузку не закончил, её состояния не сбрасывает. Записи с ошибкой продолжение
//   пробует ещё раз (retryFailed). После записи сущности — её курсор опроса (`last_update_time` —
//   наибольший `update_time` архива, `last_full_at` — время запуска).
// - Ошибки записи — тоже в состоянии, и итог с кодом выхода считаются только из него (runLoad
//   читает его из базы в конце): что процесс помнил и не сохранил, обрыв потерял бы молча.
//   Ошибка пишется одним запросом с отметкой, которая её обгоняет, — местом, «записано»,
//   «дописано ещё раз». Второй раз запись пишется только через writeAgain и relinkPassed: её id
//   в состоянии (`redo`) до записи и уходит оттуда вместе с её итогом. У записи одна ошибка —
//   последней попытки.
// - В конце — сверка архива с базой по каждому списку (load-check.ts): запись без следа —
//   ненулевой код выхода.
// - Список архива держится в памяти, пока он нужен сущностям впереди (EntityDef.needs).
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
  /** Записей между сохранениями места внутри сущности; не задано — PLACE_STEP (меняют тесты). */
  placeStep?: number
}

export interface LoadResult {
  run: string
  dryRun: boolean
  /** Продолжена оборванная загрузка (или --from-archive той же папки). */
  resumed: boolean
  projects: LoadProject[]
  archived: { list: ArchiveList; count: number; fetched: boolean }[]
  /** Сущности прерванной загрузки, которые этот запуск (`--entities`) не дописал. */
  unfinished: LoadEntity[]
  entities: {
    name: LoadEntity
    records: number
    /** Записана в прерванном запуске; в этом — только повтор её записей с ошибкой. */
    skipped: boolean
    /** Итога прерванного запуска нет в состоянии (его писала прежняя версия команды). */
    unknown: boolean
    /** Не дописана: в прерванном запуске пройдена не до конца, в этом не выбрана. */
    unfinished?: { done: number; total: number } | undefined
    result: EntityResult
  }[]
  /** Досвязывание: исходы — всех запусков загрузки, ошибки — в итоге сущности (`entities`). */
  relink: {
    passes: number
    fetched: number
    notFound: number
    entities: { name: LoadEntity; outcomes: EntityResult['outcomes'] }[]
  }
  /** Сверка списков записанных сущностей с базой (load-check.ts). */
  checks: ListCheck[]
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
 * Блокировка сессии — на отдельном соединении, на время всей загрузки. Снять её не удалось
 * (соединение оборвалось за часы загрузки — блокировка снята вместе с сессией) — результат или
 * ошибка `fn` остаются как есть.
 */
export async function withLoadLock<T>(
  serviceDb: Kysely<Database>,
  fn: () => Promise<T>,
): Promise<T> {
  // Тот же ключ берут опрос и ночная сверка (тикет 16): загрузка не идёт одновременно с ними.
  const run = await trySyncLock(serviceDb, fn)
  if (!run.locked) {
    throw new LoadError(
      'Загрузка уже идёт в другом процессе (или идёт опрос, сверка Pipedrive): дождитесь её конца',
    )
  }
  return run.value
}

// ─── Проверки до записи ──────────────────────────────────────────────────────────────────────

/**
 * Проекты загрузки: каждый есть и у него этот код; есть маршруты, и все они ведут в проекты
 * загрузки; проект по умолчанию — среди них; ссылок Pipedrive вне них нет (служебная роль видит
 * все проекты).
 */
async function checkProjects(
  db: Kysely<Database>,
  serviceDb: Kysely<Database>,
  projects: LoadProject[],
): Promise<void> {
  if (projects.length === 0) throw new LoadError('Нужен хотя бы один --project <код>=<id проекта>')
  const ids = new Set(projects.map((p) => p.id))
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
  // Задачи и заметки идут в проект живой копии своей сделки, контакта или организации, где бы
  // она ни была (tasks.ts, notes.ts): копия вне загрузки увела бы их мимо зеркала.
  const linked = await serviceDb
    .selectFrom('external_link')
    .innerJoin('project', 'project.id', 'external_link.project_id')
    .select('project.code')
    .distinct()
    .where('external_link.source', '=', 'pipedrive')
    .where('external_link.project_id', 'not in', [...ids])
    .orderBy('project.code')
    .execute()
  if (linked.length > 0) {
    throw new LoadError(
      `В проектах не из --project есть записи из Pipedrive (${linked.map((r) => `«${r.code}»`).join(', ')}): загрузка писала бы туда задачи и заметки мимо зеркала — добавьте эти проекты в --project`,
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

/** Место внутри сущности, на которой запись остановилась. */
interface LoadPlace extends WritePlace {
  /** Проекты загрузки и маршруты, с которыми эти записи пройдены (placeScope). */
  scope: string
  /** Отпечаток списков сущности (listsStamp): место относится только к этим файлам. */
  stamp: string
}

type IdSets = Map<LoadEntity, Set<number>>
function putId(sets: IdSets, name: LoadEntity, id: number): void {
  const set = sets.get(name) ?? new Set<number>()
  set.add(id)
  sets.set(name, set)
}

interface LoadState {
  run: string
  /** Сущности, которые просили запуски этой загрузки: пока записаны не все, она не закончена. */
  requested: Set<LoadEntity>
  /** Записанные сущности. */
  written: Set<LoadEntity>
  /** Итоги записанных сущностей и ошибки пользователей (putUserErrors). */
  results: Map<LoadEntity, EntityResult>
  /** Записаны, но их итог не сохранился: их писала прежняя версия команды. */
  unknown: Set<LoadEntity>
  /** Места недописанных сущностей. */
  places: Map<LoadEntity, LoadPlace>
  /** Записи, дочитанные досвязыванием в архив (relink), — для итога. */
  fetched: IdSets
  /** Записи, которые пишутся ещё раз (writeAgain, relinkPassed): итога этой записи ещё нет. */
  redo: IdSets
  /** Исходы досвязывания. */
  relinked: Map<LoadEntity, EntityResult>
}

const emptyState = (run: string): LoadState => ({
  run,
  requested: new Set(),
  written: new Set(),
  results: new Map(),
  unknown: new Set(),
  places: new Map(),
  fetched: new Map(),
  redo: new Map(),
  relinked: new Map(),
})

/**
 * Ошибок одной сущности, чьи id хранит состояние: оно переписывается каждые PLACE_STEP записей и
 * не должно расти с числом ошибок. Остальные ошибки прерванного запуска — числом (`unlisted`).
 */
export const MAX_SAVED_FAILED = 1000

const resultSchema = z.object({
  outcomes: z.record(z.string(), z.number()),
  failed: z.array(z.object({ id: z.union([z.number(), z.string()]), code: z.string() })),
  unlisted: z.number().int().positive().optional(),
})
const placeSchema = z.object({
  scope: z.string(),
  stamp: z.string(),
  done: z.number().int().positive(),
  total: z.number().int().positive(),
  result: resultSchema,
})
const idsSchema = z.array(z.number().int().positive()).transform((ids) => new Set(ids))

/** Значения состояния по сущностям; значение не той формы пропускается, как будто его нет. */
function byEntity<T>(value: unknown, schema: z.ZodType<T>): Map<LoadEntity, T> {
  const found = new Map<LoadEntity, T>()
  for (const name of LOAD_ENTITIES) {
    const parsed = schema.safeParse((value as Record<string, unknown> | null | undefined)?.[name])
    if (parsed.success) found.set(name, parsed.data)
  }
  return found
}

/**
 * Сущность `name` записана: всё, что идёт после неё, записано или начато без неё (`--entities`,
 * обрыв, затем другой набор) — без новых меток, полей, контактов. Такие сущности пишутся с начала;
 * их итоги остаются, пока их не заменит новая запись. У обычной прерванной загрузки после
 * дописанной сущности ещё ничего нет.
 */
function restartAfter({ written, places }: LoadState, name: LoadEntity): void {
  for (const later of LOAD_ENTITIES.slice(LOAD_ENTITIES.indexOf(name) + 1)) {
    written.delete(later)
    const place = places.get(later)
    if (place) places.set(later, { ...place, scope: '' })
  }
}

/** Ошибки по одной на запись — последняя; у записей без id (0) — все. */
function onePerRecord(failed: EntityResult['failed']): EntityResult['failed'] {
  const last = new Map(failed.map((f, i) => [f.id === 0 ? `0 ${i}` : String(f.id), f]))
  return [...last.values()]
}

/**
 * Итог для состояния: одна ошибка на запись (дубль в списке — та же запись) и id не больше
 * `limit` ошибок, остальные — числом.
 */
function savedResult(result: EntityResult, limit: number): EntityResult {
  const failed = onePerRecord(result.failed)
  const over = failed.length - limit
  if (over <= 0) return { ...result, failed }
  return {
    outcomes: result.outcomes,
    failed: failed.slice(0, limit),
    unlisted: (result.unlisted ?? 0) + over,
  }
}

/** Итог с новой попыткой `again` записей `tried`: их прежние ошибки заменяет её итог. */
function retried(
  result: EntityResult,
  tried: ReadonlySet<number>,
  again: EntityResult,
): EntityResult {
  return {
    ...result,
    failed: [...result.failed.filter((f) => !tried.has(Number(f.id))), ...again.failed],
  }
}

/**
 * От чего зависит, куда пишется запись: проекты загрузки и маршруты воронок. Сменились между
 * обрывом и повтором (владелец завёл недостающий маршрут) — пройденное надо пройти заново.
 */
async function placeScope(ctx: LoadContext): Promise<string> {
  const routes = [...(await ctx.routes())].sort(([a], [b]) => a - b)
  return [[...ctx.projects].sort().join(','), ...routes.map((r) => r.join('='))].join(';')
}

/** Почему сущность нельзя продолжить с места `place`; null — можно. */
function staleReason(place: LoadPlace, scope: string, stamp: string): string | null {
  if (place.scope === '') return 'заново записано то, что идёт раньше неё'
  if (place.scope !== scope) return 'изменились проекты или маршруты воронок'
  if (place.stamp !== stamp) {
    return 'изменились файлы её списков в архиве (так бывает после полного --dry-run)'
  }
  return null
}

async function readState(db: Kysely<Database>): Promise<LoadState | null> {
  const row = await db
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', LOAD_STATE_ENTITY)
    .executeTakeFirst()
  const state = row?.backfill_state as Partial<Record<keyof LoadState, unknown>> | null | undefined
  if (!state || typeof state.run !== 'string' || !isRunName(state.run)) return null
  const names = (value: unknown) =>
    new Set(LOAD_ENTITIES.filter((name) => Array.isArray(value) && value.includes(name)))
  const written = names(state.written)
  const results = byEntity(state.results, resultSchema)
  const unknown = names(state.unknown)
  for (const name of written) if (!results.has(name)) unknown.add(name)
  return {
    run: state.run,
    requested: names(state.requested),
    written,
    results,
    unknown,
    places: byEntity(state.places, placeSchema),
    fetched: byEntity(state.fetched, idsSchema),
    redo: byEntity(state.redo, idsSchema),
    relinked: byEntity(state.relinked, resultSchema),
  }
}

/** Состояние — одной строкой: всё в нём меняется вместе. `limit` — id ошибок на сущность. */
async function saveState(
  db: Kysely<Database>,
  state: LoadState | null,
  limit = MAX_SAVED_FAILED,
): Promise<void> {
  const byName = <T, V>(map: ReadonlyMap<LoadEntity, T>, value: (item: T) => V) =>
    Object.fromEntries([...map].map(([name, item]) => [name, value(item)]))
  const backfill =
    state === null
      ? null
      : JSON.stringify({
          run: state.run,
          requested: [...state.requested],
          written: [...state.written],
          results: byName(state.results, (r) => savedResult(r, limit)),
          unknown: [...state.unknown],
          places: byName(state.places, (p) => ({ ...p, result: savedResult(p.result, limit) })),
          fetched: byName(state.fetched, (ids) => [...ids]),
          redo: byName(state.redo, (ids) => [...ids]),
          relinked: byName(state.relinked, (r) => r),
        })
  await db
    .insertInto('pipedrive_cursor')
    .values({ entity: LOAD_STATE_ENTITY, backfill_state: backfill })
    .onConflict((oc) => oc.column('entity').doUpdateSet({ backfill_state: backfill }))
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

/**
 * Записи, не записанные до обрыва, — ещё раз: временная причина могла уйти. Итог — прежние исходы
 * с новыми и только те ошибки, что остались. Пользователи и лиды выборочно не пишутся
 * (EntityDef.write), записей без id или без строки в архиве не найти — их ошибки остаются как есть.
 */
async function retryFailed(
  ctx: LoadContext,
  def: EntityDef,
  saved: EntityResult,
): Promise<EntityResult> {
  const list = def.issueEntity === null ? null : idList(def)
  if (list === null || saved.failed.length === 0) return saved
  const failed = new Set(saved.failed.map((f) => f.id))
  const ids = new Set<number>()
  for (const raw of await ctx.list(list)) {
    const id = recordId(raw)
    if (id !== null && failed.has(id)) ids.add(id)
  }
  if (ids.size === 0) return saved
  const again = await def.write(ctx, ids)
  const result = emptyResult()
  mergeResult(result, retried(saved, ids, again))
  mergeResult(result, { ...again, failed: [] })
  return result
}

/**
 * Пишет записи `ids` записанной сущности ещё раз — вместе с теми, на которых такая запись
 * оборвалась. Записанная, она может больше ничем себя не выдать (PENDING_LINK закрыта, а метка
 * отклонена), поэтому её id сохраняется до записи и снимается вместе с сохранённым итогом.
 * `count` — исходы в итог досвязывания.
 */
async function writeAgain(
  ctx: LoadContext,
  def: EntityDef,
  progress: LoadState,
  ids: ReadonlySet<number>,
  count: boolean,
  save: () => Promise<void>,
): Promise<void> {
  for (const id of ids) putId(progress.redo, def.name, id)
  const all = progress.redo.get(def.name)
  if (!all) return
  await save()
  const again = await def.write(ctx, all)
  progress.results.set(
    def.name,
    retried(progress.results.get(def.name) ?? emptyResult(), all, again),
  )
  if (count) {
    const total = progress.relinked.get(def.name) ?? emptyResult()
    mergeResult(total, { ...again, failed: [] })
    progress.relinked.set(def.name, total)
  }
  progress.redo.delete(def.name)
  await save()
}

/** Сделки с открытой PENDING_LINK в проектах загрузки: id Pipedrive → проблема блокирующая. */
async function pendingDeals(ctx: LoadContext): Promise<Map<number, boolean>> {
  const found = new Map<number, boolean>()
  for (const projectId of ctx.projects) {
    const rows = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select(['pipedrive_id', 'blocking'])
        .where('entity', '=', 'deal')
        .where('code', '=', PENDING_LINK)
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const row of rows) {
      const id = Number(row.pipedrive_id)
      found.set(id, row.blocking || found.get(id) === true)
    }
  }
  return found
}

/**
 * Пройденные до обрыва сделки, которые не записались без контакта (блокирующая PENDING_LINK), —
 * раньше непройденных: контакт мог записаться при повторе (retryFailed), и сделка после места
 * заняла бы его первой, а более ранняя осталась бы незаписанной (OPEN_DEAL_CONFLICT). У остальных
 * сущностей порядок записей ничего не решает: их допишет досвязывание.
 *
 * Возвращает итог места с этой записью: дождавшаяся сделка больше не `blocked`, её исходы и
 * ошибка — в итоге. Сделка, которая ждёт и дальше, остаётся `blocked`. Какие сделки пишутся,
 * `save` сохраняет до первой из них (`redo`), а снимает следующее сохранённое место — вместе с их
 * итогом.
 */
async function relinkPassed(
  ctx: LoadContext,
  def: EntityDef,
  place: LoadPlace,
  redo: IdSets,
  save: (place: LoadPlace) => Promise<void>,
): Promise<EntityResult> {
  if (def.name !== 'deal') return place.result
  const ids = new Set(redo.get('deal'))
  for (const [id, blocking] of await pendingDeals(ctx)) if (blocking) ids.add(id)
  // Записи с ошибкой только что пробовал retryFailed.
  for (const { id } of place.result.failed) ids.delete(Number(id))
  const waiting: { id: number; raw: unknown }[] = []
  for (const raw of (await ctx.list('deals')).slice(0, place.done)) {
    const id = recordId(raw)
    if (id !== null && ids.has(id)) waiting.push({ id, raw })
  }
  if (waiting.length === 0) return place.result
  redo.set('deal', new Set(waiting.map(({ id }) => id)))
  await save(place)

  // По одной: исход нужен у каждой сделки свой.
  const writes: { id: number; written: EntityResult }[] = []
  for (const { id, raw } of waiting) {
    const list: LoadContext['list'] = async (name) => (name === 'deals' ? [raw] : ctx.list(name))
    writes.push({ id, written: await def.write({ ...ctx, list }) })
  }
  const pending = await pendingDeals(ctx)
  const result = emptyResult()
  mergeResult(result, place.result)
  for (const { id, written } of writes) {
    if (pending.get(id) && written.failed.length === 0) continue
    result.outcomes.blocked = Math.max(0, (result.outcomes.blocked ?? 0) - 1)
    mergeResult(result, written)
  }
  redo.delete('deal')
  return result
}

/**
 * Пользователей пишет каждый запуск (ctx.users): их записи нужны остальным сущностям, даже если
 * сам список уже записан или не выбран. Новые ошибки — в итог до первой записи, которой такой
 * пользователь помешает. Прежние остаются: записи этих пользователей могли пройти без них.
 */
async function putUserErrors(ctx: LoadContext, progress: LoadState): Promise<void> {
  const { failed } = (await ctx.users()).result
  if (failed.length === 0) return
  const result = progress.results.get('user') ?? emptyResult()
  progress.results.set('user', { ...result, failed: [...result.failed, ...failed] })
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
function idList(def: EntityDef): ArchiveList | null {
  return def.name === 'deal_product' ? 'deals' : def.cursorList
}

const hasId = (sets: IdSets, name: LoadEntity, id: number) => sets.get(name)?.has(id) === true
const sumSizes = (sets: IdSets) => [...sets.values()].reduce((sum, ids) => sum + ids.size, 0)

/**
 * Шаг 3 — до MAX_RELINK_PASSES проходов: записи с открытой PENDING_LINK пишутся из архива
 * заново (та же версия досвязывает), а записи, на которые они ссылаются и которых в архиве нет
 * (созданы в Pipedrive, пока шла выгрузка), дочитываются по id, дописываются в архив и пишутся
 * первыми. Записи, которых в Pipedrive нет (404, 410), запоминаются на весь запуск: второй раз
 * не запрашиваются и в итоге считаются по разу. Следующий проход — только если этот что-то
 * дочитал: без новых записей в архиве повторная запись ждущих ничего не досвяжет (проход пишет
 * сущности в порядке зависимостей), а с ними переписываются все ждущие — и те, чья связанная
 * запись досвязалась только сейчас (сделка дочитана на проходе 1, её контакт — на проходе 2,
 * задача сделки — после них).
 *
 * Досвязываются все записанные сущности загрузки, а не только выбранные в этом запуске: прерванное
 * досвязывание прошлого запуска — их. Дочитанная запись сначала в `redo` состояния, потом в
 * архиве: после обрыва она уже в архиве, и отсутствие в нём её не выдаст. Проход, который начался
 * с таких записей, — не последний: они могут ссылаться на то, чего в архиве ещё нет.
 */
async function relink(
  options: LoadOptions,
  ctx: LoadContext,
  progress: LoadState,
  save: () => Promise<void>,
): Promise<{ passes: number; notFound: number }> {
  const { run, written: entities, redo } = progress
  let passes = 0
  const notFound: IdSets = new Map()
  for (let pass = 1; pass <= MAX_RELINK_PASSES; pass++) {
    const pending = await openPendingLinks(options.db, ctx.projects)
    // Карта id → запись — одна на список за проход (проход дописывает списки).
    const maps = new Map<ArchiveList, Map<number | null, unknown>>()
    const archived = async (list: ArchiveList) => {
      let map = maps.get(list)
      if (!map) {
        map = new Map((await ctx.list(list)).map((raw) => [recordId(raw), raw]))
        maps.set(list, map)
      }
      return map
    }
    const work: IdSets = new Map()
    const missing: IdSets = new Map()
    for (const def of ENTITIES) {
      const ids = def.issueEntity ? pending.get(def.issueEntity) : undefined
      const list = idList(def)
      if (!entities.has(def.name) || !ids || list === null) continue
      const records = await archived(list)
      for (const id of ids) {
        const raw = records.get(id)
        const needs: [LoadEntity, number][] = []
        if (raw === undefined) {
          // Строк товаров ждёт сделка, которой нет в архиве: дочитать сделку.
          if (def.name === 'deal_product') needs.push(['deal', id])
        } else {
          for (const [ref, refIds] of Object.entries(def.references(raw))) {
            const refDef = entityDef(ref as LoadEntity)
            const refList = idList(refDef)
            if (!entities.has(refDef.name) || refList === null) continue
            const known = await archived(refList)
            for (const refId of refIds ?? []) {
              if (!known.has(refId)) needs.push([refDef.name, refId])
            }
          }
        }
        for (const [name, refId] of needs) {
          if (!hasId(notFound, name, refId)) putId(missing, name, refId)
        }
        putId(work, def.name, id)
      }
    }
    const interrupted = [...entities].some((name) => redo.has(name))
    if (work.size === 0 && !interrupted) break
    passes = pass
    options.log(`Досвязывание, проход ${pass}`)

    let fetched = false
    for (const def of ENTITIES) {
      const ids = missing.get(def.name)
      const list = idList(def)
      if (!ids || !def.fetchOne || list === null) continue
      const added: unknown[] = []
      for (const id of ids) {
        let raw: unknown
        try {
          raw = await def.fetchOne(options.client, id)
        } catch (error) {
          // Нет в Pipedrive (404, 410 — удалена): проблема останется в итоге. Остальное (сбой,
          // лимит, блокировка) — остановка: следующий запуск повторит досвязывание.
          if (!isNotFound(error)) throw error
          putId(notFound, def.name, id)
          continue
        }
        if (recordId(raw) !== id) {
          putId(notFound, def.name, id)
          continue
        }
        added.push(raw)
        putId(redo, def.name, id)
        putId(progress.fetched, def.name, id)
      }
      if (added.length > 0) {
        fetched = true
        await save()
        const items = [...(await ctx.list(list)), ...added]
        await writeList(options.archiveRoot, run, list, items, options.secret)
        ctx.setList(list, items)
      }
    }

    for (const def of ENTITIES) {
      if (!entities.has(def.name)) continue
      await writeAgain(ctx, def, progress, work.get(def.name) ?? new Set(), true, save)
    }
    if (!fetched && !interrupted) break
  }
  return { passes, notFound: sumSizes(notFound) }
}

/** Id Pipedrive организаций, у живых копий которых в проектах загрузки нет владельца. */
async function organizationsWithoutOwner(
  db: Kysely<Database>,
  projects: readonly string[],
): Promise<Set<number>> {
  const found = new Set<number>()
  for (const projectId of projects) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ external_id: string }>`
        select l.external_id from external_link l
        join organization o on o.id::text = l.entity_id
        where l.source = 'pipedrive' and l.entity_type = 'organization'
          and o.owner_id is null and o.deleted_at is null
      `.execute(trx),
    )
    for (const r of rows) {
      const id = Number(r.external_id)
      if (Number.isSafeInteger(id) && id > 0) found.add(id)
    }
  }
  return found
}

// ─── Итог: сделки по воронкам и этапам, проблемы ─────────────────────────────────────────────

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
  await checkProjects(db, options.serviceDb, options.projects)
  const ids = options.projects.map((p) => p.id)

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
  // Состояние прошлого запуска — только его же архива; у новой загрузки оно пустое.
  const progress = resumed && state ? state : emptyState(run)
  const { written, results, places } = progress
  for (const name of requested) progress.requested.add(name)
  const save = () => saveState(db, progress)
  await save()
  options.log(`${resumed ? 'Продолжение загрузки' : 'Загрузка'}: архив ${run}`)

  const ctx = createLoadContext(db, new Set(ids), (name) => readList(root, run, name))

  // Шаг 1 — архив: недостающие списки, нужные выбранным сущностям.
  const needed = new Set<ArchiveList>()
  for (const def of ENTITIES) if (requested.has(def.name)) for (const l of def.needs) needed.add(l)
  // Выгруженный список не держится в памяти: запись прочитает его из архива, когда он нужен.
  const archived: LoadResult['archived'] = []
  const counts = new Map<ArchiveList, number>()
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
        counts.set(l, items.length)
      }
    }
    for (const l of lists) {
      const count = counts.get(l) ?? (await countList(root, run, l))
      counts.set(l, count)
      archived.push({ list: l, count, fetched: missing.includes(l) })
    }
  }
  ctx.releaseExcept(new Set())

  // Зеркало — после выгрузки и до первой записи: ошибка выгрузки проекты не закрывает.
  if (!options.dryRun) {
    for (const id of ids) await setPipedriveMirror(options.serviceDb, id, true)
  }
  const pendingJobs = await countPendingJobs(options.serviceDb, ids)
  if (pendingJobs > 0 && !options.dryRun) {
    throw new LoadError(
      `В очереди ${pendingJobs} фоновых задач проектов, которые меняют данные (массовые операции, удаление или смена типа поля, повтор входящих). Зеркало уже включено, новых таких задач не будет: дождитесь их конца и запустите load снова — архив выгружен, повтор продолжит с записи`,
    )
  }

  // Шаг 2 — запись по порядку зависимостей; записанное в прошлом запуске не повторяется и его
  // списки не читаются — кроме записей с ошибкой: они пробуются ещё раз (retryFailed).
  const order = ENTITIES.filter((def) => requested.has(def.name))
  const scope = await placeScope(ctx)
  /** Записанные этим запуском — только для слов итога. */
  const writtenNow = new Set<LoadEntity>()
  if (ENTITIES.some((d) => progress.requested.has(d.name) && d.needs.includes('users'))) {
    await putUserErrors(ctx, progress)
    await save()
  }
  for (const [i, def] of order.entries()) {
    if (written.has(def.name)) {
      results.set(def.name, await retryFailed(ctx, def, results.get(def.name) ?? emptyResult()))
      await save()
    } else {
      options.log(`Запись: ${def.name}`)
      const stamp = await listsStamp(root, run, def.needs)
      const place = places.get(def.name)
      let from: WritePlace | null = null
      const stale = place ? staleReason(place, scope, stamp) : null
      if (place && !stale) {
        options.log(`Продолжение ${def.name}: пройдено записей ${place.done} из ${place.total}`)
        const tried = { ...place, result: await retryFailed(ctx, def, place.result) }
        const result = await relinkPassed(ctx, def, tried, progress.redo, (started) => {
          places.set(def.name, started)
          return save()
        })
        from = { ...tried, result }
      } else {
        if (place) {
          options.log(
            `Запись ${def.name} — с начала, пройденные до обрыва ${place.done} из ${place.total} тоже: ${stale}`,
          )
        }
        // Пишутся все записи, и те, что писались ещё раз, — среди них.
        progress.redo.delete(def.name)
      }
      const result = await def.write(ctx, undefined, {
        from,
        step: options.placeStep ?? PLACE_STEP,
        save: (reached) => {
          places.set(def.name, { scope, stamp, ...reached })
          return save()
        },
      })
      const last = def.cursorList ? maxUpdateTime(await ctx.list(def.cursorList)) : null
      await saveCursor(db, def.name, last, startedAt)
      written.add(def.name)
      writtenNow.add(def.name)
      results.set(def.name, result)
      places.delete(def.name)
      for (const old of [progress.unknown, progress.redo, progress.relinked]) old.delete(def.name)
      restartAfter(progress, def.name)
      await save()
    }
    ctx.releaseExcept(new Set(order.slice(i + 1).flatMap((later) => later.needs)))
  }

  // Шаг 2а — владельцы организаций (тикет 23, пункт 18 приёмки): организация пишется раньше
  // персон и сделок, а участие её ответственному в проекте, куда она попала только через
  // персон, заводят они. Повтор той же версии ставит владельца копии без него, если
  // ответственный теперь участник проекта (fillMissingOwner, contacts.ts).
  if (written.has('organization')) {
    const ownerless = await organizationsWithoutOwner(db, ids)
    await writeAgain(ctx, entityDef('organization'), progress, ownerless, false, save)
  }

  // Шаг 3 — досвязывание.
  const { passes, notFound } = await relink(options, ctx, progress, save)
  ctx.releaseExcept(new Set<ArchiveList>(['deals']))
  // Записи, записанные раньше своих полей (`--entities contact`, затем полная), их уже получили.
  if (written.has('field')) for (const id of ids) await closeFilledFields(db, id)

  // Итог — только из сохранённого: состояние читается из базы, списки сверяются с базой.
  await saveState(db, progress, Number.POSITIVE_INFINITY)
  const saved = await readState(db)
  if (!saved) throw new Error('состояние загрузки пропало из pipedrive_cursor')
  options.log('Сверка архива с CRM')
  const checks = await checkLists(ctx, (list) => listItems(root, run, list), saved)
  const entities: LoadResult['entities'] = []
  for (const def of [...order, ...ENTITIES.filter((d) => !requested.has(d.name))]) {
    const place = saved.places.get(def.name)
    const result = savedErrors(saved, def.name)
    if (!result) continue
    let records = 0
    for (const l of def.lists) records += counts.get(l) ?? (await countList(root, run, l))
    entities.push({
      name: def.name,
      records,
      skipped: !writtenNow.has(def.name) && (saved.written.has(def.name) || place !== undefined),
      unknown: saved.unknown.has(def.name),
      unfinished: place ? { done: place.done, total: place.total } : undefined,
      result,
    })
  }
  const unfinished = LOAD_ENTITIES.filter((n) => saved.requested.has(n) && !saved.written.has(n))
  const loaded: LoadResult = {
    run,
    unfinished,
    dryRun: options.dryRun,
    resumed,
    projects: options.projects,
    archived,
    entities,
    relink: {
      passes,
      notFound,
      fetched: sumSizes(saved.fetched),
      entities: [...saved.relinked].map(([name, { outcomes }]) => ({ name, outcomes })),
    },
    checks,
    pipelines: await pipelineRows(ctx),
    issues: await openIssues(db, options.projects),
    pendingJobs,
  }
  // Последним: ошибка при подсчёте итога не теряет сохранённых ошибок записи.
  await saveState(db, unfinished.length > 0 ? progress : null)
  return loaded
}

/** Итог сущности в состоянии; пишется заново и не дописана — и её ошибки, и прежние. */
function savedErrors({ results, places }: LoadState, name: LoadEntity): EntityResult | undefined {
  const result = results.get(name)
  const place = places.get(name)?.result
  if (!result || !place) return place ?? result
  return { ...place, failed: onePerRecord([...result.failed, ...place.failed]) }
}

// ─── Итог для человека ───────────────────────────────────────────────────────────────────────

const money = (c: number) => (c / 100).toFixed(2)

function outcomes(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
  return parts.length > 0 ? parts.join(', ') : '—'
}

/** Записи, которые записать не удалось: сущность, id Pipedrive, код. */
export function failedRecords(
  result: LoadResult,
): { entity: LoadEntity; id: number | string; code: string }[] {
  return result.entities.flatMap((e) => e.result.failed.map((f) => ({ entity: e.name, ...f })))
}

/** Ошибки прерванных запусков, чьи id состояние не сохранило (MAX_SAVED_FAILED). */
function unlistedFailed(result: LoadResult): number {
  return result.entities.reduce((sum, e) => sum + (e.result.unlisted ?? 0), 0)
}

/** Что прерванная загрузка оставила другому запуску: ошибки, которые не пробовала, и недописанное. */
function leftovers(result: LoadResult): string[] {
  const lines: string[] = []
  // Записи этих сущностей выборочно не пишутся (retryFailed).
  const notRetried = result.entities
    .filter((e) => e.skipped && failedOf(e) > 0 && entityDef(e.name).issueEntity === null)
    .map((e) => e.name)
  if (notRetried.length > 0) {
    lines.push(
      `Ошибки до обрыва (${notRetried.join(', ')}) продолжение не проверяло — пользователь мог уже записаться. Когда эта загрузка закончится, запустите load ещё раз: новая проверит все записи`,
    )
  }
  if (result.unfinished.length > 0) {
    lines.push(
      `Прерванная загрузка не дописана (${result.unfinished.join(', ')}): запустите load без --entities — она продолжит с той же папки архива`,
    )
  }
  return lines
}

/** Что записалось не полностью — строки для ошибки команды; пусто — записано всё (код выхода 0). */
export function loadFailures(result: LoadResult): string[] {
  const lines: string[] = []
  const failed = failedRecords(result).length + unlistedFailed(result)
  if (failed > 0) lines.push(`Не записано записей: ${failed} — id и коды в итоге`)
  const unknown = result.entities.filter((e) => e.unknown).map((e) => e.name)
  if (unknown.length > 0) {
    lines.push(
      `Ошибки записи прерванного запуска не сохранились (${unknown.join(', ')}): запустите load ещё раз — новая загрузка проверит все записи`,
    )
  }
  for (const c of result.checks) {
    if (c.missing === 0) continue
    lines.push(
      `Сверка не сошлась: ${c.list} — ${c.missing} записей архива без следа (не записаны, причины и ошибки нет), id в итоге. Запустите load ещё раз: новая загрузка проверит все записи`,
    )
  }
  return [...lines, ...leftovers(result)]
}

/** Что стало с записями сущности: исходы и, если запись шла не в этом запуске, — в каком. */
function entityOutcome(e: LoadResult['entities'][number]): string {
  if (e.unknown) return 'записано в прошлом запуске, итог не сохранился'
  if (e.unfinished) {
    return `не дописано: пройдено ${e.unfinished.done} из ${e.unfinished.total}, в этом запуске не выбрано: ${outcomes(e.result.outcomes)}`
  }
  return e.skipped
    ? `записано в прошлом запуске: ${outcomes(e.result.outcomes)}`
    : outcomes(e.result.outcomes)
}

const failedOf = (e: LoadResult['entities'][number]) =>
  e.result.failed.length + (e.result.unlisted ?? 0)

/** Сверка архива с базой: на что разошлись записи каждого списка. */
function checkTable(checks: ListCheck[]): string[] {
  const lines = [
    '',
    '## Сверка архива с CRM',
    '',
    'Записей в архиве = записано + пропущено с причиной + ошибки + повторы id + без следа. «Ждёт связи» — часть записанных: запись в CRM есть, а связанной с ней ещё нет (PENDING_LINK).',
    '',
    '| Список | В архиве | Записано | Ждёт связи | Пропущено | Ошибки | Повторы id | Без следа |',
    '|---|---:|---:|---:|---|---:|---:|---:|',
  ]
  for (const c of checks) {
    lines.push(
      `| ${c.list} | ${c.records} | ${c.written} | ${c.waiting} | ${outcomes(c.skipped)} | ${c.failed} | ${c.repeated} | ${c.missing} |`,
    )
  }
  for (const c of checks) {
    if (c.missing > 0) lines.push('', `Без следа, ${c.list}: ${c.missingIds.join(', ')}.`)
  }
  return lines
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
    `Проекты: ${result.projects.map((p) => p.code).join(', ')}; зеркало ${result.dryRun ? 'не включалось' : 'включено'}.`,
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
    const errors = e.unknown ? 'неизвестно' : failedOf(e)
    lines.push(`| ${e.name} | ${e.records} | ${entityOutcome(e)} | ${errors} |`)
  }
  if (result.resumed) {
    lines.push(
      '',
      `Загрузка прерывалась. Записи, которые успели записаться перед самым обрывом (до ${PLACE_STEP} на обрыв, у коротких сущностей — все), пройдены ещё раз и посчитаны как \`unchanged\`, а не \`created\` или \`updated\`. Ошибки записи и итог досвязывания — всех запусков этой загрузки.`,
      ...leftovers(result).flatMap((line) => ['', `${line}.`]),
    )
  }
  lines.push(
    '',
    '## Досвязывание',
    '',
    `Проходов: ${result.relink.passes} из ${MAX_RELINK_PASSES}; дочитано из Pipedrive: ${result.relink.fetched}; не найдено в Pipedrive: ${result.relink.notFound}.`,
  )
  if (result.relink.entities.length > 0) {
    lines.push('', '| Сущность | Итог записи |', '|---|---|')
    for (const e of result.relink.entities) lines.push(`| ${e.name} | ${outcomes(e.outcomes)} |`)
  }
  lines.push(...checkTable(result.checks))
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
  const unlisted = unlistedFailed(result)
  if (unlisted > 0) {
    lines.push(
      '',
      `Ещё ошибок: ${unlisted} — загрузка прерывалась, а её состояние хранит id не больше ${MAX_SAVED_FAILED} ошибок сущности. Эти записи назовёт и попробует записать новая загрузка.`,
    )
  }
  return `${lines.join('\n')}\n`
}

/** Короткий итог для вывода команды: те же числа, что в файле, без таблиц. */
export function loadSummary(result: LoadResult): string[] {
  const lines = result.entities.map(
    (e) =>
      `${e.name}: в архиве ${e.records}; ${entityOutcome(e)}${failedOf(e) > 0 ? `; ошибок ${failedOf(e)}` : ''}`,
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
