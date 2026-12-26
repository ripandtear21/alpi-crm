import { type Database, setPipedriveMirror, withProject } from '@alpi/db'
import type { TaskPriority } from '@alpi/shared'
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
import { PipedriveError } from '../pipedrive-filters/client.ts'
import {
  type ArchiveList,
  createRun,
  hasList,
  isRunName,
  listsStamp,
  removeList,
  runExists,
} from './archive.ts'
import { DEFAULT_PROJECT_CODE, defaultProjectId as findDefaultProject } from './contacts.ts'
import { trySyncLock } from './context.ts'
import {
  askParticipants,
  PARTICIPANTS_TOKENS,
  participantsAsk,
  participantsSeconds,
} from './deal-participants.ts'
import { fetchDealProducts } from './deal-products.ts'
import {
  CLOCK_GAP_MS,
  createLoadContext,
  ENTITIES,
  type EntityDef,
  type EntityResult,
  emptyResult,
  entityDef,
  fetchParticipants,
  fieldFailures,
  idField,
  isNotFound,
  LOAD_ENTITIES,
  type LoadClient,
  type LoadContext,
  type LoadEntity,
  laterUpdate,
  mergeResult,
  ownerOf,
  PLACE_STEP,
  type References,
  recordId,
  refused,
  type WritePlace,
} from './entities.ts'
import { FIELD_ENTITY_NAMES, PIPEDRIVE_FIELD_GROUP } from './field-groups.ts'
import { closeFilledFields, failedFieldKeys, syncFieldPipelines } from './fields.ts'
import { DAILY_TOKENS } from './history.ts'
import { PENDING_LINK } from './issues.ts'
import { type LoadArchive, loadArchive } from './load-archive.ts'
import {
  type CaseLevel,
  type CheckCase,
  checkLists,
  type LineCheck,
  type ListCheck,
  type LoadCheck,
  type PdAmount,
  type PipelineCheck,
  type PriorityCheck,
  reasonOf,
} from './load-check.ts'
import { type PipelineRow, pipelineRows } from './pipeline-report.ts'
import { fetchRecord } from './poll.ts'
import { cell } from './probe.ts'
import { unlistedRecords } from './reconcile.ts'
import { listRoutes, listSkippedPipelines, wrongRoutes } from './routes.ts'

// Первичная загрузка из Pipedrive (тикет crm-pipedrive-sync/15; spec.md, «Первичная загрузка»;
// ADR 0008): шаг 1 — списки в архив (archive.ts), шаг 2 — запись из архива по реестру
// (entities.ts), шаг 3 — досвязывание (PENDING_LINK) до трёх проходов, шаг 4 — лиды. Итог — числа
// без персональных данных.
//
// - Обрыв и чужая ошибка не меняют того, какие записи окажутся в CRM и с чем они связаны: записи,
//   которые мешала записать причина, ушедшая к продолжению, пишутся до того, что идёт после них
//   (catchUp); лиды — после всех сделок, в том числе дочитанных (WRITE_ORDER).
// - Повтор загрузки не верит списку сделок и персон на слово (completeArchive, тикет 39): запись с живой
//   копией в CRM, которой в нём нет, перечитывается по id, и живая дописывается в архив; не прочиталась —
//   остаётся где была и других не держит. Таких слишком много — список неполный, проблема INCOMPLETE_LIST:
//   записи остаются в своих проектах, воронки не архивируются, новый клиент без видимых сделок ждёт.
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
//   31), а не с начала списка; файлы её списков с тех пор другие — с начала. С начала — и всё, что
//   записано или начато раньше сущности, от которой зависит (`--entities deal`, обрыв, затем
//   полная загрузка — restartAfter).
// - Куда пишется запись, решают проекты загрузки, маршруты и список «не переносить» (loadScope):
//   с первой записи они в состоянии. Стали другими, пока загрузка не закончена (к продолжению или
//   посреди неё), — отказ (SettingsChanged) с названными отличиями, место остаётся. Между
//   законченными загрузками менять их можно, кроме проекта воронки, чьи сделки уже в CRM:
//   `route set` и загрузка отказывают (wrongRoutes, routes.ts). Так же — чужой аккаунт Pipedrive
//   (sameAccount).
// - Запуск с `--entities`, который
//   прерванную загрузку не закончил, её состояния не сбрасывает; сбрасывается оно последним —
//   после файла итога (LoadOptions.report). После записи сущности — её курсор опроса (`last_update_time` —
//   наибольший `update_time` архива, `last_full_at` — время запуска).
// - Ошибки записи — тоже в состоянии, и итог с кодом выхода считаются только из него (runLoad
//   читает его из базы в конце): что процесс помнил и не сохранил, обрыв потерял бы молча.
//   Ошибка пишется одним запросом с отметкой, которая её обгоняет, — местом, «записано»,
//   «дописано ещё раз». Второй раз запись пишется только через writeAgain и catchUp: её id
//   в состоянии (`redo`) до записи и уходит оттуда вместе с её итогом. У записи одна ошибка —
//   последней попытки.
// - В конце — сверка архива с базой по каждому списку (load-check.ts): запись без следа и
//   незаписанная открытая сделка, её задача или заметка — потеря (loadFailures), остальное, что
//   решает человек, — отдельно (loadReviews).
// - Важность задач (тикет 38): итог называет, какой вариант Pipedrive стал какой важностью CRM и
//   какие не перенесены, с числом задач (prioritySummary); код выхода от этого не меняется.
// - Участники сделок (тикет 36) — единственный список, который выгружается запросом на сделку: часами и
//   сотнями тысяч единиц лимита. Он пишется в архив частями (fillParticipants), и продолжение
//   спрашивает только сделки, которых в нём ещё нет. Расход и время — в журнале до первого запроса и
//   в итоге (participantsSummary).
// - Строки товаров (тикет 36): итог называет, чего в них CRM не хранит, и сколько строк не сошлось с
//   суммой из Pipedrive (linesSummary); код выхода от этого не меняется.
// - Группы полей (тикет 34): итог называет ключи полей без пары в таблице групп и их число
//   (ungroupedSummary); код выхода от этого не меняется.
// - Память не растёт с числом записей: длинные списки выгружаются сразу в файл и читаются из него
//   по записи (load-archive.ts), в памяти — часть записи (PLACE_STEP) и наборы id.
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

/** Прерванную загрузку просят продолжить с другими настройками: та же команда её не продолжит. */
export class SettingsChanged extends LoadError {}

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
  /**
   * Сохранить итог — до сброса состояния: загрузка, прерванная между ними, отдаст его ещё раз, а
   * сброшенная раньше потеряла бы список ошибок.
   */
  report?(result: LoadResult): Promise<void>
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
  /** Воронки без маршрута и воронки, которые решено не переносить: открытые сделки. */
  unrouted: PipelineCheck[]
  /**
   * Важность задач: вариант Pipedrive → важность CRM, записанных задач; `dictionary` — справочник
   * полей задач в архиве есть. null — задачи не записаны.
   */
  priorities: { dictionary: boolean; variants: PriorityCheck[] } | null
  /**
   * Участники сделок: сделок, за участниками которых ходили (все запуски), из них в этом запуске и
   * сколько секунд. null — список не выгружали.
   */
  participants: { asked: number; now: number; seconds: number } | null
  /** Строки товаров, записанные в CRM: что в них не так, как в Pipedrive. null — не записаны. */
  lines: LineCheck | null
  /** Записанные поля без пары в таблице групп (field-groups.ts): ключи Pipedrive. */
  ungrouped: LoadCheck['ungrouped']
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
  const routed = new Set(routes.map((route) => route.pipedrivePipelineId))
  const both = (await listSkippedPipelines(db)).filter((id) => routed.has(id))
  if (both.length > 0) {
    throw new LoadError(
      `У воронок ${both.join(', ')} есть маршрут, и они же в списке «не переносить»: уберите их из списка (route unskip)`,
    )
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

/**
 * Порядок записи загрузки — порядок зависимостей (ENTITIES), но лиды — последними: после всех
 * сделок архива, в том числе дочитанных досвязыванием. У опроса и сверки порядок свой.
 */
const WRITE_ORDER: readonly EntityDef[] = [
  ...ENTITIES.filter((def) => def.name !== 'lead'),
  entityDef('lead'),
]

/**
 * Справочники, которых нет в архивах, снятых до тикетов 36 и 38, и чьи записи без них неполны.
 * Без них загрузка идёт дальше.
 */
const LATE_LISTS: Partial<Record<ArchiveList, LoadEntity>> = {
  activity_fields: 'task',
  person_labels: 'contact',
}

/** Место внутри сущности, на которой запись остановилась. */
interface LoadPlace extends WritePlace {
  /** Пройденное писать заново: переписано то, что идёт раньше сущности (restartAfter). */
  stale?: true | undefined
  /** Отпечаток списков сущности (listsStamp): место относится только к этим файлам. */
  stamp: string
}

type IdSets = Map<LoadEntity, Set<number>>
function putId(sets: IdSets, name: LoadEntity, id: number): void {
  const set = sets.get(name) ?? new Set<number>()
  set.add(id)
  sets.set(name, set)
}

const scopeSchema = z.object({
  projects: z.array(z.string()),
  /** id воронки Pipedrive, id проекта, код воронки в нём. */
  routes: z.array(z.tuple([z.number(), z.string(), z.string()])),
  skipped: z.array(z.number()),
})
type LoadScope = z.infer<typeof scopeSchema>

interface LoadState {
  run: string
  /** Аккаунт Pipedrive, из которого выгружен архив; null — Pipedrive его не назвал. */
  account: number | null
  /** Настройки, с которыми пишет загрузка (loadScope); null — записи ещё не было. */
  scope: LoadScope | null
  /** Сущности, которые просили запуски этой загрузки: пока записаны не все, она не закончена. */
  requested: Set<LoadEntity>
  /** Записанные сущности. */
  written: Set<LoadEntity>
  /** Итоги записанных сущностей и ошибки пользователей (putUserErrors). */
  results: Map<LoadEntity, EntityResult>
  /** Места недописанных сущностей. */
  places: Map<LoadEntity, LoadPlace>
  /** Записи, дочитанные досвязыванием в архив (relink), — для итога. */
  fetched: IdSets
  /** Записи, которые пишутся ещё раз (writeAgain, catchUp): итога этой записи ещё нет. */
  redo: IdSets
  /** Исходы досвязывания. */
  relinked: Map<LoadEntity, EntityResult>
}

const emptyState = (run: string): LoadState => ({
  run,
  account: null,
  scope: null,
  requested: new Set(),
  written: new Set(),
  results: new Map(),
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
  stale: z.literal(true).optional(),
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
  const at = WRITE_ORDER.findIndex((def) => def.name === name)
  for (const { name: later } of WRITE_ORDER.slice(at + 1)) {
    written.delete(later)
    const place = places.get(later)
    if (place) places.set(later, { ...place, stale: true })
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
 * От чего зависит, куда пишется запись: проекты загрузки, маршруты воронок с их кодами и список «не
 * переносить» — сейчас, из базы.
 */
async function loadScope(db: Kysely<Database>, projects: readonly string[]): Promise<LoadScope> {
  return {
    projects: [...projects].sort(),
    routes: (await listRoutes(db)).map((r) => [r.pipedrivePipelineId, r.projectId, r.pipelineCode]),
    skipped: await listSkippedPipelines(db),
  }
}

/** Чем настройки `now` отличаются от `was`: по строке на воронку и на набор проектов. */
async function scopeChanges(
  db: Kysely<Database>,
  was: LoadScope,
  now: LoadScope,
): Promise<string[]> {
  const projects = await db.selectFrom('project').select(['id', 'code']).execute()
  const codeOf = (id: string) => projects.find((p) => p.id === id)?.code ?? id
  const listed = (scope: LoadScope) => scope.projects.map(codeOf).sort().join(', ')
  const pipeline = (scope: LoadScope, id: number) => {
    if (scope.skipped.includes(id)) return 'не переносить'
    const route = scope.routes.find(([own]) => own === id)
    return route ? `${codeOf(route[1])}, код ${route[2]}` : 'без маршрута'
  }
  const ids = [was, now].flatMap((s) => [...s.routes.map(([id]) => id), ...s.skipped])
  const pairs = [...new Set(ids)]
    .sort((a, b) => a - b)
    .map((id) => [`воронка ${id}`, pipeline(was, id), pipeline(now, id)] as const)
  return [['проекты загрузки', listed(was), listed(now)] as const, ...pairs]
    .filter(([, before, after]) => before !== after)
    .map(([what, before, after]) => `${what}: было «${before}», стало «${after}»`)
}

/**
 * Настройки те же, с какими загрузка начала писать, иначе — SettingsChanged. Продолжать с другими
 * нельзя: часть записей осталась бы по прежним.
 */
async function sameScope(
  db: Kysely<Database>,
  was: LoadScope,
  projects: readonly string[],
): Promise<void> {
  const now = await loadScope(db, projects)
  if (JSON.stringify(now) === JSON.stringify(was)) return
  throw new SettingsChanged(
    `загрузка не закончена, а её настройки изменились — ${(await scopeChanges(db, was, now)).join('; ')}. Место загрузки сохранено. Либо верните прежние настройки (route set, unset, skip, unskip, --project) и запустите ту же команду: она продолжит с этого места. Либо загрузите с новыми в чистую базу. Когда загрузка дойдёт до конца, хотя бы и с потерями, настройки можно менять — кроме проекта воронки, чьи сделки уже в CRM`,
  )
}

/** id компании Pipedrive, чей токен; не назван — null. */
async function companyOf(client: LoadClient): Promise<number | null> {
  try {
    return idField(await client.get('/users/me'), 'company_id')
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** Почему сущность нельзя продолжить с места `place`; null — можно. */
function staleReason(place: LoadPlace, stamp: string): string | null {
  if (place.stale) return 'заново записано то, что идёт раньше неё'
  if (place.stamp !== stamp) {
    return 'изменились файлы её списков в архиве (так бывает после полного --dry-run)'
  }
  return null
}

/** Состояние прерванной загрузки; `old` — прежней версии команды, записанному в нём не верим. */
async function readState(db: Kysely<Database>): Promise<{ state: LoadState; old: boolean } | null> {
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
  const places = byEntity(state.places, placeSchema)
  const scope = scopeSchema.safeParse(state.scope).data ?? null
  const requested = names(state.requested)
  // Записано, а настроек или итога нет — так писала прежняя версия команды: всё пишется с начала.
  const known = scope !== null && [...written].every((name) => results.has(name))
  if (!known && written.size + places.size > 0) {
    return { state: { ...emptyState(state.run), requested }, old: true }
  }
  return {
    state: {
      run: state.run,
      account: idField(state, 'account'),
      scope,
      requested,
      written,
      results,
      places,
      fetched: byEntity(state.fetched, idsSchema),
      redo: byEntity(state.redo, idsSchema),
      relinked: byEntity(state.relinked, resultSchema),
    },
    old: false,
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
          account: state.account,
          scope: state.scope,
          requested: [...state.requested],
          written: [...state.written],
          results: byName(state.results, (r) => savedResult(r, limit)),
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

/** Курсор опроса сущности: `last` — откуда опрос продолжит (не меньше прежнего). */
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
 * Записи, которые мешала записать причина, ушедшая к продолжению, — ещё раз, до всего, что идёт
 * после них: записи с ошибкой; сделки, ждавшие контакт или справочник (блокирующая PENDING_LINK);
 * записи ответственного, который записался только сейчас (`healed`): их проблема — у
 * пользователя, и досвязывание их не найдёт. `place` — сущность недописана: только пройденная
 * часть и вместе с записями, на которых такое же продолжение оборвалось (`redo`).
 *
 * Возвращает итог сущности с этой записью; он сохраняется вместе с её концом: у места — следующим
 * местом, у записанной сущности — здесь.
 */
async function catchUp(
  ctx: LoadContext,
  def: EntityDef,
  progress: LoadState,
  healed: ReadonlySet<number>,
  place: LoadPlace | null,
  save: () => Promise<void>,
): Promise<EntityResult> {
  const before = place?.result ?? progress.results.get(def.name) ?? emptyResult()
  // Пользователей пишет каждый запуск, лиды — целиком (runLoad, шаг 4); записей без id или без строки
  // в архиве не найти — их ошибки остаются как есть.
  const list = def.issueEntity === null ? null : idList(def)
  if (list === null) return before
  const { redo, places, results } = progress
  // Что у записанной сущности не дописало прерванное досвязывание, допишет оно же (relink).
  const left = place ? new Set<number>() : new Set(redo.get(def.name))
  const waited = new Set(place ? redo.get(def.name) : [])
  if (def.name === 'deal') {
    for (const [id, blocking] of await pendingDeals(ctx)) if (blocking) waited.add(id)
  }
  if (before.failed.length + waited.size + healed.size === 0) return before
  const failed = new Set(before.failed.map((f) => Number(f.id)))
  const retry = new Set<number>()
  const waiting = new Set<number>()
  let passed = 0
  for await (const raw of ctx.items(list)) {
    if (place && passed === place.done) break
    passed += 1
    const id = recordId(raw)
    if (id === null) continue
    if (failed.has(id)) retry.add(id)
    else if (waited.has(id) || healed.has(ownerOf(def.name, raw) ?? 0)) waiting.add(id)
  }
  if (retry.size + waiting.size === 0) return before
  redo.set(def.name, new Set([...left, ...retry, ...waiting]))
  if (place) places.set(def.name, place)
  await save()

  let result = before
  if (retry.size > 0) {
    const again = await def.write(ctx, retry)
    const next = emptyResult()
    mergeResult(next, retried(result, retry, again))
    mergeResult(next, { ...again, failed: [] })
    result = next
  }
  if (waiting.size > 0) result = unblocked(result, waiting, await def.write(ctx, waiting))
  if (left.size > 0) redo.set(def.name, left)
  else redo.delete(def.name)
  if (!place) {
    results.set(def.name, result)
    await save()
  }
  return result
}

/**
 * Итог с новой попыткой записей `tried`, посчитанных раньше как `blocked`: записанные больше не
 * они, а не записанные и дальше — те же.
 */
function unblocked(
  result: EntityResult,
  tried: ReadonlySet<number>,
  again: EntityResult,
): EntityResult {
  const { blocked: _, unchanged: __, ...done } = again.outcomes
  const next = emptyResult()
  mergeResult(next, retried(result, tried, again))
  mergeResult(next, { outcomes: done, failed: [] })
  const freed = (done.created ?? 0) + (done.updated ?? 0) + again.failed.length
  if (next.outcomes.blocked) next.outcomes.blocked = Math.max(0, next.outcomes.blocked - freed)
  return next
}

/** Есть ли у лидов проектов загрузки открытые блокирующие проблемы. */
async function blockedLeads(ctx: LoadContext): Promise<boolean> {
  for (const projectId of ctx.projects) {
    const row = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select('id')
        .where('entity', '=', 'lead')
        .where('blocking', '=', true)
        .where('resolved_at', 'is', null)
        .executeTakeFirst(),
    )
    if (row) return true
  }
  return false
}

/**
 * Заметки лидов пишутся раньше самих лидов и ждут их (PENDING_LINK) — ещё раз, когда лиды
 * записаны: заметка идёт к сделке лида.
 */
async function writeLeadNotes(
  options: LoadOptions,
  ctx: LoadContext,
  progress: LoadState,
  save: () => Promise<void>,
): Promise<void> {
  if (!progress.written.has('note')) return
  const pending = (await openPendingLinks(options.db, ctx.projects)).get('note')
  if (!pending) return
  const ids = new Set<number>()
  for await (const raw of ctx.items('notes')) {
    const id = recordId(raw)
    if (id === null || !pending.has(id)) continue
    const note = raw as { lead_id?: unknown; deal_id?: unknown }
    if (note.lead_id && !note.deal_id) ids.add(id)
  }
  if (ids.size > 0) await writeAgain(ctx, entityDef('note'), progress, ids, true, save)
}

/**
 * Пользователей пишет каждый запуск (ctx.users): их записи нужны остальным сущностям, даже если
 * сам список уже записан или не выбран. Новые ошибки — в итог до первой записи, которой такой
 * пользователь помешает. Прежние остаются, пока записи этих пользователей не дописаны (catchUp):
 * по ним продолжение узнаёт, чьи записи прошли без ответственного.
 */
async function putUserErrors(ctx: LoadContext, progress: LoadState): Promise<void> {
  const { failed } = (await ctx.users()).result
  if (failed.length === 0) return
  const result = progress.results.get('user') ?? emptyResult()
  progress.results.set('user', { ...result, failed: [...result.failed, ...failed] })
}

// ─── Участники сделок ────────────────────────────────────────────────────────────────────────

const percent = (part: number, whole: number) => Math.round((part * 1000) / whole) / 10
/** Расход лимита на участников `deals` сделок. */
const participantsCost = (deals: number) =>
  `${deals * PARTICIPANTS_TOKENS} единиц лимита (${percent(deals * PARTICIPANTS_TOKENS, DAILY_TOKENS)} % дневных ${DAILY_TOKENS})`
/** Время словами: до двух минут — секунды, до двух часов — минуты, дальше — часы. */
function duration(seconds: number): string {
  if (seconds < 120) return `${seconds} с`
  if (seconds < 7200) return `${Math.ceil(seconds / 60)} мин`
  return `${Math.round(seconds / 360) / 10} ч`
}

/**
 * Дополняет список `deal_participants` сделками, которых в нём нет: в архиве по строке на живую сделку
 * воронки с маршрутом (остальные не пишутся), запрос — только где участников больше одного
 * (deal-participants.ts). Ответы дописываются в архив каждые `step` запросов (и каждые два `step` строк)
 * и при ошибке: повторно не спрашиваются.
 */
async function fillParticipants(
  options: LoadOptions,
  ctx: LoadContext,
  archive: LoadArchive,
  exists: boolean,
  sameAccount: () => Promise<void>,
): Promise<{ now: number; seconds: number; added: boolean }> {
  const list = 'deal_participants'
  const step = options.placeStep ?? PLACE_STEP
  const known = new Set<number>()
  for await (const raw of ctx.items(list)) known.add(recordId(raw) ?? 0)
  const routes = await ctx.routes()
  async function* absent() {
    const seen = new Set(known)
    for await (const raw of ctx.latest('deals')) {
      const record = participantsAsk(raw, routes)
      if (!record || seen.has(record.id)) continue
      seen.add(record.id)
      yield record
    }
  }
  let rows = 0
  let wanted = 0
  for await (const { asked } of absent()) {
    rows += 1
    if (asked) wanted += 1
  }
  if (rows === 0 && exists) return { now: 0, seconds: 0, added: false }
  if (wanted > 0) {
    await sameAccount()
    options.log(
      `Выгрузка из Pipedrive: ${list} — сделок с участниками ${wanted}, по запросу на сделку: ${participantsCost(wanted)}, не меньше ${duration(participantsSeconds(wanted))}`,
    )
  }
  const from = options.now().getTime()
  let gathered: unknown[] = []
  let now = 0
  let asked = 0
  const flush = async () => {
    const part = gathered
    gathered = []
    asked = 0
    await archive.extend(list, part)
  }
  try {
    for await (const record of absent()) {
      gathered.push(await askParticipants(options.client, record))
      if (record.asked) {
        now += 1
        asked += 1
      }
      if (asked === step || gathered.length === step * 2) await flush()
    }
  } catch (error) {
    if (gathered.length > 0) await flush()
    throw error
  }
  if (gathered.length > 0 || rows === 0) await flush()
  ctx.changed(list)
  const seconds = Math.ceil((options.now().getTime() - from) / 1000)
  return { now, seconds, added: true }
}

// ─── Досвязывание ────────────────────────────────────────────────────────────────────────────

/**
 * Открытые PENDING_LINK проектов загрузки и аккаунта: сущность проблемы → id Pipedrive, внутри
 * проекта — по возрастанию: в этом порядке недостающее дочитывается.
 */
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
        .orderBy(sql`length(pipedrive_id)`)
        .orderBy('pipedrive_id')
        .execute(),
    )
    for (const r of rows) put(r.entity, r.pipedrive_id)
  }
  const { rows } = await sql<{ entity: string; pipedrive_id: string }>`
    select entity, pipedrive_id from pipedrive_account_issues()
    where code = ${PENDING_LINK} and resolved_at is null
    order by length(pipedrive_id), pipedrive_id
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
 * Контакты (и участники) и организации дочитанных сделок и организации дочитанных контактов (`redo`):
 * их копии нужны в проекте сделки, а при своей записи они о ней не знали.
 */
async function partiesOf(ctx: LoadContext, redo: IdSets): Promise<IdSets> {
  const parties: IdSets = new Map()
  for (const def of [entityDef('deal'), entityDef('deal_participant'), entityDef('contact')]) {
    const ids = new Set([...(redo.get(def.name) ?? []), ...(parties.get(def.name) ?? [])])
    const list = idList(def)
    if (ids.size === 0 || list === null) continue
    for await (const raw of ctx.items(list)) {
      if (!ids.has(recordId(raw) ?? 0)) continue
      for (const [name, refs] of Object.entries(def.references(raw))) {
        // Сделку переписывать из-за её участников незачем.
        if (name === 'deal') continue
        for (const id of refs) putId(parties, name as LoadEntity, id)
      }
    }
  }
  return parties
}

/**
 * Что писать в досвязывании: `work` — записи с открытой PENDING_LINK (`pending`), `missing` — на
 * кого они ссылаются и кого нет ни в архиве, ни в Pipedrive не искали (`notFound`). Архив
 * читается по записи, в памяти — id и ссылки ждущих.
 */
async function waitingRecords(
  ctx: LoadContext,
  entities: ReadonlySet<LoadEntity>,
  pending: ReadonlyMap<string, ReadonlySet<number>>,
  notFound: IdSets,
): Promise<{ work: IdSets; missing: IdSets }> {
  const work: IdSets = new Map()
  const missing: IdSets = new Map()
  const need = (name: LoadEntity, id: number) => {
    if (!hasId(notFound, name, id)) putId(missing, name, id)
  }
  for (const def of ENTITIES) {
    const ids = def.issueEntity ? pending.get(def.issueEntity) : undefined
    const list = idList(def)
    if (!entities.has(def.name) || !ids || list === null) continue
    const refs = new Map<number, References>()
    for await (const raw of ctx.items(list)) {
      const id = recordId(raw)
      if (id !== null && ids.has(id)) refs.set(id, def.references(raw))
    }
    for (const id of ids) {
      putId(work, def.name, id)
      const own = refs.get(id)
      // Товаров или участников ждёт сделка, которой нет в архиве: дочитать сделку.
      if (!own && (def.name === 'deal_product' || def.name === 'deal_participant')) {
        need('deal', id)
      }
      for (const [ref, refIds] of Object.entries(own ?? {})) {
        const refDef = entityDef(ref as LoadEntity)
        if (!entities.has(refDef.name) || idList(refDef) === null) continue
        for (const refId of refIds) need(refDef.name, refId)
      }
    }
  }
  for (const [name, ids] of missing) {
    for await (const raw of ctx.items(idList(entityDef(name)) as ArchiveList)) {
      ids.delete(recordId(raw) ?? 0)
      if (ids.size === 0) break
    }
  }
  return { work, missing }
}

/**
 * Дописывает в архив записи `added` сущности `name`, прочитанные по id. Сделку — вместе со строками товаров
 * и участниками, если их списки уже выгружены (записаны они или ещё нет): второй раз их не выгружают.
 */
async function appendFetched(
  options: LoadOptions,
  ctx: LoadContext,
  archive: LoadArchive,
  { run, written, redo, fetched }: LoadState,
  save: () => Promise<void>,
  name: LoadEntity,
  added: unknown[],
): Promise<void> {
  // Сначала всё чтение Pipedrive: прерванное на нём ни в состоянии, ни в архиве следа не оставляет.
  let lines: unknown[] = []
  let participants: unknown[] = []
  if (name === 'deal' && (await hasList(options.archiveRoot, run, 'deal_products'))) {
    lines = await fetchDealProducts(options.client, added)
  }
  if (name === 'deal' && (await hasList(options.archiveRoot, run, 'deal_participants'))) {
    participants = await fetchParticipants(options.client, await ctx.routes(), added)
  }
  const dependent = (['deal_product', 'deal_participant'] as const).filter(
    (other) => name === 'deal' && written.has(other),
  )
  for (const id of added.map((raw) => recordId(raw) ?? 0)) {
    putId(fetched, name, id)
    for (const again of [name, ...dependent]) putId(redo, again, id)
  }
  await save()
  // Строки и участники — раньше сделки: прерванное между ними дочитает сделку ещё раз, а сделку
  // без её строк в архиве уже ничто не выдало бы.
  for (const [to, items] of [
    ['deal_products', lines] as const,
    ['deal_participants', participants] as const,
    [idList(entityDef(name)) as ArchiveList, added] as const,
  ]) {
    if (items.length === 0) continue
    await archive.append(to, items)
    ctx.changed(to)
  }
}

/**
 * Список сделок или персон архива — вместе с живыми записями, которых Pipedrive в нём не отдал
 * (unlistedRecords): без сделок «Франча» задачи их людей ушли бы в ALPI, а пустой список увёл бы в архив и
 * воронки. Неполный — по нему не переносится и не архивируется ничего (LoadContext.complete); непрочитанные
 * по id остаются на местах по CRM (LoadContext.unread). Найденное дописывается частями: остановка на лимите не
 * теряет прочитанного.
 *
 * Готовый архив (`--from-archive`) пишется и без Pipedrive: он не ответил — список остаётся неполным, а
 * загрузка идёт дальше. Ошибка базы или чужой аккаунт останавливают и её. Возвращает, отвечал ли Pipedrive.
 */
async function completeArchive(
  options: LoadOptions,
  ctx: LoadContext,
  archive: LoadArchive,
  progress: LoadState,
  save: () => Promise<void>,
  entity: 'contact' | 'deal',
  sameAccount: () => Promise<void>,
): Promise<boolean> {
  const list = idList(entityDef(entity)) as ArchiveList
  let online = true
  const { complete, unread } = await unlistedRecords(options, entity, {
    async listed() {
      const ids = new Set<number>()
      for await (const raw of ctx.items(list)) ids.add(recordId(raw) ?? 0)
      return ids
    },
    async read(id) {
      await sameAccount()
      return fetchRecord(options.client, entity, id)
    },
    keep: (found) => appendFetched(options, ctx, archive, progress, save, entity, found),
    step: options.placeStep ?? PLACE_STEP,
    survives(error) {
      if (options.fromArchive === undefined || !(error instanceof PipedriveError)) return false
      online = false
      return true
    },
  })
  ctx.complete &&= complete
  for (const id of unread) ctx.unread[entity].add(id)
  if (!complete || unread.length > 0) ctx.changed(list)
  return online
}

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
 * С дочитанной сделкой дочитываются её строки товаров и участники (appendFetched). Справочники и поля
 * после дочитывания пишутся ещё раз, до самих записей: причина
 * проигрыша, каталог товаров и поля заводятся по данным сделок, персон и организаций. Контакт и
 * организация дочитанной сделки — тоже ещё раз и раньше неё: в её проекте их копий могло не быть. Так
 * же — контакты участников, которых ждёт сделка: их копии могла записать загрузка без списка участников
 * (`--entities contact`).
 *
 * Досвязываются все записанные сущности загрузки, а не только выбранные в этом запуске: прерванное
 * досвязывание прошлого запуска — их. Дочитанная запись сначала в `redo` состояния, потом в
 * архиве: после обрыва она уже в архиве, и отсутствие в нём её не выдаст. Проход, который начался
 * с таких записей, — не последний: они могут ссылаться на то, чего в архиве ещё нет.
 *
 * Без Pipedrive (`online` false) ничего не дочитывается: ждущие остаются в проблемах до следующего прохода.
 */
async function relink(
  options: LoadOptions,
  ctx: LoadContext,
  archive: LoadArchive,
  progress: LoadState,
  save: () => Promise<void>,
  sameAccount: () => Promise<void>,
  online: boolean,
): Promise<{ passes: number; notFound: number }> {
  const { written: entities, redo } = progress
  const step = options.placeStep ?? PLACE_STEP
  let passes = 0
  const notFound: IdSets = new Map()
  for (let pass = 1; pass <= MAX_RELINK_PASSES; pass++) {
    const pending = await openPendingLinks(options.db, ctx.projects)
    const { work, missing } = await waitingRecords(ctx, entities, pending, notFound)
    if (!online) missing.clear()
    const interrupted = [...entities].some((name) => redo.has(name))
    if (work.size === 0 && !interrupted) break
    passes = pass
    options.log(`Досвязывание, проход ${pass}`)

    let fetched = false
    for (const def of ENTITIES) {
      const ids = missing.get(def.name)
      const list = idList(def)
      if (!ids || !def.fetchOne || list === null) continue
      await sameAccount()
      // Частями: дочитанное до записи в архив — в памяти.
      const wanted = [...ids]
      for (let at = 0; at < wanted.length; at += step) {
        const added: unknown[] = []
        for (const id of wanted.slice(at, at + step)) {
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
        }
        if (added.length === 0) continue
        fetched = true
        await appendFetched(options, ctx, archive, progress, save, def.name, added)
      }
    }
    if (fetched || interrupted) {
      for (const name of ['dictionary', 'field'] as const) {
        if (!entities.has(name)) continue
        // Пишется всё заново, поэтому отказы этой записи заменяют прежние. В состояние они лягут с
        // первой же записью ниже (writeAgain): оборвётся раньше — поля пишутся ещё раз.
        const { failed } = await entityDef(name).write(ctx)
        progress.results.set(name, { ...(progress.results.get(name) ?? emptyResult()), failed })
      }
    }
    const known: IdSets = new Map(fetched || interrupted ? redo : [])
    const participants = [known, work].flatMap((sets) => [...(sets.get('deal_participant') ?? [])])
    known.set('deal_participant', new Set(participants))
    for (const [name, ids] of await partiesOf(ctx, known)) {
      for (const id of ids) putId(work, name, id)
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
  const { state, old } = (await readState(db)) ?? { state: null, old: false }
  // До первой записи, и когда просят другой архив: незаконченная загрузка уже в базе.
  if (state?.scope) await sameScope(db, state.scope, ids)
  const wrong = await wrongRoutes(db)
  if (wrong !== null) throw new SettingsChanged(`${wrong.reason}. ${wrong.advice}`)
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
  // Раньше списки не читались; у прежнего архива — с начала дня из имени его папки.
  const listedFrom =
    resumed || options.fromArchive !== undefined ? new Date(run.slice(0, 10)) : startedAt
  // Состояние прошлого запуска — только его же архива; у новой загрузки оно пустое.
  const progress = resumed && state ? state : emptyState(run)
  const { written, results, places } = progress
  for (const name of requested) progress.requested.add(name)
  // Настройки могли сменить и посреди загрузки: записанное после этого местом не становится, и
  // продолжение с прежними настройками запишет его ещё раз.
  const save = async () => {
    if (progress.scope) await sameScope(db, progress.scope, ids)
    await saveState(db, progress)
  }
  await save()
  options.log(`${resumed ? 'Продолжение загрузки' : 'Загрузка'}: архив ${run}`)
  if (resumed && old) {
    options.log(
      'Состояние прерванной загрузки — от прежней версии команды: запись — с начала, со справочников. Списки в архиве остаются',
    )
  }
  // Перед первым запросом за записями: в архиве — записи одного аккаунта.
  let account: Promise<void> | undefined
  const sameAccount = () => {
    account ??= (async () => {
      const id = await companyOf(options.client)
      if (id === null || id === progress.account) return
      if (progress.account !== null) {
        throw new SettingsChanged(
          `токен другого аккаунта Pipedrive (компания ${id}), а загрузка начата из компании ${progress.account}. Место загрузки сохранено. Либо верните прежний токен и запустите ту же команду, либо загрузите из этого аккаунта в чистую базу`,
        )
      }
      progress.account = id
      await save()
    })()
    return account
  }

  const archive = loadArchive(root, run, options.secret)
  const ctx = createLoadContext(db, new Set(ids), archive, startedAt)

  // Шаг 1 — архив: недостающие списки, нужные выбранным сущностям.
  const needed = new Set<ArchiveList>()
  for (const def of ENTITIES) if (requested.has(def.name)) for (const l of def.needs) needed.add(l)
  // По сделкам решается судьба задач и заметок воронки, которую не переносят, и что из
  // незаписанного — потеря (load-check.ts).
  if ((['task', 'note'] as const).some((name) => requested.has(name))) needed.add('deals')
  const archived: LoadResult['archived'] = []
  /** Pipedrive отвечает; иначе (только `--from-archive`) досвязывание идёт по архиву. */
  let online = true
  let participants: Omit<NonNullable<LoadResult['participants']>, 'asked'> | null = null
  for (const def of ENTITIES) {
    const lists = def.lists.filter((l) => needed.has(l))
    if (def.name === 'deal_participant') {
      for (const list of lists) {
        const exists = await hasList(root, run, list)
        const { added, ...spent } = await fillParticipants(
          options,
          ctx,
          archive,
          exists,
          sameAccount,
        )
        participants = spent
        archived.push({ list, count: await archive.count(list), fetched: added })
      }
      continue
    }
    const missing: ArchiveList[] = []
    for (const l of lists) if (!(await hasList(root, run, l))) missing.push(l)
    // Активные лиды выгрузили раньше архивных (`load --dry-run --entities field`): лида, который с
    // тех пор вернули из архива, не было бы ни в одном списке. Активные читаются снова, после
    // архивных; прежний файл убирается до выгрузки, и обрыв посреди неё его не оставит. Но после
    // проверки аккаунта: отказ (чужой токен, нет связи) архива не портит.
    if (missing.includes('archived_leads') && !missing.includes('leads')) {
      await sameAccount()
      await removeList(root, run, 'leads')
      missing.push('leads')
    }
    // Записанные без своего справочника (LATE_LISTS) — ещё раз: важность задач и метки контактов в
    // них пусты. Из записанных они уходят до выгрузки (обрыв после неё их не потеряет) и
    // возвращаются, если Pipedrive снова отказал.
    const again = missing.flatMap((l) => {
      const entity = LATE_LISTS[l]
      return entity && written.delete(entity) ? [entity] : []
    })
    if (again.length > 0) await save()
    // Нет только этих справочников — так в архивах, снятых раньше: загрузка идёт и без них.
    const optional = missing.every((l) => LATE_LISTS[l])
    if (missing.length > 0) {
      try {
        await sameAccount()
        options.log(`Выгрузка из Pipedrive: ${missing.join(', ')}`)
        for (const l of missing) await archive.fetch(l, def, options.client, ctx)
      } catch (error) {
        if (!optional || !refused(error)) throw error
        options.log(`Справочник не выгружен (${missing.join(', ')}): ${(error as Error).message}`)
        // Что успело выгрузиться, остаётся, и его записи пишутся ещё раз.
        for (const l of [...missing]) {
          if (await hasList(root, run, l)) continue
          missing.splice(missing.indexOf(l), 1)
          const entity = LATE_LISTS[l]
          if (entity && again.includes(entity)) written.add(entity)
        }
        if (again.length > 0) await save()
      }
    }
    if ((def.name === 'contact' || def.name === 'deal') && lists.length > 0) {
      const read = await completeArchive(
        options,
        ctx,
        archive,
        progress,
        save,
        def.name,
        sameAccount,
      )
      online &&= read
    }
    for (const l of lists) {
      archived.push({ list: l, count: await archive.count(l), fetched: missing.includes(l) })
    }
  }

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
  // списки не читаются — кроме того, что тогда не записалось, а теперь может (catchUp).
  progress.scope ??= await loadScope(db, ids)
  await save()
  /** Записанные этим запуском — только для слов итога. */
  const writtenNow = new Set<LoadEntity>()
  /** Пользователи с ошибкой в прошлом запуске, которые записались теперь. */
  const healed = new Set<number>()
  if (ENTITIES.some((d) => progress.requested.has(d.name) && d.needs.includes('users'))) {
    const { map } = await ctx.users()
    for (const { id } of results.get('user')?.failed ?? []) {
      if (map.has(Number(id))) healed.add(Number(id))
    }
    await putUserErrors(ctx, progress)
    await save()
  }
  const finish = async (def: EntityDef, result: EntityResult) => {
    let last: Date | null = null
    // Не позже начала выгрузки: изменённое, пока читались списки, в них могло и не попасть, а
    // запись второго чтения (withReturned) новее их всех. Опрос перечитает всё с этого времени.
    const latest = new Date(listedFrom.getTime() - CLOCK_GAP_MS)
    if (def.cursorList) {
      // Без дочитанных по id: они новее списка, и опрос пропустил бы правки, сделанные после него.
      const fetched = progress.fetched.get(def.name)
      for await (const raw of ctx.items(def.cursorList)) {
        if (!fetched?.has(recordId(raw) ?? 0)) last = laterUpdate(last, raw)
      }
    }
    await saveCursor(db, def.name, last && last > latest ? latest : last, startedAt)
    written.add(def.name)
    writtenNow.add(def.name)
    results.set(def.name, result)
    places.delete(def.name)
    for (const old of [progress.redo, progress.relinked]) old.delete(def.name)
    restartAfter(progress, def.name)
    await save()
  }
  for (const def of WRITE_ORDER) {
    if (def.name === 'lead') continue // шаг 4
    if (written.has(def.name)) {
      await catchUp(ctx, def, progress, healed, null, save)
    } else if (requested.has(def.name)) {
      options.log(`Запись: ${def.name}`)
      const stamp = await listsStamp(root, run, def.needs)
      const place = places.get(def.name)
      let from: WritePlace | null = null
      const stale = place ? staleReason(place, stamp) : null
      if (place && !stale) {
        options.log(`Продолжение ${def.name}: пройдено записей ${place.done} из ${place.total}`)
        from = { ...place, result: await catchUp(ctx, def, progress, healed, place, save) }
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
          places.set(def.name, { stamp, ...reached })
          return save()
        },
      })
      await finish(def, result)
    }
  }

  // Шаг 3 — досвязывание.
  const { passes, notFound } = await relink(
    options,
    ctx,
    archive,
    progress,
    save,
    sameAccount,
    online,
  )

  // Шаг 3а — владельцы организаций (тикет 23, пункт 18 приёмки): организация пишется раньше
  // персон и сделок, и дочитанных тоже, а участие её ответственному в проекте, куда она попала
  // только через персон, заводят они. Повтор той же версии ставит владельца копии без него, если
  // ответственный теперь участник проекта (fillMissingOwner, contacts.ts).
  if (written.has('organization')) {
    const ownerless = await organizationsWithoutOwner(db, ids)
    await writeAgain(ctx, entityDef('organization'), progress, ownerless, false, save)
  }

  // Шаг 4 — лиды: когда записаны все сделки архива, и дочитанные тоже.
  const lead = entityDef('lead')
  if (requested.has('lead') && !written.has('lead')) {
    options.log(`Запись: ${lead.name}`)
    if ((await archive.count('leads')) === 0) options.log('Активных лидов в архиве нет')
    await finish(lead, await lead.write(ctx))
  } else if (written.has('lead')) {
    const before = results.get('lead') ?? emptyResult()
    if (before.failed.length + healed.size > 0 || (await blockedLeads(ctx))) {
      const again = await lead.write(ctx)
      const { created = 0, updated = 0, blocked = 0 } = again.outcomes
      const result = emptyResult()
      mergeResult(result, { ...before, failed: again.failed })
      mergeResult(result, { outcomes: { created, updated }, failed: [] })
      result.outcomes.blocked = blocked
      results.set('lead', result)
      await save()
    }
  }
  if (written.has('lead')) await writeLeadNotes(options, ctx, progress, save)

  // Записи этих пользователей дописаны все: пройденного без них не осталось.
  if (healed.size > 0 && places.size === 0) {
    const result = results.get('user') ?? emptyResult()
    const failed = result.failed.filter((f) => !healed.has(Number(f.id)))
    if (failed.length < result.failed.length) {
      const next = emptyResult()
      mergeResult(next, { ...result, failed })
      mergeResult(next, { outcomes: { created: healed.size }, failed: [] })
      results.set('user', next)
      await save()
    }
  }
  // Записи, записанные раньше своих полей (`--entities contact`, затем полная), их уже получили.
  if (written.has('field')) for (const id of ids) await closeFilledFields(db, id)
  // Есть ли у поля значения в проекте, видно только теперь: сделки и лиды записаны.
  if ((['field', 'deal', 'lead'] as const).some((name) => written.has(name))) {
    const dealFields = [...(await ctx.fields('deal')).values()]
    for (const id of ids) {
      const refused = fieldFailures(await syncFieldPipelines(db, id, dealFields))
      if (refused.length === 0) continue
      const result = results.get('field') ?? emptyResult()
      results.set('field', { ...result, failed: [...result.failed, ...refused] })
    }
  }
  // Поле, которому база отказала до обрыва загрузки, с тех пор мог записать опрос: его проблема закрыта.
  const fields = results.get('field')
  if (fields && fields.failed.length > 0) {
    const still = new Set<string>()
    for (const id of ids) for (const key of await failedFieldKeys(db, id)) still.add(key)
    const failed = fields.failed.filter((f) => still.has(String(f.id)))
    results.set('field', { ...fields, failed })
  }

  // Итог — только из сохранённого: состояние читается из базы, списки сверяются с базой.
  await saveState(db, progress, Number.POSITIVE_INFINITY)
  const saved = (await readState(db))?.state
  if (!saved) throw new Error('состояние загрузки пропало из pipedrive_cursor')
  options.log('Сверка архива с CRM')
  const check = await checkLists(ctx, saved)
  const entities: LoadResult['entities'] = []
  for (const def of WRITE_ORDER) {
    const place = saved.places.get(def.name)
    const result = savedErrors(saved, def.name)
    if (!result) continue
    let records = 0
    for (const l of def.lists) records += await archive.count(l)
    entities.push({
      name: def.name,
      records,
      skipped: !writtenNow.has(def.name) && (saved.written.has(def.name) || place !== undefined),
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
    checks: check.lists,
    unrouted: check.pipelines,
    priorities: check.priorities && {
      dictionary: await hasList(root, run, 'activity_fields'),
      variants: check.priorities,
    },
    participants: participants && { asked: check.asked, ...participants },
    lines: check.lines,
    ungrouped: check.ungrouped,
    pipelines: await pipelineRows(ctx),
    issues: await openIssues(db, options.projects),
    pendingJobs,
  }
  await sameScope(db, progress.scope, ids)
  await options.report?.(loaded)
  // Последним: ошибка при подсчёте или записи итога не теряет сохранённых ошибок записи.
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

/** Что прерванная загрузка оставила другому запуску: недописанное. */
function leftovers(result: LoadResult): string[] {
  if (result.unfinished.length === 0) return []
  return [
    `Прерванная загрузка не дописана (${result.unfinished.join(', ')}): запустите load без --entities — она продолжит с той же папки архива`,
  ]
}

/** Записи списков, о которых сверка говорит с уровнем `level`. */
const casesOf = (result: LoadResult, level: CaseLevel) =>
  result.checks.flatMap((c) =>
    c.cases.filter((found) => found.level === level).map((found) => ({ list: c.list, ...found })),
  )

/** Номера записей случая: первые и «ещё N». */
const caseIds = ({ ids, count }: CheckCase) =>
  `${ids.join(', ')}${count > ids.length ? ` и ещё ${count - ids.length}` : ''}`

const amountText = ({ amount, currency }: PdAmount) =>
  `${amount}${currency === null ? '' : ` ${cell(currency)}`}`

/** Номера случая для вывода: у суммы вне пределов — с самой суммой, а весь их список — в файле. */
function caseRecords(c: CheckCase): string {
  if (!c.amounts) return caseIds(c)
  const first = c.amounts.slice(0, c.ids.length)
  const text = first.map((a) => `${a.id}: ${amountText(a)}`).join(', ')
  const rest = c.count - first.length
  return rest > 0 ? `${text} и ещё ${rest}, все — в файле итога, раздел «Что проверить»` : text
}

const caseLine = (c: CheckCase & { list: ArchiveList }) => {
  const { fix, retry } = reasonOf(c.reason)
  return `${c.list}: ${c.reason} — ${c.count} (id ${caseRecords(c)}). ${fix}. Исправит ли сама новая загрузка: ${retry}`
}

const unroutedLine = (p: PipelineCheck) =>
  `Воронка ${p.id} ${p.skipped ? 'в списке «не переносить»' : 'без маршрута'}: открытых сделок ${p.open} — не перенесены`

/** Что записалось не полностью — строки для ошибки команды; есть хоть одна — код выхода 1. */
export function loadFailures(result: LoadResult): string[] {
  const lines: string[] = []
  const failed = failedRecords(result).length + unlistedFailed(result)
  if (failed > 0) lines.push(`Не записано записей: ${failed} — id и коды в итоге`)
  for (const c of result.checks) {
    if (c.missing === 0) continue
    lines.push(
      `Сверка не сошлась: ${c.list} — ${c.missing} записей архива без следа (не записаны, причины и ошибки нет), id в итоге. Запустите load ещё раз: новая загрузка проверит все записи`,
    )
  }
  for (const c of casesOf(result, 'loss')) lines.push(`Не записано, ${caseLine(c)}`)
  for (const p of result.unrouted) {
    if (!p.skipped) lines.push(`${unroutedLine(p)}: route set или route skip`)
  }
  return [...lines, ...leftovers(result)]
}

/** Что решает человек, когда потерь нет, — строки; есть хоть одна — код выхода 3. */
export function loadReviews(result: LoadResult): string[] {
  return casesOf(result, 'review').map((c) => `Для человека, ${caseLine(c)}`)
}

/** Что стало с записями сущности: исходы и, если запись шла не в этом запуске, — в каком. */
function entityOutcome(e: LoadResult['entities'][number]): string {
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

const LEVELS: Record<CaseLevel, string> = {
  loss: 'потеря',
  review: 'решает человек',
  note: 'справка',
}

/** Причины сверки с номерами записей и воронки без маршрута. */
function caseTable(result: LoadResult): string[] {
  const cases = (['loss', 'review', 'note'] as const).flatMap((level) => casesOf(result, level))
  const lines = ['', '## Что проверить', '']
  if (cases.length === 0) lines.push('Нет.')
  else {
    lines.push(
      'Незаписанные открытые сделки, их задачи и заметки — потеря: код выхода 1. Остальное решает человек: код 3.',
      '',
      '| Список | Причина | Что это | Записей | id Pipedrive | Исправит новая загрузка | Что сделать |',
      '|---|---|---|---:|---|---|---|',
    )
    for (const c of cases) {
      const { fix, retry } = reasonOf(c.reason)
      lines.push(
        `| ${c.list} | ${c.reason} | ${LEVELS[c.level]} | ${c.count} | ${caseIds(c)} | ${retry} | ${fix} |`,
      )
    }
    const outside = cases.flatMap((c) => (c.amounts ?? []).map((a) => ({ list: c.list, ...a })))
    if (outside.length > 0) {
      lines.push(
        '',
        `Все записи с суммой вне пределов CRM: ${outside.length}. В CRM у них сумма 0.`,
        '',
        '| Список | id Pipedrive | Сумма в Pipedrive |',
        '|---|---|---:|',
        ...outside.map((a) => `| ${a.list} | ${a.id} | ${amountText(a)} |`),
      )
    }
  }
  if (result.unrouted.length > 0)
    lines.push('', ...result.unrouted.map((p) => `- ${unroutedLine(p)}.`))
  return lines
}

const PRIORITY_NAMES: Record<TaskPriority, string> = {
  low: 'низкая',
  medium: 'средняя',
  high: 'высокая',
}
const variantName = (v: PriorityCheck) => (v.label === null ? v.id : `${v.id} «${cell(v.label)}»`)

/** Важность задач строками: что во что перешло, что не перенесено и почему. */
export function prioritySummary({ priorities }: LoadResult): string[] {
  if (priorities === null) return []
  const used = priorities.variants.filter((v) => v.tasks > 0)
  const lines: string[] = []
  const known = used.flatMap((v) =>
    v.priority ? [`${variantName(v)} → ${PRIORITY_NAMES[v.priority]} — ${v.tasks}`] : [],
  )
  if (known.length > 0) {
    lines.push(`Важность задач, вариант Pipedrive → важность CRM, задач: ${known.join('; ')}`)
  }
  const lost = used.filter((v) => v.priority === null)
  if (lost.length > 0) {
    const total = lost.reduce((sum, v) => sum + v.tasks, 0)
    // Без вариантов важности загрузка стоящую важность не трогает (task-priority.ts).
    const now = priorities.variants.every((v) => v.label === null)
      ? 'У новых задач она в CRM пустая, у прежних осталась как была'
      : 'В CRM она у них пустая'
    lines.push(
      `Важность не перенесена, задач: ${total} (${lost.map((v) => `вариант ${variantName(v)} — ${v.tasks}`).join('; ')}). ${now}, номера сохранены`,
    )
  }
  if (!priorities.dictionary) {
    lines.push(
      'Справочника полей задач в архиве нет, и Pipedrive его не отдал: что значит номер важности, неизвестно. Когда он станет доступен, важность допишет новая загрузка',
    )
  } else if (priorities.variants.every((v) => v.label === null) && lost.length > 0) {
    lines.push('В справочнике полей задач нет вариантов важности: что значит её номер, неизвестно')
  }
  return lines
}

/** Раздел «Важность задач»: все варианты справочника, и те, что ни у одной задачи. */
function prioritySection(result: LoadResult): string[] {
  if (result.priorities === null) return []
  const { variants } = result.priorities
  const lines = ['', '## Важность задач', '']
  if (variants.length > 0) {
    lines.push(
      'Pipedrive отдаёт важность номером варианта, важность CRM подобрана по его названию — проверьте. У задачи, важность которой меняли в CRM, осталась своя. На код выхода раздел не влияет.',
      '',
      '| Вариант Pipedrive | Важность CRM | Задач |',
      '|---|---|---:|',
      ...variants.map(
        (v) =>
          `| ${variantName(v)} | ${v.priority ? PRIORITY_NAMES[v.priority] : 'не перенесена'} | ${v.tasks} |`,
      ),
    )
  }
  const summary = prioritySummary(result)
  if (summary.length === 0) lines.push(...(variants.length > 0 ? [] : ['Задач с важностью нет.']))
  else lines.push('', ...summary.map((line) => `- ${line}.`))
  return lines
}

/** Участники сделок строкой: сколько стоила их выгрузка. */
export function participantsSummary({ participants }: LoadResult): string[] {
  if (participants === null) return []
  const { asked, now, seconds } = participants
  return [
    `Участники сделок: спрошено сделок ${asked} — ${participantsCost(asked)}; в этом запуске ${now} за ${duration(seconds)}. У остальных участник один — основной контакт`,
  ]
}

/** Строки товаров: чего CRM не хранит и где её сумма строки не та, что в Pipedrive. */
export function linesSummary({ lines }: LoadResult): string[] {
  if (lines === null) return []
  const out: string[] = []
  const kinds = Object.entries(lines.leftovers).map(([kind, n]) => `${kind} — ${n}`)
  if (kinds.length > 0) {
    out.push(
      `Строки товаров, у которых часть данных осталась в служебной таблице: ${kinds.join('; ')}`,
    )
  }
  if (lines.differing === 0) return out
  const sums = Object.entries(lines.cents).map(([currency, cents]) => `${money(cents)} ${currency}`)
  const why = [
    lines.otherDiscount > 0
      ? `${lines.otherDiscount} сошлись бы, если бы скидка суммой считалась по другому правилу (AMOUNT_DISCOUNT_RULE)`
      : '',
    lines.untaxed > 0 ? `${lines.untaxed} — без налога` : '',
  ].filter((part) => part !== '')
  out.push(
    `Сумма строки товара не та, что в Pipedrive: строк ${lines.differing} из ${lines.compared}, разница всего ${sums.join(', ')}${why.length > 0 ? `; ${why.join(', ')}` : ''}. Строки записаны, сумма сделки — из Pipedrive. Сделки: ${lines.deals.join(', ')}${lines.differing > lines.deals.length ? ' и другие' : ''}`,
  )
  return out
}

/** Поля без пары в таблице групп: сколько и какие — ключами, без названий. */
export function ungroupedSummary({ ungrouped }: LoadResult): string[] {
  if (ungrouped.length === 0) return []
  const total = ungrouped.reduce((sum, { keys }) => sum + keys.length, 0)
  const keys = ungrouped.map((u) => `${FIELD_ENTITY_NAMES[u.entity]}: ${u.keys.join(', ')}`)
  return [
    `Полей без пары в таблице групп: ${total} (${keys.join('; ')}). Новые из них — в группе «${PIPEDRIVE_FIELD_GROUP}» (или как её переименовали); если её нет, а роли ограничены все группы, — в самой закрытой из имеющихся`,
  ]
}

/**
 * Правки, сделанные в Pipedrive во время загрузки, она видит не все, и какие пропустила, не знает
 * (docs/setup/pipedrive-sync.md, «Что загрузка могла не увидеть»). Справка: код выхода не меняет.
 */
function repeatAdvice({ dryRun, projects }: LoadResult): string[] {
  if (dryRun) return []
  const args = projects.map((p) => `--project ${p.code}=${p.id}`).join(' ')
  return [
    `Если во время загрузки в Pipedrive что-то меняли, возвращали из архива или превращали лиды в сделки, запустите её ещё раз: на стенде — pnpm stand load, на сервере — pnpm --filter @alpi/api pipedrive-sync load ${args}`,
  ]
}

/**
 * Итог `load-<папка>.md`: только числа, коды, id Pipedrive, коды проектов, названия вариантов
 * важности и суммы, которых CRM не хранит, — без имён, других названий, телефонов и email.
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
    ...repeatAdvice(result).flatMap((line) => ['', line]),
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
    lines.push(`| ${e.name} | ${e.records} | ${entityOutcome(e)} | ${failedOf(e)} |`)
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
  lines.push(...checkTable(result.checks), ...caseTable(result), ...prioritySection(result))
  for (const [title, summary] of [
    ['Товары сделок', linesSummary(result)],
    ['Участники сделок', participantsSummary(result)],
    ['Группы полей', ungroupedSummary(result)],
  ] as const) {
    if (summary.length > 0) lines.push('', `## ${title}`, '', ...summary.map((l) => `- ${l}.`))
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
    ...result.unrouted.filter((p) => p.skipped).map(unroutedLine),
    ...casesOf(result, 'note').map(caseLine),
    ...prioritySummary(result),
    ...linesSummary(result),
    ...participantsSummary(result),
    ...ungroupedSummary(result),
    ...repeatAdvice(result),
  )
  return lines
}
