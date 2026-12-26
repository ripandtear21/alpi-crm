import { type Database, withProject } from '@alpi/db'
import type { FieldEntity } from '@alpi/shared'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import type { ArchiveList } from './archive.ts'
import {
  copiedElsewhere,
  indexPlaces,
  neededProjects,
  ownDealProjects,
  placesOf,
  resolveWaiting,
  waitingParties,
} from './contacts.ts'
import { trySyncLock } from './context.ts'
import { askFields } from './deal-participants.ts'
import { calendarDate } from './deals.ts'
import {
  ENTITIES,
  type EntityDef,
  type EntityResult,
  emptyResult,
  entityDef,
  idField,
  inParts,
  LOAD_ENTITIES,
  type LoadContext,
  type LoadEntity,
  recordId,
  updateTime,
} from './entities.ts'
import { fillAddedCurrencies, type PdField, waitingMoneyState } from './fields.ts'
import { queueDealHistory } from './history-state.ts'
import { DEAL_PRODUCT_ENTITY, INCOMPLETE_LIST, LIST_ENTITY, PARTICIPANT_ENTITY } from './issues.ts'
import { trashLinked as trashLead } from './leads.ts'
import { PIPEDRIVE_SOURCE, raiseIssue, resolveIssue } from './links.ts'
import { isNewer, sameTime } from './pd-schema.ts'
import { type PipelineRow, pipelineRows } from './pipeline-report.ts'
import {
  fetchDealParticipants,
  fetchRecord,
  isRefreshEntity,
  logUnwritten,
  mirrorProjects,
  oneRecord,
  prepareContext,
  type RecordFailure,
  type RefreshEntity,
  readCursors,
  refreshRecord,
  type SyncOptions,
  stopOnWrongRoutes,
} from './poll.ts'
import { type DiskOptions, type ReconcileFiles, withReconcileFiles } from './reconcile-files.ts'
import { priorityLeft, settledPriority, taskPriorities } from './task-priority.ts'
import { type CopyEntity, comesBack, projectIds, trashedBySync } from './trash-links.ts'

// Ночная полная сверка Pipedrive и CRM (тикет crm-pipedrive-sync/16; spec.md, «Поток
// изменений», «Конфликты»; решение владельца по В4 — удалённое в Pipedrive в корзину CRM).
//
// - Полные списки всех сущностей реестра (entities.ts) против ссылок CRM (external_link) во всех
//   проектах. Запись, корзина и объединение — обычным путём модулей сущностей, только проекты
//   зеркала. Длинные списки — во временных файлах (reconcile-files.ts, тикет 40), копии CRM читаются
//   порциями: в памяти — только id, проекты сделок и указатель. Списки, которые следующим шагам не нужны,
//   отпускаются (releaseExcept, как загрузка).
// - Записываются заново: записи без живой копии в CRM (пропущенные опросом, стёртые очисткой
//   корзины — ссылка ведёт в никуда, запись создаётся заново), с другим `update_time` (запись
//   изменилась во время выгрузки загрузки или не записалась из-за ошибки одной записи, долг
//   тикета 15), с открытой проблемой (досвязывание, сбой закрытия проблемы
//   после коммита — долг тикета 14), копии контакта или организации без владельца при
//   ответственном в Pipedrive (тикет 09), задачи и заметки не в проекте своей сделки (перенос
//   сделки) или на записи в корзине (объединение организации, контакта, сделки), сделки на
//   контакте в корзине (объединение персон до тикета crm-deals/17 переносило не все открытые),
//   задачи, чей номер важности ждал справочника и теперь понятен (task-priority.ts), и задачи с датой, которой в
//   Pipedrive нет: прежняя загрузка ставила вместо неё день создания (тикет 35).
// - Живой копии в CRM нет записи в Pipedrive — запись перечитывается по id: нет (404, 410) —
//   копии в корзину (не стираются), `merged_to_id` — объединение, есть — запись. Удаление без
//   подтверждения по id не делается: неполный список Pipedrive не уводит CRM в корзину.
//   Подозрительно много таких записей (больше SUSPICIOUS_GONE и пятой части живых копий) — шаг
//   удаления сущности пропускается с записью в журнал, пока человек не подтвердит массовое удаление
//   (ReconcileOptions.confirmDeletions, команда CONFIRM_DELETIONS); по id читается и тогда каждая. Сделки и
//   персоны, которых не было в списках, а по id они есть, — такие же, как из списка (completeList): по спискам
//   решается, где быть остальным записям. Отказ Pipedrive по одной записи (403 без 429, 500) — в `failed` и
//   журнал, сверка идёт дальше: её проект и связи берутся из CRM (LoadContext.unread).
// - Копию контакта, организации и сделки, которую убрала в корзину сама синхронизация, возвращает запись
//   списка: той же версией — сразу, более старой — когда её подтвердило чтение по id (confirmReturned).
//   Копия, чьей записи в списке нет, запросов не стоит, сколько бы их ни лежало в корзине.
// - Ссылки не числом (контакт-заглушка прежней загрузки `no-person:<id сделки>`, stub-contacts.ts) —
//   не записи Pipedrive: сверка их не трогает, убирает заглушки загрузка.
// - Товары сделок пишутся по всем сделкам: удаление строки товара и строка, которую не
//   записали (товара не было в каталоге), догоняются (долг тикета 12).
// - Сделка с открытой проблемой (своей, строк товаров, участников), которой нет ни в списке, ни среди
//   живых копий, перечитывается по id: у удалённой и слитой проблемы закрываются.
// - Участники сделок (тикет 36) — запрос на сделку, поэтому не у всех (staleParticipants): у сделок без
//   копии и новее копии, с открытой проблемой участников и у части тех, где их число в CRM не то, что в
//   Pipedrive. Контакту участника (и его организации) без копии в проекте сделки она пишется.
// - Лиды (тикет 17): лид по id не перечитывается (клиент не пускает путь с uuid), поэтому
//   удаление подтверждается двумя сверками подряд: живые копии лидов, которых нет ни в активных,
//   ни в архивных в этой и в прошлой сверке (`leadsMissing` итога), — в корзину до записи сделок
//   (лид, превращённый в сделку, до второй такой сверки открыт вместе со своей сделкой); пропавший
//   один раз только запоминается — сразу, а список прошлой сверки стирается в начале: сверка,
//   оборвавшаяся до лидов, не оставляет устаревшего списка. Затем все лиды пишутся по версии: лид, ждавший контакт
//   (PENDING_LINK), дописывается, лид из списка с копией в корзине возвращается (leads.ts).
// - Деньги своих полей в валюте, которой не было в списке проекта (тикет crm-build/41), сверка дописывает,
//   когда список стал другим, чем в прошлую сверку, отменили слияние записей или вернулся тип поля
//   (fillNewCurrencies). Всё прежнее — служебная таблица не просматривается. Запросов к Pipedrive ради них
//   нет. Опрос и сверка не идут одновременно (trySyncLock), поэтому значение, которое ждёт после сверки,
//   ждёт валюту, добавленную позже неё.
// - Итог — числа и суммы сделок по воронкам и этапам в обеих системах (pipeline-report.ts) —
//   в `pipedrive_cursor.backfill_state` строки `reconcile` для отчёта тикета 21; у курсоров
//   сущностей — `last_full_at`.

/** Строка `pipedrive_cursor` с итогом сверки. */
export const RECONCILE_STATE_ENTITY = 'reconcile'

/**
 * Сколько неудачных записей (сущность, id, код) итог сверки хранит списком; остальные — только
 * числом (`failedTotal`): строка итога остаётся небольшой при массовом отказе.
 */
export const FAILED_IN_REPORT = 200

/** Сколько исчезнувших из Pipedrive записей сущности перечитывать без подозрений. */
export const SUSPICIOUS_GONE = 200

/** Команда, которой человек подтверждает, что записи в Pipedrive и правда удалили; она же — на экране. */
export const CONFIRM_DELETIONS =
  'pnpm --filter @alpi/api pipedrive-sync reconcile --confirm-deletions'

export interface ReconcileOptions extends SyncOptions, DiskOptions {
  /**
   * Человек подтвердил массовое удаление: исчезнувшие записи перечитываются по id, сколько бы их ни было, и в
   * корзину уходят те, которых нет. Только команда CONFIRM_DELETIONS — расписание (jobs.ts) не ставит никогда.
   */
  confirmDeletions?: boolean
}

/** Сколько сделок без других признаков спрашивать за ночь из-за одного лишь числа участников. */
export const PARTICIPANTS_SAMPLE = 500

/** Записей Pipedrive, чьи копии CRM читаются вместе. */
const COPIES_STEP = 1000
/** Записей, прочитанных по id, между дозаписями файла. */
const ANSWERS_STEP = 100

/** Копия записи Pipedrive в проекте CRM. */
interface Copy {
  projectId: string
  /** id записи CRM, на которую ведёт ссылка. */
  entityId: string
  /** Строка есть и не в корзине. */
  live: boolean
  updatedAt: Date | null
  /** Копия контакта или организации без владельца. */
  ownerMissing: boolean
  /**
   * Задача или заметка на записи (сделке, контакте, организации) в корзине; сделка на контакте
   * в корзине.
   */
  attachedTrashed: boolean
  /** Заметка на организации. */
  onOrganization: boolean
  /** Задача с датой. */
  dated: boolean
  /** Важность задачи. */
  priority: string | null
  /** Номер важности задачи, который ждёт справочника (priorityLeft); иначе null. */
  priorityLeft: unknown
  /** Контакт, организацию или сделку убрала в корзину синхронизация (comesBack, trash-links.ts). */
  trashedBySync: boolean
}

export interface ReconcileEntity {
  name: LoadEntity
  /** Записей в полном списке Pipedrive. */
  records: number
  /** Записаны заново. */
  rewritten: number
  /** Живые копии без записи в Pipedrive: перечитаны по id. */
  gone: { trashed: number; merged: number; written: number; skipped: number }
  result: EntityResult
}

export interface ReconcileResult {
  /** Как у опроса (PollResult): `done`, `no-mirror`, `no-load`, `busy`. */
  status: 'done' | 'no-mirror' | 'no-load' | 'busy'
  entities: ReconcileEntity[]
  pipelines: PipelineRow[]
  /** Записи, которые не прочитались по id (отказ Pipedrive по одной записи). */
  failed: RecordFailure[]
}

const skipped = (status: ReconcileResult['status']): ReconcileResult => ({
  status,
  entities: [],
  pipelines: [],
  failed: [],
})

const report = (name: LoadEntity, result: EntityResult, records = 0): ReconcileEntity => ({
  name,
  records,
  rewritten: 0,
  gone: { trashed: 0, merged: 0, written: 0, skipped: 0 },
  result,
})

/** Ночная полная сверка. */
export async function runReconcile(opts: ReconcileOptions): Promise<ReconcileResult> {
  const projects = await mirrorProjects(opts.db)
  if (projects.size === 0) return skipped('no-mirror')
  const run = await trySyncLock(opts.db, () => reconcile(opts, projects))
  if (!run.locked) {
    opts.log('Сверка Pipedrive пропущена: идёт загрузка, опрос или другая сверка')
    return skipped('busy')
  }
  return run.value
}

async function reconcile(
  opts: ReconcileOptions,
  projects: ReadonlySet<string>,
): Promise<ReconcileResult> {
  const startedAt = opts.now()
  if (!(await readCursors(opts.db)).has('deal')) {
    opts.log('Сверка Pipedrive пропущена: первичной загрузки не было (pipedrive-sync load)')
    return skipped('no-load')
  }
  await stopOnWrongRoutes(opts)
  return withReconcileFiles(opts, (files) => reconcileFiles(opts, projects, files, startedAt))
}

async function reconcileFiles(
  opts: ReconcileOptions,
  projects: ReadonlySet<string>,
  files: ReconcileFiles,
  startedAt: Date,
): Promise<ReconcileResult> {
  // Пользователи, справочники и описания полей — свежие, в контексте (prepareContext); сверка
  // пишет поля по полным спискам.
  const { db, client, now, log } = opts
  // Список пропавших лидов прошлой сверки забирается и стирается до чтения Pipedrive: сверка,
  // оборвавшаяся до своей проверки лидов, не оставляет следующей устаревший список.
  const before = await takeState(db)
  const { ctx } = await prepareContext({ db, client, now, log }, projects, files.lists)
  ctx.complete = true
  const failed: RecordFailure[] = []
  for (const def of ENTITIES) {
    if (def.name === 'user' || def.name === 'dictionary' || def.name === 'field') continue
    for (const list of def.lists) await files.lists.fetch(list, def, opts.client, ctx)
    if (def.name !== 'organization' && def.name !== 'contact' && def.name !== 'deal') continue
    if (def.name !== 'organization') {
      ctx.complete = (await completeList(opts, ctx, def, def.name, files)) && ctx.complete
    }
    await confirmReturned(opts, ctx, def, def.name, failed)
  }

  // До контактов: по участникам решается, в каких проектах нужны их копии.
  const stale = await staleParticipants(opts, ctx)
  await files.lists.extend(
    'deal_participants',
    await fetchDealParticipants(opts, ctx, stale, failed),
  )
  // Указатель — один на всю сверку: дальше списки отпускаются, а перечитывание записи подставляет вместо
  // списка её одну, и построенный заново он не увидел бы остальных сделок.
  const index = await ctx.index()
  ctx.index = async () => index

  const entities: ReconcileEntity[] = []
  entities.push(report('user', (await ctx.users()).result, (await ctx.list('users')).length))
  entities.push(report('dictionary', await entityDef('dictionary').write(ctx)))
  entities.push(report('field', await entityDef('field').write(ctx)))
  const currencies = await fillNewCurrencies(opts, ctx, before.currencies)

  // Лиды, которых нет ни в активных, ни в архивных две сверки подряд (удалены, в том числе
  // превращены в сделку), — в корзину до записи сделок: сделка из превращённого лида пишется этой
  // же сверкой, и рядом с ней не остаётся открытой сделки-лида.
  const listedLeads = new Set<string>()
  for (const list of ['leads', 'archived_leads'] as const) {
    for await (const raw of ctx.items(list)) {
      listedLeads.add(String((raw as { id?: unknown } | null)?.id))
    }
  }
  const leads = await trashGoneLeads(opts, ctx.projects, listedLeads, before.missingLeads)
  await saveMissingLeads(opts.db, leads.missing)

  /** Проект живой копии сделки по id Pipedrive (для задач и заметок). */
  const dealProjects = new Map<number, string>()
  let pipelines: PipelineRow[] | null = null
  for (const [i, def] of ENTITIES.entries()) {
    if (def.name === 'deal_product') {
      // Товары — по всем сделкам: удаление строки и незаписанная строка догоняются.
      const deals = await ctx.count('deals')
      entities.push(report('deal_product', await def.write(ctx), deals))
      // Итог по воронкам — после записи всех сделок (и сделок-лидов) с товарами.
      pipelines = await pipelineRows(ctx)
    } else if (def.name === 'deal_participant') {
      const asked = await ctx.count('deal_participants')
      entities.push(report('deal_participant', await def.write(ctx), asked))
    } else if (def.name === 'lead') {
      // Лиды — все (запись по версии): лид, ждавший контакт (PENDING_LINK; досвязывание
      // загрузки лиды не повторяет — id лида uuid), дописывается.
      const records = (await ctx.count('leads')) + (await ctx.count('archived_leads'))
      const entry = report('lead', await def.write(ctx), records)
      entry.gone.trashed = leads.trashed
      entities.push(entry)
    } else if (isRefreshEntity(def.name) && def.cursorList !== null) {
      const list = def.cursorList
      entities.push(await compare(opts, ctx, def, def.name, list, dealProjects, failed, files))
    }
    // Списки, которые следующим шагам не нужны, — отпустить; воронки и этапы — до итога.
    const keep = new Set(ENTITIES.slice(i + 1).flatMap((later) => later.needs))
    if (pipelines === null) for (const list of ['stages', 'deals'] as const) keep.add(list)
    ctx.releaseExcept(keep)
    await files.dropExcept(keep)
  }

  const rows = pipelines ?? (await pipelineRows(ctx))
  await saveReport(opts.db, startedAt, entities, rows, leads.missing, failed, currencies)
  logUnwritten(opts.log, 'Сверка Pipedrive', entities, failed, '')
  return { status: 'done', entities, pipelines: rows, failed }
}

/**
 * Проект → id Pipedrive записей `entity` с живой копией в нём, по возрастанию: в этом порядке
 * пропавшие читаются по id. Только номера, одним значением: повторная загрузка сверяет так 220 тысяч
 * сделок в пределе кучи LOAD_HEAP_MB (cli/load-heap.ts).
 */
async function liveIds(
  db: Kysely<Database>,
  entity: RefreshEntity,
): Promise<ReadonlyMap<string, readonly number[]>> {
  const live = new Map<string, readonly number[]>()
  for (const projectId of await projectIds(db)) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ ids: number[] | null }>`
        select json_agg(l.external_id::bigint order by l.external_id::bigint) as ids
        from external_link l join ${sql.table(entity)} t on t.id::text = l.entity_id
        where l.entity_type = ${entity} and l.source = ${PIPEDRIVE_SOURCE}
          and l.external_id ~ '^[0-9]{1,15}$' and t.deleted_at is null
      `.execute(trx),
    )
    const ids = rows[0]?.ids
    if (ids) live.set(projectId, ids)
  }
  return live
}

/**
 * Записи с живой копией (`live`, liveIds), которых нет среди записей Pipedrive `listed`. Их подозрительно
 * много — удалять нельзя, пока это не подтвердил человек (`confirmed`, ReconcileOptions.confirmDeletions).
 */
async function goneIds(
  db: Kysely<Database>,
  entity: RefreshEntity,
  live: ReadonlyMap<string, readonly number[]>,
  listed: { has(id: number): boolean },
  confirmed = false,
): Promise<{ gone: number[]; suspicious: boolean; live: number }> {
  const all = new Set<number>()
  const gone = new Set<number>()
  for (const [projectId, ids] of live) {
    for (const id of ids) all.add(id)
    const absent = ids.filter((id) => !listed.has(id))
    if (absent.length === 0) continue
    // Ссылка проигравшей объединения ведёт на копию победителя (mergeLinked) — это копия записи из
    // списка, не исчезнувшая.
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ id: string; other: string }>`
        select l.external_id as id, o.external_id as other
        from external_link l join external_link o on o.project_id = l.project_id
          and o.entity_type = l.entity_type and o.source = l.source and o.entity_id = l.entity_id
          and o.external_id <> l.external_id
        where l.entity_type = ${entity} and l.source = ${PIPEDRIVE_SOURCE}
          and l.external_id = any(${absent.map(String)}::text[])
      `.execute(trx),
    )
    const merged = new Set<number>()
    for (const row of rows) if (listed.has(Number(row.other))) merged.add(Number(row.id))
    for (const id of absent) if (!merged.has(id)) gone.add(id)
  }
  const many = gone.size > SUSPICIOUS_GONE && gone.size > all.size / 5
  return { gone: [...gone], suspicious: many && !confirmed, live: all.size }
}

/** Запись `id` есть в Pipedrive: ответ `raw` по id — она сама, не удалённая и не слитая. */
const alive = (raw: unknown, id: number) =>
  recordId(raw) === id &&
  (raw as { is_deleted?: unknown }).is_deleted !== true &&
  idField(raw, 'merged_to_id') === null

/** Чем unlistedRecords читает список и записи по id. */
export interface UnlistedReads {
  /** id записей списка. Не спрашивается, когда проверять в CRM нечего: в пустой базе — ни разу. */
  listed(): Promise<{ has(id: number): boolean }>
  /** Запись по id. */
  read(id: number): Promise<unknown>
  /** Дописывает в список найденные записи. */
  keep(found: unknown[]): Promise<void>
  /** Сколько найденных держать в памяти между `keep`; не задано — все. */
  step?: number
  /** Pipedrive не отвечает, а проход идёт дальше: список останется неполным. */
  survives?(error: unknown): boolean
}

/**
 * Записи с живой копией и сделки с открытой проблемой, которых Pipedrive не отдал в списке, а по id отдаёт
 * (`keep`): сделку, которую вернули из архива между чтениями двух её списков, нет ни в одном. `complete` —
 * полон ли список вместе с ними: нет, если таких подозрительно много или Pipedrive замолчал. Неполный —
 * проблема INCOMPLETE_LIST, полный её снимает. `unread` — записи, по которым Pipedrive отказал: остальных они
 * не держат, их место берётся из CRM (unreadPlaces, contacts.ts). Правило одно у загрузки и сверки.
 */
export async function unlistedRecords(
  opts: Pick<ReconcileOptions, 'db' | 'log' | 'confirmDeletions'>,
  entity: 'contact' | 'deal',
  { step = Number.POSITIVE_INFINITY, ...reads }: UnlistedReads,
): Promise<{ complete: boolean; unread: number[] }> {
  const def = entityDef(entity)
  const list = def.cursorList as ArchiveList
  const issue = { entity: LIST_ENTITY, pipedriveId: list, projectId: null, code: INCOMPLETE_LIST }
  const copies = await liveIds(opts.db, entity)
  const issues =
    entity === 'deal'
      ? await dealIssueIds(opts.db, await openIssueIds(opts.db, def))
      : new Set<number>()
  const listed = issues.size + copies.size > 0 ? await reads.listed() : new Set<number>()
  const { gone, suspicious, live } = await goneIds(
    opts.db,
    entity,
    copies,
    listed,
    opts.confirmDeletions,
  )
  const unread: RecordFailure[] = []
  const check = async () => {
    let found: unknown[] = []
    for (const id of new Set([...gone, ...issues])) {
      if (listed.has(id)) continue
      const raw = await oneRecord(unread, entity, id, () => reads.read(id))
      if (alive(raw, id)) found.push(raw)
      if (found.length < step) continue
      await reads.keep(found)
      found = []
    }
    if (found.length > 0) await reads.keep(found)
  }
  let complete = !suspicious
  if (!suspicious) {
    try {
      await check()
    } catch (error) {
      if (!reads.survives?.(error)) throw error
      opts.log(`Чтение по id прервано: ${(error as Error).message}`)
      complete = false
    }
  }
  logUnwritten(opts.log, `Список ${list} Pipedrive`, [], unread, '; копии остаются на местах')
  if (complete) await resolveIssue(opts.db, issue)
  else {
    opts.log(
      `Список ${list} Pipedrive неполный: живых копий без записи в нём — ${gone.length} из ${live}. Ничего не удаляется, новые записи без видимых сделок ждут. Удалили в Pipedrive — подтвердите: ${CONFIRM_DELETIONS}`,
    )
    await mergeState(opts.db, LIST_ENTITY, { [list]: gone.length })
    await raiseIssue(opts.db, { ...issue, blocking: false })
  }
  return { complete, unread: unread.map((failure) => failure.id) }
}

/**
 * Дописывает в список `entity` записи, которых в нём не было (unlistedRecords). Полон ли теперь список: нет —
 * тогда, где быть записям, решают сделки CRM. Ответы об удалённых и слитых остаются в `files`: удаление той
 * же ночью (compare) второй раз их не спрашивает.
 */
async function completeList(
  opts: ReconcileOptions,
  ctx: LoadContext,
  def: EntityDef,
  entity: 'contact' | 'deal',
  files: ReconcileFiles,
): Promise<boolean> {
  const list = def.cursorList as ArchiveList
  const { complete, unread } = await unlistedRecords(opts, entity, {
    listed: async () => {
      const ids = new Set<number | null>()
      for await (const raw of ctx.brief(list)) ids.add(recordId(raw))
      return ids
    },
    read: async (id) => {
      const answer = (await fetchRecord(opts.client, entity, id)) ?? null
      if (!alive(answer, id)) await files.keepAnswer(entity, id, answer)
      return answer
    },
    keep: async (found) => {
      for (const raw of found) ctx.confirmed[entity].add(recordId(raw) ?? 0)
      await files.lists.extend(list, found)
      ctx.changed(list)
    },
    step: ANSWERS_STEP,
  })
  for (const id of unread) ctx.unread[entity].add(id)
  return complete
}

/**
 * Копия сделки `raw` в проекте маршрута её воронки: там её пишут и возвращают; null — там копии нет,
 * undefined — у воронки нет маршрута, и сделку не пишут нигде.
 */
function homeCopy(
  routes: ReadonlyMap<number, string>,
  raw: unknown,
  copies: readonly Copy[],
): Copy | null | undefined {
  const project = routes.get(idField(raw, 'pipeline_id') ?? 0)
  if (project === undefined) return undefined
  return copies.find((c) => c.projectId === project) ?? null
}

/**
 * Записи списка `entity`, чью копию синхронизация убрала в корзину с более новым временем: в Pipedrive их
 * удалили и восстановили с прежним. Список мог опоздать, поэтому решает чтение по id: жива — её ответ
 * встаёт в список и вернёт копию (comesBack). Сделка — только без живой копии нигде. Копию в проекте её
 * маршрута удалил человек или маршрута у воронки нет — не вернётся и не спрашивается.
 *
 * Предела за ночь нет: запрос стоит только восстановленная запись, и один раз — вернувшись, копия живёт с
 * её временем.
 */
async function confirmReturned(
  opts: SyncOptions,
  ctx: LoadContext,
  def: EntityDef,
  entity: CopyEntity,
  failed: RecordFailure[],
): Promise<void> {
  const list = def.cursorList as ArchiveList
  const routes = await ctx.routes()
  const waits = (raw: unknown, copies: readonly Copy[]) => {
    const time = updateTime(raw)
    const found = copies.filter((c) => ctx.projects.has(c.projectId))
    if (time === null) return false
    if (entity === 'deal') {
      const home = homeCopy(routes, raw, found)
      if (home === undefined || home?.trashedBySync === false) return false
      if (found.some((c) => c.live)) return false
    }
    return found.some((c) => c.trashedBySync && c.updatedAt !== null && isNewer(c.updatedAt, time))
  }
  const answers = new Map<number, unknown>()
  for await (const part of inParts(ctx.brief(list), COPIES_STEP)) {
    const copies = await crmCopies(opts.db, entity, part)
    for (const raw of part) {
      const id = recordId(raw)
      if (id === null || ctx.confirmed[entity].has(id)) continue
      if (!waits(raw, copies.get(id) ?? [])) continue
      const answer = await oneRecord(failed, entity, id, () => fetchRecord(opts.client, entity, id))
      if (!alive(answer, id)) continue
      answers.set(id, answer)
      ctx.confirmed[entity].add(id)
    }
  }
  if (answers.size > 0) ctx.replaceRecords(list, answers)
}

/**
 * Сделки, чьих участников перечитать: спрашивать всех — до 2,2 млн единиц лимита за ночь.
 * Обязательно — с открытой проблемой участников, без копии, с версией Pipedrive новее самой новой копии
 * и сделки, которые эта сверка вернёт из корзины.
 * Копия новее Pipedrive — её правил человек; копия в корзине — тоже копия: ни та, ни другая не повод
 * спрашивать каждую ночь. Ещё не больше PARTICIPANTS_SAMPLE сделок, где у живой копии другое число
 * участников: Pipedrive мог поменять их, не тронув время сделки. Участника, которого добавили или убрали
 * в CRM, число не прощает никогда, поэтому берутся случайные: иначе каждую ночь спрашивались бы одни и те же.
 * Возвращаются сделки только с полями, по которым спрашивают участников (askFields).
 */
async function staleParticipants(opts: SyncOptions, ctx: LoadContext): Promise<unknown[]> {
  const issues = await openIssueIds(opts.db, entityDef(PARTICIPANT_ENTITY))
  const routes = await ctx.routes()
  const stale: unknown[] = []
  const differing: unknown[] = []
  for await (const part of inParts(ctx.latest('deals'), COPIES_STEP)) {
    const copies = await crmCopies(opts.db, 'deal', part)
    const counts = await participantCounts(opts.db, ctx.projects, copies)
    for (const raw of part) {
      const id = recordId(raw)
      if (id === null) continue
      const found = copies.get(id) ?? []
      // Ссылка могла пережить запись (очистка корзины): копии нет — нет и времени.
      const times = found.flatMap((c) => (c.updatedAt ? [c.updatedAt.getTime()] : []))
      const time = updateTime(raw)
      const changed = time !== null && isNewer(time, new Date(Math.max(...times)))
      const live = found.filter((c) => c.live)
      // Вернётся копия в проекте маршрута — в прежнем её убрал перенос сделки. Там копии нет и живой нет
      // нигде — сделка из прежнего проекта, если её подтвердило чтение по id.
      const home = homeCopy(routes, raw, found)
      const left = live.length === 0 && ctx.confirmed.deal.has(id) ? found : []
      const back = home ?? left.find((c) => c.trashedBySync)
      const returns =
        time !== null &&
        back?.updatedAt != null &&
        comesBack(
          { fresh: ctx.fresh, confirmed: ctx.confirmed.deal },
          { trashed_by_sync: back.trashedBySync, updated_at: back.updatedAt },
          id,
          time,
        )
      if (issues.has(id) || times.length === 0 || changed || returns) {
        stale.push(askFields(raw))
        continue
      }
      const { participants_count: count, person_id: person } = raw as Record<string, unknown>
      if (typeof count !== 'number') continue
      const others = Math.max(0, count - (person ? 1 : 0))
      if (live.some((c) => (counts.get(c.entityId) ?? 0) !== others)) differing.push(askFields(raw))
    }
  }
  // Случайные PARTICIPANTS_SAMPLE — перестановкой с конца (Фишер — Йетс).
  for (let left = PARTICIPANTS_SAMPLE; left > 0 && differing.length > 0; left--) {
    const at = Math.floor(Math.random() * differing.length)
    stale.push(...differing.splice(at, 1))
  }
  return stale
}

/** Сколько участников у сделок `copies` в проектах `projects`: id сделки CRM → число; нет — нет и ключа. */
async function participantCounts(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  copies: ReadonlyMap<number, readonly Copy[]>,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  const live = [...copies.values()].flat().filter((c) => c.live)
  for (const projectId of projects) {
    const ids = live.flatMap((c) => (c.projectId === projectId ? [c.entityId] : []))
    if (ids.length === 0) continue
    const rows = await withProject(db, projectId, (trx) =>
      trx
        .selectFrom('deal_participant')
        .select(['deal_id', (eb) => eb.fn.countAll<number>().as('n')])
        .where('deal_id', 'in', ids)
        .groupBy('deal_id')
        .execute(),
    )
    for (const row of rows) counts.set(row.deal_id, Number(row.n))
  }
  return counts
}

/**
 * Сверка записей сущности `entity` по копиям CRM: записать заново те, что требуют (needsWrite),
 * и перечитать по id живые копии, которых нет в полном списке Pipedrive.
 */
async function compare(
  opts: ReconcileOptions,
  ctx: LoadContext,
  def: EntityDef,
  entity: RefreshEntity,
  list: ArchiveList,
  dealProjects: Map<number, string>,
  failed: RecordFailure[],
  files: ReconcileFiles,
): Promise<ReconcileEntity> {
  if (entity === 'deal') {
    for (const [projectId, ids] of await liveIds(opts.db, entity)) {
      for (const id of ids) if (!dealProjects.has(id)) dealProjects.set(id, projectId)
    }
  }
  const issues = await openIssueIds(opts.db, def)
  const owners = await ownerProjects(ctx, entity)
  const participating = await missingProjects(ctx, entity)
  const priorities = taskPriorities(entity === 'task' ? await ctx.list('activity_fields') : [])
  /** Номер важности, который ждал справочника, теперь понятен: запись её исправит. */
  const understood = (c: Copy) =>
    c.live &&
    ctx.projects.has(c.projectId) &&
    settledPriority(priorities, c.priorityLeft, c.priority) !== undefined
  /** Контакт или организация вернулись не во всех проектах: в одном запись не прошла. */
  const partly = (found: Copy[]) =>
    (entity === 'contact' || entity === 'organization') &&
    found.some((c) => c.trashedBySync && ctx.projects.has(c.projectId))
  /** id всего списка. */
  const listed = new Set<number>()
  const toWrite = new Set<number>()
  for await (const part of inParts(ctx.brief(list), COPIES_STEP)) {
    const copies = await crmCopies(opts.db, entity, part)
    const returned = await returnedContact(ctx, entity, part, copies)
    for (const raw of part) {
      const id = recordId(raw)
      if (id === null) continue
      listed.add(id)
      const found = copies.get(id) ?? []
      // Запись пришла в списке дважды (открытые и архив сделок) — решает последняя.
      toWrite.delete(id)
      if (
        found.some(understood) ||
        participating(id, found) ||
        partly(found) ||
        returned(raw, found) ||
        needsWrite(entity, raw, found, issues.has(id), dealProjects, owners(id, found))
      ) {
        toWrite.add(id)
      }
    }
  }
  const records = await ctx.count(list)
  const entry = report(
    def.name,
    toWrite.size > 0 ? await def.write(ctx, toWrite) : emptyResult(),
    records,
  )
  entry.rewritten = toWrite.size
  // Отложенной до полного списка (raiseWaiting) записи в списке нет: её удалили, ждать нечего. Появится —
  // запишется как новая.
  if (ctx.complete && (entity === 'contact' || entity === 'organization')) {
    for (const id of await waitingParties(opts.db, entity)) {
      if (!listed.has(id)) await resolveWaiting(opts.db, entity, id)
    }
  }
  // История сделок (тикет 19): сделка, записанная заново после своего прохода, — на повтор.
  if (entity === 'deal') await queueDealHistory(opts.db, toWrite, opts.log)

  // Живые копии, которых нет в полном списке: перечитать по id.
  const { gone, suspicious, live } = await goneIds(
    opts.db,
    entity,
    await liveIds(opts.db, entity),
    listed,
    opts.confirmDeletions,
  )
  if (suspicious) {
    opts.log(
      `Сверка Pipedrive: ${def.name} — ${gone.length} живых копий нет в списке Pipedrive (из ${live}); удаление пропущено, проверьте список. Удалили в Pipedrive — подтвердите: ${CONFIRM_DELETIONS}`,
    )
    return entry
  }
  const refresh = async (id: number) => {
    const known =
      entity === 'contact' || entity === 'deal' ? await files.answer(entity, id) : undefined
    return oneRecord(failed, entity, id, () => refreshRecord(opts, ctx, entity, id, known))
  }
  for (const id of gone) {
    const outcome = await refresh(id)
    if (outcome !== null) entry.gone[outcome] += 1
  }
  // Сделка с открытой проблемой, которой нет ни в списке, ни среди живых копий (в CRM её так и не
  // записали или убрали в корзину): удалённую и слитую перечитывание узнаёт и закрывает её проблемы.
  const waiting = new Set(entity === 'deal' ? await dealIssueIds(opts.db, issues) : [])
  for (const id of gone) waiting.delete(id)
  for (const id of waiting) if (listed.has(id)) waiting.delete(id)
  for (const id of waiting) await refresh(id)
  // Перечитывание заменило список сущности одной записью (у сделки — и списки товаров и участников):
  // следующим шагам нужен полный.
  if (gone.length + waiting.size > 0) {
    ctx.restoreList(list)
    if (entity === 'deal') {
      ctx.restoreList('deal_products')
      ctx.restoreList('deal_participants')
    }
  }
  return entry
}

/**
 * Проекты, где запись контакта или организации ставит владельца копии (право на участие,
 * contacts.ts): проекты маршрутов её сделок по полному указателю, а у контакта без сделок с
 * единственной копией в проекте по умолчанию — он (долг тикета 09). В остальных проектах копия
 * без владельца — норма, перезапись её не меняет.
 */
async function ownerProjects(
  ctx: LoadContext,
  entity: RefreshEntity,
): Promise<(id: number, copies: Copy[]) => ReadonlySet<string>> {
  if (entity !== 'contact' && entity !== 'organization') return () => new Set()
  const index = await ctx.index()
  const routes = await ctx.routes()
  const defaultProject = await ctx.defaultProject()
  return (id, copies) => {
    const projects = ownDealProjects(entity, id, index, routes)
    if (
      entity === 'contact' &&
      projects.size === 0 &&
      copies.length === 1 &&
      copies[0]?.projectId === defaultProject
    ) {
      projects.add(defaultProject)
    }
    return projects
  }
}

/**
 * Нет ли у контакта или организации копии там, где она нужна: в проекте своих сделок (у организации — и её
 * персон, как projectTargets), сделки с таким участником (по перечитанным сделкам) или лида
 * (neededProjects). Она нужна, даже если версия записи не менялась: сделка в новом для клиента проекте
 * иначе ждала бы его копию (PENDING_LINK), пока клиента не поправят в Pipedrive.
 */
async function missingProjects(
  ctx: LoadContext,
  entity: RefreshEntity,
): Promise<(id: number, copies: Copy[]) => boolean> {
  if (entity !== 'contact' && entity !== 'organization') return () => false
  const index = await ctx.index()
  const routes = await ctx.routes()
  const fallback = await ctx.defaultProject()
  const idle = new Set<number>()
  for (const persons of entity === 'organization' ? index.organizationPersons.values() : []) {
    for (const id of persons) {
      if (ownDealProjects('contact', id, index, routes).size === 0) idle.add(id)
    }
  }
  // По неполному указателю «персона без сделок» не знаем (projectTargets): проекта она не даёт.
  const away = index.complete ? await copiedElsewhere(ctx.db, [...idle], fallback) : idle
  return (id, copies) =>
    [
      ...placesOf(indexPlaces(entity, id, index, routes), fallback, away),
      ...neededProjects(entity, id, index, routes, fallback),
    ].some((project) => ctx.projects.has(project) && !copies.some((c) => c.projectId === project))
}

/**
 * Перевести ли заметку с организации на контакт: пока он лежал в корзине, её туда увела сверка
 * (attachedTrashed), а контакт с тех пор вернулся. `records` — заметки Pipedrive, `copies` — их копии.
 */
async function returnedContact(
  ctx: LoadContext,
  entity: RefreshEntity,
  records: readonly unknown[],
  copies: ReadonlyMap<number, Copy[]>,
): Promise<(raw: unknown, copies: Copy[]) => boolean> {
  if (entity !== 'note') return () => false
  const contactOf = (raw: unknown, found: Copy[]) => {
    const { deal_id: deal, lead_id: lead } = raw as { deal_id?: unknown; lead_id?: unknown }
    if (deal || lead || !found.some((c) => c.live && c.onOrganization)) return null
    return idField(raw, 'person_id')
  }
  const people = records.flatMap((raw) => {
    const id = contactOf(raw, copies.get(recordId(raw) ?? 0) ?? [])
    return id === null ? [] : [{ id }]
  })
  const contacts = await crmCopies(ctx.db, 'contact', people)
  return (raw, found) => {
    const contact = contactOf(raw, found)
    if (contact === null) return false
    return (contacts.get(contact) ?? []).some((c) => c.live && ctx.projects.has(c.projectId))
  }
}

/**
 * Лиды, удалённые в Pipedrive: живые копии лидов (ссылка `lead`) в проектах зеркала `projects`,
 * которых нет в полных списках `present` (id активных и архивных) ни в этой, ни в прошлой сверке
 * (`before` — `leadsMissing` прошлой сверки, takeState), — в корзину (leads.ts,
 * trashLinked). Пропавший один раз только запоминается (`missing` — saveMissingLeads): неполный
 * список Pipedrive за одну ночь лид в корзину не уводит, а вернувшийся в список лид его копию из
 * корзины возвращает (writeLead).
 */
async function trashGoneLeads(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
  present: ReadonlySet<string>,
  before: ReadonlySet<string>,
): Promise<{ trashed: number; missing: string[] }> {
  const missing = new Set<string>()
  for (const projectId of projects) {
    const rows = await withProject(opts.db, projectId, (trx) =>
      trx
        .selectFrom('external_link')
        .innerJoin('deal', (join) =>
          join.on(sql`deal.id::text`, '=', sql.ref('external_link.entity_id')),
        )
        .select('external_link.external_id')
        .where('external_link.entity_type', '=', 'lead')
        .where('external_link.source', '=', PIPEDRIVE_SOURCE)
        .where('deal.deleted_at', 'is', null)
        .execute(),
    )
    for (const r of rows) if (!present.has(r.external_id)) missing.add(r.external_id)
  }
  if (missing.size > SUSPICIOUS_GONE && missing.size > present.size / 5) {
    opts.log(
      `Сверка Pipedrive: lead — ${missing.size} живых копий нет в списке Pipedrive; удаление пропущено, проверьте список`,
    )
    return { trashed: 0, missing: [] }
  }
  // shortcut: лид не перечитывается по id, как остальные записи, — клиент Pipedrive не пускает
  // путь с uuid (`/v1/leads/<uuid>`, SAFE_PATH в pipedrive-filters/client.ts); удаление — по
  // отсутствию в обоих полных списках две сверки подряд под тем же порогом подозрительно
  // большого числа. when приёмнику вебхука (эпик запуска) понадобится перечитывать лид по id —
  // разрешить «-» в пути клиента и проверять здесь так же по id.
  let trashed = 0
  for (const id of missing) {
    if (!before.has(id)) continue
    if ((await trashLead(opts.db, id, null, projects)).length > 0) trashed += 1
  }
  return { trashed, missing: [...missing] }
}

/** Что прошлая сверка оставила следующей в строке `reconcile`. */
interface PreviousState {
  /** Лиды, которых не было в списках Pipedrive (`leadsMissing`). */
  missingLeads: ReadonlySet<string>
  /** Проект → состояние его ждущих денег (`currencies`, fillNewCurrencies). */
  currencies: Record<string, unknown>
}

/**
 * Читает состояние прошлой сверки и стирает `leadsMissing`: список доверяется только сверке, дошедшей до
 * проверки лидов сразу после той, что его записала (saveMissingLeads).
 */
async function takeState(db: Kysely<Database>): Promise<PreviousState> {
  const row = await db
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', RECONCILE_STATE_ENTITY)
    .executeTakeFirst()
  const value = row?.backfill_state?.leadsMissing
  const currencies = (row?.backfill_state?.currencies ?? {}) as Record<string, unknown>
  await sql`
    update pipedrive_cursor set backfill_state = backfill_state - 'leadsMissing'
    where entity = ${RECONCILE_STATE_ENTITY}
  `.execute(db)
  const missingLeads = Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []
  return { missingLeads: new Set(missingLeads), currencies }
}

/** Запомнить лиды, которых нет в списках Pipedrive (`leadsMissing`), сразу после проверки. */
const saveMissingLeads = (db: Kysely<Database>, missing: string[]) =>
  mergeState(db, RECONCILE_STATE_ENTITY, { leadsMissing: missing })

/** Дописывает `patch` в состояние строки `entity` pipedrive_cursor; строки нет — заводит. */
async function mergeState(db: Kysely<Database>, entity: string, patch: Record<string, unknown>) {
  await sql`
    insert into pipedrive_cursor (entity, backfill_state)
    values (${entity}, ${JSON.stringify(patch)}::jsonb)
    on conflict (entity) do update set backfill_state =
      coalesce(pipedrive_cursor.backfill_state, '{}'::jsonb) || excluded.backfill_state
  `.execute(db)
}

/**
 * Дописывает деньги своих полей в проектах, где с прошлой сверки что-то изменилось (`before` — её
 * состояния, waitingMoneyState). Возвращает нынешние состояния; прошлого нет — проект просматривается.
 * Сбой в одном проекте остальных не держит: он в журнале, а состояние проекта не запоминается, и следующая
 * сверка повторит. Сверка оборвалась — не запомнены все.
 */
async function fillNewCurrencies(
  { db, log }: ReconcileOptions,
  ctx: LoadContext,
  before: Record<string, unknown>,
): Promise<Record<string, string>> {
  const fields = new Map<FieldEntity, ReadonlyMap<string, PdField>>()
  for (const entity of ['deal', 'contact', 'organization'] as const) {
    fields.set(entity, await ctx.fields(entity))
  }
  const now: Record<string, string> = {}
  for (const projectId of [...ctx.projects].sort()) {
    try {
      const state = await waitingMoneyState(db, projectId, fields)
      if (before[projectId] !== state) {
        for (const [entity, own] of fields) await fillAddedCurrencies(db, projectId, entity, own)
      }
      now[projectId] = state
    } catch (error) {
      log(
        `Сверка Pipedrive: деньги своих полей проекта ${projectId} не дописаны, повторит следующая сверка: ${(error as Error).message}`,
      )
    }
  }
  return now
}

/** Записать ли запись Pipedrive `raw` заново (см. заголовок модуля). */
function needsWrite(
  entity: RefreshEntity,
  raw: unknown,
  copies: Copy[],
  hasIssue: boolean,
  dealProjects: ReadonlyMap<number, string>,
  ownerProjects: ReadonlySet<string>,
): boolean {
  if (hasIssue) return true
  const live = copies.filter((c) => c.live)
  if (live.length === 0) return true
  const record = raw as { owner_id?: unknown; deal_id?: unknown; due_date?: unknown }
  const time = updateTime(raw)
  // Задачу или заметку правили в CRM: пока её сделка жива в том же проекте, писать нечего. Без этой строки
  // правленая навсегда новее Pipedrive, и каждая стоила бы записи каждую ночь (тикет 41).
  const [only, ...more] = live
  if (
    (entity === 'task' || entity === 'note') &&
    only?.updatedAt &&
    more.length === 0 &&
    time !== null &&
    isNewer(only.updatedAt, time) &&
    !only.attachedTrashed
  ) {
    return false
  }
  if (time && live.some((c) => c.updatedAt === null || !sameTime(time, c.updatedAt))) return true
  if (
    (entity === 'contact' || entity === 'organization') &&
    typeof record.owner_id === 'number' &&
    record.owner_id > 0 &&
    live.some((c) => c.ownerMissing && ownerProjects.has(c.projectId))
  ) {
    return true
  }
  if (live.some((c) => c.attachedTrashed)) return true
  const due = typeof record.due_date === 'string' ? calendarDate(record.due_date) : null
  if (due === null && live.some((c) => c.dated)) return true
  if (entity === 'task' || entity === 'note') {
    const dealProject =
      typeof record.deal_id === 'number' ? dealProjects.get(record.deal_id) : undefined
    if (dealProject !== undefined && live.some((c) => c.projectId !== dealProject)) return true
  }
  return false
}

/** Признаки копии, свои у таблицы сущности. */
function copyColumns(entity: RefreshEntity): {
  owner: RawBuilder<boolean>
  attached: RawBuilder<boolean>
} {
  const trashed = (table: 'deal' | 'contact' | 'organization', column: string) =>
    sql<boolean>`exists (
      select 1 from ${sql.table(table)} r
      where r.id = ${sql.ref(`t.${column}`)} and r.deleted_at is not null
    )`
  switch (entity) {
    case 'organization':
    case 'contact':
      return { owner: sql<boolean>`t.owner_id is null`, attached: sql<boolean>`false` }
    case 'deal':
      // Сделка на контакте в корзине: объединение персон до тикета crm-deals/17 её не перенесло —
      // запись той же версии ставит контакт-победителя (deals.ts, onTrashedContact).
      return { owner: sql<boolean>`false`, attached: trashed('contact', 'primary_contact_id') }
    case 'task':
      return {
        owner: sql<boolean>`false`,
        attached: sql<boolean>`(${trashed('deal', 'deal_id')} or ${trashed('organization', 'organization_id')})`,
      }
    case 'note':
      return {
        owner: sql<boolean>`false`,
        attached: sql<boolean>`(${trashed('deal', 'deal_id')} or ${trashed('contact', 'contact_id')} or ${trashed('organization', 'organization_id')})`,
      }
  }
}

/**
 * Копии записей `raws` сущности `entity` во всех проектах: id Pipedrive → копии. Ссылка без строки
 * (стёрла очистка корзины) — копия не живая. Строки ищутся готовым списком id: соединение приводит uuid к
 * text и под row-level security в индекс не уходит (тикет 44).
 */
async function crmCopies(
  db: Kysely<Database>,
  entity: RefreshEntity,
  raws: readonly unknown[],
): Promise<Map<number, Copy[]>> {
  const copies = new Map<number, Copy[]>()
  const ids = [...new Set(raws.flatMap((raw) => recordId(raw) ?? []))].map(String)
  if (ids.length === 0) return copies
  const { owner, attached } = copyColumns(entity)
  const left =
    entity === 'task' ? priorityLeft(sql.ref('t.id'), sql.ref('l.external_id')) : sql`null`
  for (const projectId of await projectIds(db)) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{
        external_id: string
        entity_id: string
        exists: boolean
        live: boolean
        updated_at: Date | null
        owner_missing: boolean
        attached_trashed: boolean
        on_organization: boolean
        dated: boolean
        priority: string | null
        priority_left: unknown
        trashed_by_sync: boolean
      }>`
        with l as materialized (
          select external_id, entity_id from external_link
          where entity_type = ${entity} and source = ${PIPEDRIVE_SOURCE}
            and external_id = any(cast(${ids} as text[]))
        )
        select l.external_id, l.entity_id, t.id is not null as exists,
          (t.id is not null and t.deleted_at is null) as live, t.updated_at,
          coalesce(${owner}, false) as owner_missing,
          coalesce(${attached}, false) as attached_trashed,
          ${entity === 'note' ? sql`t.organization_id is not null` : sql`false`} as on_organization,
          ${entity === 'task' ? sql`t.start_date is not null` : sql`false`} as dated,
          ${entity === 'task' ? sql`t.priority` : sql`null`} as priority, ${left} as priority_left,
          ${entity === 'task' || entity === 'note' ? sql`false` : trashedBySync(entity, 't')} as trashed_by_sync
        from l
        left join ${sql.table(entity)} t on t.id::text = l.entity_id
          and t.id = any(array(select entity_id::uuid from l))
      `.execute(trx),
    )
    for (const row of rows) {
      const id = Number(row.external_id)
      const list = copies.get(id) ?? []
      list.push({
        projectId,
        entityId: row.entity_id,
        live: row.live,
        updatedAt: row.updated_at === null ? null : new Date(row.updated_at),
        ownerMissing: row.exists && row.owner_missing,
        attachedTrashed: row.exists && row.attached_trashed,
        onOrganization: row.exists && row.on_organization,
        dated: row.dated,
        priority: row.priority,
        priorityLeft: row.priority_left,
        trashedBySync: row.trashed_by_sync,
      })
      copies.set(id, list)
    }
  }
  return copies
}

/** id Pipedrive сделок с открытой проблемой: своей (`own`), строк товаров или участников. */
async function dealIssueIds(db: Kysely<Database>, own: ReadonlySet<number>): Promise<Set<number>> {
  const lines = await openIssueIds(db, entityDef(DEAL_PRODUCT_ENTITY))
  const participants = await openIssueIds(db, entityDef(PARTICIPANT_ENTITY))
  return new Set([...own, ...lines, ...participants])
}

/**
 * id Pipedrive записей сущности с открытой проблемой — в любом проекте и без проекта; внутри проекта —
 * по возрастанию: в этом порядке сделки читаются по id.
 */
async function openIssueIds(db: Kysely<Database>, def: EntityDef): Promise<Set<number>> {
  const ids = new Set<number>()
  if (def.issueEntity === null) return ids
  const entity = def.issueEntity
  const put = (value: string) => {
    const id = Number(value)
    if (Number.isSafeInteger(id) && id > 0) ids.add(id)
  }
  for (const projectId of await projectIds(db)) {
    const rows = await withProject(db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select('pipedrive_id')
        .where('entity', '=', entity)
        .where('resolved_at', 'is', null)
        .orderBy(sql`length(pipedrive_id)`)
        .orderBy('pipedrive_id')
        .execute(),
    )
    for (const r of rows) put(r.pipedrive_id)
  }
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_account_issues()
    where entity = ${entity} and resolved_at is null
    order by length(pipedrive_id), pipedrive_id
  `.execute(db)
  for (const r of rows) put(r.pipedrive_id)
  return ids
}

/**
 * Итог сверки — строка `reconcile` в `pipedrive_cursor` (`backfill_state`: время, числа по
 * сущностям, сделки по воронкам и этапам, лиды, которых нет в списках, — `leadsMissing`,
 * неудачные записи — `failed`: первые FAILED_IN_REPORT, сущность, id и код, для экрана
 * администратора тикета 21; состояния ждущих денег — `currencies`, fillNewCurrencies), `last_full_at` — у неё и у
 * курсоров сущностей.
 */
async function saveReport(
  db: Kysely<Database>,
  at: Date,
  entities: ReconcileEntity[],
  pipelines: PipelineRow[],
  leadsMissing: string[],
  readFailed: RecordFailure[],
  currencies: Record<string, string>,
): Promise<void> {
  const failed = [
    ...readFailed,
    ...entities.flatMap((e) => e.result.failed.map((f) => ({ entity: e.name, ...f }))),
  ]
  const state = JSON.stringify({
    at: at.toISOString(),
    entities: entities.map((e) => ({
      name: e.name,
      records: e.records,
      rewritten: e.rewritten,
      gone: e.gone,
      outcomes: e.result.outcomes,
      failed: e.result.failed.length,
    })),
    failed: failed.slice(0, FAILED_IN_REPORT),
    failedTotal: failed.length,
    pipelines,
    leadsMissing,
    currencies,
  })
  await db
    .insertInto('pipedrive_cursor')
    .values({ entity: RECONCILE_STATE_ENTITY, last_full_at: at, backfill_state: state })
    .onConflict((oc) =>
      oc.column('entity').doUpdateSet({ last_full_at: at, backfill_state: state }),
    )
    .execute()
  await db
    .updateTable('pipedrive_cursor')
    .set({ last_full_at: at })
    .where('entity', 'in', [...LOAD_ENTITIES])
    .execute()
}
