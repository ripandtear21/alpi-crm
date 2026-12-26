import type { Database } from '@alpi/db'
import type { FieldEntity } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import {
  PipedriveError,
  type PipedriveSyncClient,
  type Query,
  recordKey,
} from '../pipedrive-filters/client.ts'
import type { ArchiveList, ListLookup } from './archive.ts'
import {
  type DealIndex,
  dealIndexer,
  defaultProjectId,
  hasIncompleteList,
  indexPlaces,
  neededProjects,
  type PartyEntity,
  type PartyHomes,
  type PartySyncContext,
  partyHomes,
  placesOf,
  projectTargets,
  raiseWaiting,
  resolveWaiting,
  unreadPlaces,
  upsertContact,
  upsertOrganization,
  waitingParties,
} from './contacts.ts'
import {
  askParticipants,
  type DealParticipants,
  otherPersons,
  participantsAsk,
  participantsOf,
  participantsView,
  readParticipants,
  writeParticipants,
} from './deal-participants.ts'
import {
  DEAL_PRODUCTS_BATCH,
  dealProductPages,
  fetchDealProducts,
  writeDealProducts,
} from './deal-products.ts'
import { dealPages, fetchDeals, upsertDeal } from './deals.ts'
import { fetchDictionaries, syncDictionaries } from './dictionaries.ts'
import {
  type FailedField,
  fetchPdFields,
  filledFieldKeys,
  type PdField,
  syncProjectFields,
} from './fields.ts'
import { recordErrorCode } from './issues.ts'
import { labelFieldList, personLabels, syncLabelDictionary, writeDealLabels } from './labels.ts'
import {
  ARCHIVED_LEADS_PATH,
  fetchLeads,
  LEADS_PATH,
  leadCustomFields,
  upsertLead,
} from './leads.ts'
import type { PipedriveEntityType } from './links.ts'
import { fetchNotes, NOTES_PATH, upsertNote } from './notes.ts'
import { isNewer, pdTime, pipedriveIdSchema } from './pd-schema.ts'
import { purchaseLines } from './purchases.ts'
import { listRoutes, listSkippedPipelines, type PipedriveRoute } from './routes.ts'
import { TASK_FIELDS_PATH, taskPriorities } from './task-priority.ts'
import { fetchTasks, TASKS_PATH, taskTypeIds, upsertTask } from './tasks.ts'
import { fetchUsers, type PipedriveUser, type SyncedUser, upsertUser } from './users.ts'

// Реестр сущностей Pipedrive (тикет crm-pipedrive-sync/15; spec.md, «Запись» — порядок
// зависимостей): пользователи → справочники → поля → организации → контакты → сделки → лиды
// (тикет 17) → товары сделок (с бронью и пакетами из полей, тикет 27) → участники сделок → задачи → заметки. У каждой сущности — списки архива, «полный список» и «изменённые с
// updated_since» (для опроса, тикет 16), запись функциями модулей сущностей и тип ссылки
// external_link. Логику записи модули держат сами (deals.ts, contacts.ts…); реестр только
// собирает им вход: пользователей, описания полей, указатель воронок, типы задач.
//
// - Метки сделок (тикет 24, labels.ts): справочник — варианты системного поля «Мітка», он
//   читается и пишется вместе с описаниями полей (сущность `field`, список `deal_labels`; опрос
//   читает их раз в час); метки на сделке пишутся сразу после записи сделки (сущность `deal`),
//   поэтому их подхватывают загрузка, досвязывание, опрос, перечитывание и сверка.
//
// - Важность задач (тикет 38, task-priority.ts): варианты — в справочнике полей задач, он читается
//   с описаниями полей (сущность `field`, список `activity_fields`), в CRM сам не пишется.
//
// - Запись — только в проекты загрузки (`LoadContext.projects`): копии организации и контакта
//   пишутся в цели projectTargets, пересечённые с ними; сделка воронки, чей маршрут ведёт в
//   другой проект, не пишется («outside»). Задачи и заметки выбирают проект по живым копиям
//   своих сделок, контактов и организаций (tasks.ts, notes.ts) среди всех проектов, поэтому
//   load.ts не начинает загрузку, если маршрут, проект по умолчанию или хоть одна ссылка
//   Pipedrive (external_link) — вне проектов загрузки.
// - Ошибка записи одной записи (данные не той формы, отказ ограничения базы — SQLSTATE 22, 23,
//   отказ триггера о данных записи — recordErrorCode, issues.ts) не останавливает загрузку: запись — в
//   `failed` (id и код, без данных). Любая другая ошибка (соединение, Pipedrive, права)
//   останавливает: следующий запуск продолжит эту сущность с последнего сохранённого места
//   (WriteProgress; тикет 31). Поле, которое база не приняла, пропускается так же (fields.ts; тикет 48).

/** Сущности первичной загрузки в порядке зависимостей. */
export const LOAD_ENTITIES = [
  'user',
  'dictionary',
  'field',
  'organization',
  'contact',
  'deal',
  'lead',
  'deal_product',
  'deal_participant',
  'task',
  'note',
] as const

export type LoadEntity = (typeof LOAD_ENTITIES)[number]

export function isLoadEntity(name: string): name is LoadEntity {
  return (LOAD_ENTITIES as readonly string[]).includes(name)
}

/** Чтение Pipedrive, которое нужно реестру. */
export type LoadClient = Pick<PipedriveSyncClient, 'get' | 'getAll' | 'getAllCursor'> &
  Partial<Pick<PipedriveSyncClient, 'getAllPages'>>

/**
 * Предел страниц списка v1 (`getAll`, по 500) клиента загрузки, опроса и сверки: 5 млн записей —
 * с запасом к оценке исследования (заметок до 0,5 млн), но конечный: Pipedrive, который всё
 * время отвечает «есть ещё», не гоняет обход до дневного лимита.
 */
export const LOAD_MAX_PAGES = 10_000

/** Ответ Pipedrive «записи нет» (404, 410; client.ts: «Pipedrive ответил <код> на …»). */
/**
 * Код ответа Pipedrive из ошибки клиента (`Pipedrive ответил <код> на …`, pipedrive-filters/
 * client.ts); не ошибка ответа (сеть, остановка расхода, база) — null.
 */
export function pipedriveStatus(error: unknown): number | null {
  if (!(error instanceof PipedriveError)) return null
  const status = /^Pipedrive ответил (\d{3}) /.exec(error.message)?.[1]
  return status === undefined ? null : Number(status)
}

/**
 * Pipedrive ответил отказом, который повтор не исправит (4xx, кроме 429): нет доступа, токен или
 * аккаунт уже не действуют. Сбой, лимит и обрыв связи — не он: загрузка остановится и продолжится.
 */
export function refused(error: unknown): boolean {
  const status = pipedriveStatus(error)
  return status !== null && status >= 400 && status < 500 && status !== 429
}

/** Ошибка чтения записи по id — «записи нет в Pipedrive» (удалена). */
export function isNotFound(error: unknown): boolean {
  const status = pipedriveStatus(error)
  return status === 404 || status === 410
}

/** Что стало с записями сущности: число по исходу и записи, которые записать не удалось. */
export interface EntityResult {
  /** Исход записи (`created`, `updated`, `unchanged`, `blocked`…) → число. */
  outcomes: Record<string, number>
  /** id Pipedrive (у лида — uuid) и код ошибки (SQLSTATE или FORMAT) — без данных записи. */
  failed: { id: number | string; code: string }[]
  /** Ошибок прерванной загрузки, чьи id не поместились в её состояние (load.ts, MAX_SAVED_FAILED). */
  unlisted?: number | undefined
}

export const emptyResult = (): EntityResult => ({ outcomes: {}, failed: [] })

function add(result: EntityResult, outcome: string, n = 1): void {
  result.outcomes[outcome] = (result.outcomes[outcome] ?? 0) + n
}

/** Добавляет исходы и ошибки `source` к `target`. */
export function mergeResult(target: EntityResult, source: EntityResult): void {
  for (const [outcome, n] of Object.entries(source.outcomes)) add(target, outcome, n)
  target.failed.push(...source.failed)
  if (source.unlisted) target.unlisted = (target.unlisted ?? 0) + source.unlisted
}

/** Записей между сохранениями места внутри сущности (WriteProgress). */
export const PLACE_STEP = 500

/** Место внутри сущности: первые `done` записей списка из `total` пройдены с итогом `result`. */
export interface WritePlace {
  done: number
  total: number
  result: EntityResult
}

/**
 * Место внутри сущности — только у первичной загрузки (load.ts): оборванная запись продолжает с
 * сохранённого места, а не с начала списка. Каждая запись — своя транзакция, место сохраняется
 * после них, поэтому обогнать записанное оно не может: после обрыва повторяется не больше `step`
 * записей (та же версия — `unchanged`).
 */
export interface WriteProgress {
  /** Место прошлого запуска; null — писать с начала. */
  from: WritePlace | null
  /** Записей между сохранениями места (PLACE_STEP). */
  step: number
  save(place: WritePlace): Promise<void>
}

/**
 * Пишет записи списка `list` частями; с `progress` — с сохранённого места, отмечая новое после
 * каждой. `only` — только эти id Pipedrive (досвязывание). В памяти — одна часть.
 */
async function writeInSteps(
  ctx: LoadContext,
  list: ArchiveList,
  only: ReadonlySet<number> | undefined,
  progress: WriteProgress | undefined,
  write: (part: unknown[], result: EntityResult) => Promise<void>,
): Promise<EntityResult> {
  const result = emptyResult()
  const from = progress?.from
  if (from) mergeResult(result, from.result)
  let done = from?.done ?? 0
  const total = progress ? await ctx.count(list) : 0
  const items = ctx.items(list, done, only)
  for await (const part of inParts(items, progress?.step ?? PLACE_STEP, only)) {
    await write(part, result)
    done += part.length
    await progress?.save({ done, total, result })
  }
  return result
}

/** Записи `items` частями по `size`; `only` — только эти id Pipedrive. */
export async function* inParts(
  items: AsyncIterable<unknown>,
  size: number,
  only?: ReadonlySet<number>,
): AsyncGenerator<unknown[]> {
  let part: unknown[] = []
  for await (const raw of items) {
    if (only && !only.has(recordId(raw) ?? 0)) continue
    part.push(raw)
    if (part.length < size) continue
    yield part
    part = []
  }
  if (part.length > 0) yield part
}

/** Списки со вторым чтением (withReturned): одна запись бывает в них в двух версиях. */
const READ_TWICE: ReadonlySet<ArchiveList> = new Set<ArchiveList>(['deals', 'leads', 'notes'])

/**
 * Списки, которые загрузка и ночная сверка читают записью за записью: по расчёту все вместе — больше 3 ГБ
 * в памяти. Остальные — справочники и описания полей.
 */
export const LONG_LISTS: ReadonlySet<ArchiveList> = new Set<ArchiveList>([
  'organizations',
  'persons',
  'deals',
  'leads',
  'archived_leads',
  'deal_products',
  'deal_participants',
  'activities',
  'notes',
])

/** Архив загрузки или сверки: длинные списки в памяти не держатся (load-archive.ts). */
export interface ListSource {
  /** Список целиком; его нет — null. */
  read(name: ArchiveList): Promise<unknown[] | null>
  /** Записи по одной, без первых `skip`; `only` — остальные можно не отдавать. */
  items(name: ArchiveList, skip: number, only?: ReadonlySet<number>): AsyncIterable<unknown>
  /** Все записи без пользовательских полей, если они хранятся отдельно: читать их в разы быстрее. */
  brief?(name: ArchiveList): AsyncIterable<unknown>
  count(name: ArchiveList): Promise<number>
  /** Указатель строк товаров по id сделки. */
  dealLines(): Promise<ListLookup>
}

/** Вход записи: проекты загрузки, списки архива и общее, посчитанное один раз на запуск. */
export interface LoadContext {
  db: Kysely<Database>
  /** Проекты загрузки: запись — только в них. */
  projects: ReadonlySet<string>
  /**
   * Списки прочитаны из Pipedrive только что (опрос, сверка). У загрузки они из архива: продолженная
   * через день, она вернула бы из корзины сделку, которую за это время удалили.
   */
  fresh: boolean
  /** id записей, которые этот проход прочитал по id: они есть в Pipedrive сейчас (comesBack, trash-links.ts). */
  confirmed: Record<'organization' | 'contact' | 'deal', Set<number>>
  /**
   * Списки сделок и персон — полные: архив загрузки, у сверки — когда она это проверила. Иначе по ним
   * нельзя судить, что у записи нет сделок: указатель помечен неполным.
   */
  complete: boolean
  /** Начало прохода: с него ищутся записи, возвращённые из архива во время чтения (withReturned). */
  startedAt: Date
  /** id записей CRM, которых Pipedrive не отдал ни в списке, ни по id: он отказал (unlistedRecords). */
  unread: Record<'contact' | 'deal', Set<number>>
  /** Список целиком (пустой, если его нет); у загрузки и сверки — только короткий (LONG_LISTS). */
  list(name: ArchiveList): Promise<unknown[]>
  /**
   * Записи списка по одной, без первых `skip`; из архива — в памяти не остаются. `only` — остальные можно
   * не отдавать.
   */
  items(name: ArchiveList, skip?: number, only?: ReadonlySet<number>): AsyncIterable<unknown>
  /** Те же записи для прохода, которому `custom_fields` не нужны: у сверки их в записях нет. */
  brief(name: ArchiveList): AsyncIterable<unknown>
  /**
   * Проверка записи списка: в нём же есть версия новее. Сделку, лид или заметку, которые изменили, пока
   * список читали, он держит дважды (withReturned): решает новая, иначе сделка, которую перенесли в
   * воронку другого проекта, оставила бы след в обоих.
   */
  outdated(name: ArchiveList): Promise<(raw: unknown) => boolean>
  /** Записи списка без прежних версий; без `full` — как `brief`. */
  latest(name: ArchiveList, full?: 'full'): AsyncIterable<unknown>
  /** Записей в списке. */
  count(name: ArchiveList): Promise<number>
  /** Строки товаров сделок `deals` в порядке списка `deal_products`. */
  dealLines(deals: ReadonlySet<number>): Promise<unknown[]>
  /** Держать список в памяти: у опроса — все, у сверки — короткие и записи, перечитанные по id. */
  setList(name: ArchiveList, items: unknown[]): void
  /** Снова список из архива вместо поставленного `setList`. */
  restoreList(name: ArchiveList): void
  /** Отдавать записи списка из архива такими, как здесь: id → запись. */
  replaceRecords(name: ArchiveList, records: ReadonlyMap<number, unknown>): void
  /** Список в архиве дописан: посчитанное по нему — заново. */
  changed(name: ArchiveList): void
  /** Не держать списки, кроме `keep`: следующее обращение прочитает список из архива заново. */
  releaseExcept(keep: ReadonlySet<ArchiveList>): void
  /** Пользователи Pipedrive после upsertUser — один проход на запуск. */
  users(): Promise<{ map: ReadonlyMap<number, SyncedUser>; result: EntityResult }>
  /** Описания пользовательских полей сущности CRM: ключ → поле. */
  fields(entity: FieldEntity): Promise<ReadonlyMap<string, PdField>>
  /** Воронки сделок персон и организаций (из архива). */
  index(): Promise<DealIndex>
  /** Маршруты воронок: id воронки Pipedrive → проект. */
  routes(): Promise<ReadonlyMap<number, string>>
  /** Проект по умолчанию (ALPI, решение владельца по В8). */
  defaultProject(): Promise<string>
  /** Воронки, которые владелец решил не переносить (routes.ts). */
  skippedPipelines(): Promise<ReadonlySet<number>>
  /** Сделки списка `deals` из этих воронок: их задачи, заметки и товары тоже не переносятся. */
  skippedDeals(): Promise<ReadonlySet<number>>
}

// Пользователь и описание поля в архиве — уже разобранные (fetchUsers, fetchPdFields): при
// чтении проверяется только форма.
const archivedUserSchema = z.object({
  id: pipedriveIdSchema,
  email: z.string().nullable(),
  name: z.string(),
  active: z.boolean(),
})
const archivedFieldSchema = z.object({
  key: z.string(),
  name: z.string(),
  type: z.string(),
  options: z.array(z.object({ id: z.number(), label: z.string() })),
  important: z.boolean(),
  pipelines: z.union([z.literal('all'), z.array(z.number())]),
})

const FIELD_LISTS: Record<FieldEntity, ArchiveList> = {
  deal: 'deal_fields',
  contact: 'person_fields',
  organization: 'organization_fields',
}

/**
 * Контекст записи: списки из `source` — архива загрузки или сверки (ListSource) или функции, которая
 * отдаёт список целиком (опрос: его списки ставит `setList`); всё общее считается при первом
 * обращении. `db` — роль приложения (или транзакция --dry-run, load.ts).
 */
export function createLoadContext(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  source: ListSource | ListSource['read'],
  startedAt = new Date(),
): LoadContext {
  const archive = typeof source === 'function' ? null : source
  const read = typeof source === 'function' ? source : source.read
  const lists = new Map<ArchiveList, unknown[]>()
  const replaced = new Map<ArchiveList, ReadonlyMap<number, unknown>>()
  const once = <T>(fn: () => Promise<T>) => {
    let value: Promise<T> | undefined
    return { get: () => (value ??= fn()), reset: () => (value = undefined) }
  }
  const list = async (name: ArchiveList) => {
    let items = lists.get(name)
    if (!items) {
      items = (await read(name)) ?? []
      lists.set(name, items)
    }
    return items
  }
  /** Записи из архива; перечитанные по id (replaceRecords) — такими, как их отдал Pipedrive. */
  async function* stored(name: ArchiveList, items: AsyncIterable<unknown>) {
    const records = replaced.get(name)
    for await (const raw of items) yield records?.get(recordId(raw) ?? 0) ?? raw
  }
  async function* items(
    name: ArchiveList,
    skip = 0,
    only?: ReadonlySet<number>,
  ): AsyncGenerator<unknown> {
    if (archive && !lists.has(name)) yield* stored(name, archive.items(name, skip, only))
    else {
      const held = await list(name)
      for (let i = skip; i < held.length; i++) yield held[i]
    }
  }
  const brief = (name: ArchiveList) =>
    archive?.brief && !lists.has(name) ? stored(name, archive.brief(name)) : items(name)
  const versions = new Map<ArchiveList, ReturnType<typeof repeatedVersions>>()
  const outdated = async (name: ArchiveList) => {
    if (!READ_TWICE.has(name)) return () => false
    const found = versions.get(name) ?? repeatedVersions(brief(name))
    versions.set(name, found)
    const newest = await found
    return (raw: unknown) => versionOf(raw) < (newest.get(recordKey(raw) ?? '') ?? 0)
  }
  async function* latest(name: ArchiveList, full?: 'full'): AsyncGenerator<unknown> {
    const isOld = await outdated(name)
    for await (const raw of full ? items(name) : brief(name)) if (!isOld(raw)) yield raw
  }
  const lines = once(async () => (archive ? archive.dealLines() : null))
  const users = once(async () => {
    const result = emptyResult()
    const map = new Map<number, SyncedUser>()
    for (const raw of await list('users')) {
      const user: PipedriveUser = archivedUserSchema.parse(raw)
      await recordWrite(result, user.id, async () => {
        const synced = await upsertUser(db, user, { memberships: true })
        if (synced) map.set(user.id, synced)
        return [synced === null ? 'blocked' : synced.created ? 'created' : 'existing']
      })
    }
    return { map, result }
  })
  const fieldMaps = new Map<FieldEntity, Promise<ReadonlyMap<string, PdField>>>()
  const index = once(async () => {
    const indexer = dealIndexer()
    const homes = new Set<PartyEntity>()
    const unread = await unreadPlaces(db, ctx.unread)
    const complete = ctx.complete && !unread.lost
    for await (const raw of latest('deals')) {
      if (complete) homes.add('contact')
      indexer.addDeal(raw)
    }
    for await (const raw of brief('persons')) {
      if (homes.has('contact')) homes.add('organization')
      indexer.addPerson(raw)
    }
    for (const person of unread.persons) indexer.addPerson(person)
    for await (const raw of items('deal_participants')) indexer.addParticipants(raw)
    for await (const raw of latest('leads')) indexer.addLead(raw)
    return { ...indexer.index, complete, homes, short: await hasIncompleteList(db), unread }
  })
  const routes = once(async () => {
    const all: PipedriveRoute[] = await listRoutes(db)
    return new Map(all.map((r) => [r.pipedrivePipelineId, r.projectId]))
  })
  const defaultProject = once(() => defaultProjectId(db))
  const skippedPipelines = once(async () => new Set(await listSkippedPipelines(db)))
  const skippedDeals = once(async () => {
    const pipelines = await skippedPipelines.get()
    const found = new Set<number>()
    if (pipelines.size === 0) return found
    for await (const raw of latest('deals')) {
      const id = recordId(raw)
      if (id !== null && pipelines.has(idField(raw, 'pipeline_id') ?? 0)) found.add(id)
    }
    return found
  })
  const changed = (name: ArchiveList) => {
    versions.delete(name)
    if (['deals', 'persons', 'deal_participants', 'leads'].includes(name)) index.reset()
    if (name === 'deals') skippedDeals.reset()
    if (name === 'deal_products') lines.reset()
  }
  const ctx: LoadContext = {
    db,
    projects,
    fresh: false,
    confirmed: { organization: new Set(), contact: new Set(), deal: new Set() },
    complete: archive !== null,
    startedAt,
    unread: { contact: new Set(), deal: new Set() },
    list,
    items,
    brief,
    outdated,
    latest,
    count: async (name) =>
      archive && !lists.has(name) ? archive.count(name) : (await list(name)).length,
    async dealLines(deals) {
      const lookup = lists.has('deal_products') ? null : await lines.get()
      if (lookup) return lookup(deals)
      return (await list('deal_products')).filter((l) => deals.has(idField(l, 'deal_id') ?? 0))
    },
    setList(name, items) {
      lists.set(name, items)
      changed(name)
    },
    restoreList(name) {
      lists.delete(name)
      changed(name)
    },
    replaceRecords(name, records) {
      replaced.set(name, records)
      changed(name)
    },
    changed,
    releaseExcept(keep) {
      for (const name of [...lists.keys()]) if (!keep.has(name)) lists.delete(name)
    },
    users: users.get,
    fields(entity) {
      let fields = fieldMaps.get(entity)
      if (!fields) {
        fields = list(FIELD_LISTS[entity]).then(
          (raw) => new Map(raw.map((f) => archivedFieldSchema.parse(f)).map((f) => [f.key, f])),
        )
        fieldMaps.set(entity, fields)
      }
      return fields
    },
    index: index.get,
    routes: routes.get,
    defaultProject: defaultProject.get,
    skippedPipelines: skippedPipelines.get,
    skippedDeals: skippedDeals.get,
  }
  return ctx
}

/** Поля, которым база отказала, — ошибками сущности `field`: ключ и код. */
export const fieldFailures = (failed: readonly FailedField[]): EntityResult['failed'] =>
  failed.map(({ key, code }) => ({ id: key, code }))

/** Пишет одну запись `fn`; исходы — в `result`, ошибка одной записи — в `failed`. */
async function recordWrite(
  result: EntityResult,
  id: number | string,
  fn: () => Promise<string[]>,
): Promise<void> {
  try {
    for (const outcome of await fn()) add(result, outcome)
  } catch (error) {
    const code = recordErrorCode(error)
    if (code === null) throw error
    result.failed.push({ id, code })
  }
}

/** id записи Pipedrive (число от 1) или null. */
export function recordId(raw: unknown): number | null {
  return idField(raw, 'id')
}

/** Целое id из поля записи или null. */
export function idField(raw: unknown, key: string): number | null {
  const value = (raw as Record<string, unknown> | null)?.[key]
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Поля ответственного записей сущности: он — первое заполненное. */
const OWNER_KEYS: Partial<Record<LoadEntity, readonly string[]>> = {
  organization: ['owner_id'],
  contact: ['owner_id'],
  deal: ['owner_id'],
  lead: ['owner_id'],
  task: ['owner_id', 'creator_user_id'],
  note: ['user_id'],
}

/** Ответственный Pipedrive записи `raw` сущности `name`; нет — null. */
export function ownerOf(name: LoadEntity, raw: unknown): number | null {
  for (const key of OWNER_KEYS[name] ?? []) {
    const id = idField(raw, key)
    if (id !== null) return id
  }
  return null
}

/** `update_time` записи Pipedrive; нет или не время — null. */
export function updateTime(raw: unknown): Date | null {
  const value = (raw as { update_time?: unknown } | null)?.update_time
  return typeof value === 'string' ? pdTime(value) : null
}

/** Позднее из `max` и `update_time` записи. */
export function laterUpdate(max: Date | null, raw: unknown): Date | null {
  const time = updateTime(raw)
  return time && (!max || time > max) ? time : max
}

/** Наибольший `update_time` записей; нет ни одного — null. */
export function maxUpdateTime(records: Iterable<unknown>): Date | null {
  let max: Date | null = null
  for (const raw of records) max = laterUpdate(max, raw)
  return max
}

/** Версия записи: `update_time`, мс; нет — 0. */
const versionOf = (raw: unknown): number => updateTime(raw)?.getTime() ?? 0

/** Номера, которые в `items` не один раз: номер → самая новая версия. */
async function repeatedVersions(
  items: AsyncIterable<unknown>,
): Promise<Map<string | number, number>> {
  const seen = new Map<string | number, number>()
  const repeated = new Map<string | number, number>()
  for await (const raw of items) {
    const id = recordKey(raw)
    if (id === null) continue
    const known = seen.get(id)
    const version = Math.max(known ?? 0, versionOf(raw))
    seen.set(id, version)
    if (known !== undefined) repeated.set(id, version)
  }
  return repeated
}

/**
 * Лиды, которые есть и среди активных, и среди архивных: id → список, чья запись верна. Архивные
 * читаются первыми, поэтому при равной версии верна активная: лид вернули из архива. Архивная
 * новее — лид ушёл в архив уже после чтения активных (так в архивах прежней версии).
 */
export async function leadsInBoth(ctx: LoadContext): Promise<Map<string, ArchiveList>> {
  const active = new Map<string | number | null, Date | null>()
  for await (const raw of ctx.items('leads')) {
    const id = recordKey(raw)
    active.set(id, laterUpdate(active.get(id) ?? null, raw))
  }
  const both = new Map<string, ArchiveList>()
  if (active.size === 0) return both
  for await (const raw of ctx.items('archived_leads')) {
    const id = recordKey(raw)
    if (!active.has(id)) continue
    const [time, known] = [updateTime(raw), active.get(id)]
    both.set(String(id), time && known && isNewer(time, known) ? 'archived_leads' : 'leads')
  }
  return both
}

/** Все страницы списка в один массив. */
async function allPages(pages: AsyncIterable<unknown[]>): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const page of pages) items.push(...page)
  return items
}

/** Счётчики сделки v2, без которых за товарами и участниками спрашиваются все сделки. */
const DEAL_INCLUDE_FIELDS = 'products_count,participants_count'

/** Строки участников сделок `rawDeals` (participantsAsk); повтор сделки (открытые и архив) — последняя. */
export async function fetchParticipants(
  client: Pick<LoadClient, 'get'>,
  routes: ReadonlyMap<number, string>,
  rawDeals: Iterable<unknown>,
): Promise<unknown[]> {
  const records = new Map<number, DealParticipants | null>()
  for (const raw of rawDeals) records.set(recordId(raw) ?? 0, participantsAsk(raw, routes))
  const rows: unknown[] = []
  for (const record of records.values()) {
    if (record) rows.push(await askParticipants(client, record))
  }
  return rows
}

/** Справочник полей задач: в нём названия вариантов важности. */
export const fetchTaskFields = (client: LoadClient) =>
  allPages(client.getAllCursor(TASK_FIELDS_PATH))

/** Описания полей и меток; `taskFields` — чем читать справочник полей задач. */
export async function fetchFieldLists(client: LoadClient, taskFields = fetchTaskFields) {
  // Поле меток (тикет 24) — системное поле того же ответа dealFields: второй раз не читается.
  const dealSystem: unknown[] = []
  const personSystem: unknown[] = []
  return {
    deal_fields: await fetchPdFields(client, 'deal', dealSystem),
    person_fields: await fetchPdFields(client, 'contact', personSystem),
    organization_fields: await fetchPdFields(client, 'organization'),
    deal_labels: labelFieldList(dealSystem),
    person_labels: labelFieldList(personSystem),
    activity_fields: await taskFields(client),
  }
}

/** Страницы списка v1; клиент без них — весь список одной страницей. */
async function* v1Pages(
  client: LoadClient,
  path: string,
  query?: Query,
): AsyncGenerator<unknown[]> {
  if (client.getAllPages) yield* client.getAllPages(path, query)
  else yield await client.getAll(path, query)
}

/** Запас на разницу часов с Pipedrive. */
export const CLOCK_GAP_MS = 5 * 60_000

/**
 * Страницы `pages`, а за ними — записи второго чтения, которых там не было или которые с тех пор
 * изменились. Сделку или лид могут вернуть из архива, пока списки читаются: среди неархивных место
 * записи уже позади, и в списках её нет (тикет crm-pipedrive-sync/49). Заметка, которую поправили,
 * может перейти на прочитанную страницу: порядок заметок Pipedrive не описывает. `again` —
 * неархивные, изменённые с начала прохода: готовый параметр `updated_since`, вид которого у v1 и v2
 * разный (`format`).
 */
async function* withReturned(
  pages: AsyncIterable<unknown[]>,
  ctx: LoadContext,
  format: (since: Date) => Query,
  again: (since: Query) => AsyncIterable<unknown[]>,
): AsyncGenerator<unknown[]> {
  /** Номер записи → время самой новой прочитанной версии. */
  const read = new Map<string | number | null, number>()
  const isNew = (raw: unknown) => {
    const id = recordKey(raw)
    const version = versionOf(raw)
    if (version <= (read.get(id) ?? -1)) return false
    read.set(id, version)
    return true
  }
  for await (const page of pages) {
    for (const raw of page) isNew(raw)
    yield page
  }
  for await (const page of again(format(new Date(ctx.startedAt.getTime() - CLOCK_GAP_MS)))) {
    const fresh = page.filter(isNew)
    if (fresh.length > 0) yield fresh
  }
}

type ListPages = Partial<
  Record<ArchiveList, (client: LoadClient, ctx: LoadContext) => AsyncIterable<unknown[]>>
>

/** Полные списки сущности по страницам (загрузка) и они же целиком (сверка). */
function fetchBoth(pages: ListPages): Pick<EntityDef, 'pages' | 'fetchAll'> {
  return {
    pages,
    async fetchAll(client, ctx) {
      const lists: Partial<Record<ArchiveList, unknown[]>> = {}
      for (const [list, read] of Object.entries(pages)) {
        lists[list as ArchiveList] = await allPages(read(client, ctx))
      }
      return lists
    },
  }
}

/** `updated_since` v2 — RFC 3339 (UTC). */
const v2Since = (since: Date): Query => ({
  updated_since: since.toISOString().replace(/\.\d{3}Z$/, 'Z'),
})
/** `updated_since` v1 — «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC. */
const v1Since = (since: Date): Query => ({
  updated_since: since.toISOString().slice(0, 19).replace('T', ' '),
})

/**
 * Защита от зацикливания списка по курсору (долг тикета 15): страница, все записи которой уже
 * пришли раньше в этом же списке, — Pipedrive водит по кругу (тот же курсор клиент ловит сам,
 * client.ts, а круг из разных курсоров — нет). Остановка с понятной ошибкой, а не бесконечный
 * обход.
 */
export function guardRepeatedPages<C extends Pick<PipedriveSyncClient, 'getAllCursor'>>(
  client: C,
): C {
  return {
    ...client,
    async *getAllCursor(path: string, query?: Query) {
      // Номера — числами: у длинного списка строки заняли бы в разы больше.
      const seen = new Set<string | number>()
      for await (const page of client.getAllCursor(path, query)) {
        const keys = page.map((raw) => {
          const item = raw as { id?: unknown; field_code?: unknown } | null
          const key = item?.id ?? item?.field_code
          return typeof key === 'number' || typeof key === 'string' ? key : null
        })
        if (page.length > 0 && keys.every((key) => key !== null && seen.has(key))) {
          throw new PipedriveError(
            `Pipedrive вернул ту же страницу ещё раз: GET ${path} — обход остановлен, чтобы не идти по кругу`,
          )
        }
        for (const key of keys) if (key !== null) seen.add(key)
        yield page
      }
    },
  }
}

/** Ссылки записи на другие записи Pipedrive (для досвязывания): сущность → id. */
export type References = Partial<Record<'organization' | 'contact' | 'deal', number[]>>

/** Сущность реестра. */
export interface EntityDef {
  name: LoadEntity
  /** Тип ссылки external_link записей сущности. */
  linkTypes: readonly PipedriveEntityType[]
  /** Списки архива, которые сущность выгружает. */
  lists: readonly ArchiveList[]
  /** Списки, нужные её записи (свои и чужие). */
  needs: readonly ArchiveList[]
  /** Список, по `update_time` которого ставится курсор опроса; null — курсора нет. */
  cursorList: ArchiveList | null
  /** `pipedrive_issue.entity` её проблем PENDING_LINK; null — досвязывания нет. */
  issueEntity: string | null
  /** Длинные списки сущности по страницам: загрузка пишет их в архив по мере выгрузки. */
  pages?: ListPages
  /** Полный список. `ctx` — уже выгруженные списки (товарам сделок нужны сделки). */
  fetchAll(client: LoadClient, ctx: LoadContext): Promise<Partial<Record<ArchiveList, unknown[]>>>
  /** Изменённые с `since` (опрос, тикет 16); сущность без `updated_since` — полный список. */
  fetchChanged(
    client: LoadClient,
    since: Date,
    ctx: LoadContext,
  ): Promise<Partial<Record<ArchiveList, unknown[]>>>
  /** Одна запись по id (досвязывание, перечитывание опроса — poll.ts); null — так не читается. */
  fetchOne: ((client: LoadClient, id: number) => Promise<unknown>) | null
  /** Ссылки записи на другие записи (досвязывание). */
  references(raw: unknown): References
  /**
   * Пишет записи из архива; `only` — только эти id Pipedrive (досвязывание). `progress` — место
   * внутри сущности (первичная загрузка); короткие сущности его не ведут и пишутся с начала.
   */
  write(
    ctx: LoadContext,
    only?: ReadonlySet<number>,
    progress?: WriteProgress,
  ): Promise<EntityResult>
}

const noRefs = (): References => ({})

/** Дома записей одной порции (partyHomes) по указателю контекста `ctx`. */
const homesOf = (ctx: LoadContext): PartyHomes => partyHomes(ctx.db, () => ctx.index())

function partyEntity(
  entity: 'organization' | 'contact',
  list: 'organizations' | 'persons',
  path: string,
): EntityDef {
  const upsert = entity === 'organization' ? upsertOrganization : upsertContact
  return {
    name: entity,
    linkTypes: [entity],
    lists: [list],
    needs: [
      'users',
      FIELD_LISTS[entity],
      ...(entity === 'contact' ? (['person_labels'] as const) : []),
      'organizations',
      'persons',
      'deals',
      'leads',
    ],
    cursorList: list,
    issueEntity: entity === 'organization' ? 'organization' : 'person',
    ...fetchBoth({ [list]: (client: LoadClient) => client.getAllCursor(path) }),
    fetchChanged: async (client, since) => ({
      [list]: await allPages(client.getAllCursor(path, v2Since(since))),
    }),
    fetchOne: (client, id) => client.get(`${path}/${id}`),
    references: (raw) => {
      const org = entity === 'contact' ? idField(raw, 'org_id') : null
      return org ? { organization: [org] } : {}
    },
    async write(ctx, only, progress) {
      const partyCtx: PartySyncContext = {
        db: ctx.db,
        users: (await ctx.users()).map,
        fields: await ctx.fields(entity),
        labels: personLabels(entity === 'contact' ? await ctx.list('person_labels') : []),
        fresh: ctx.fresh,
        confirmed: ctx.confirmed[entity],
      }
      const waiting = await waitingParties(ctx.db, entity)
      return writeInSteps(ctx, list, only, progress, async (part, result) => {
        for (const raw of part) {
          const id = recordId(raw) ?? 0
          await recordWrite(result, id, async () => {
            const all = await projectTargets(ctx.db, entity, id, await ctx.index())
            // Копий нет, а сделок не видно, потому что список неполный: запись ждёт полного.
            if (all.length === 0) {
              await raiseWaiting(ctx.db, entity, id)
              return ['blocked']
            }
            // Цели — только проекты загрузки (долг тикета 15).
            const targets = all.filter((t) => ctx.projects.has(t.projectId))
            if (targets.length === 0) return ['outside']
            const writes = await upsert(partyCtx, raw, targets)
            if (waiting.has(id)) await resolveWaiting(ctx.db, entity, id)
            return writes.map((w) => w.outcome)
          })
        }
      })
    },
  }
}

/** Реестр в порядке зависимостей. */
export const ENTITIES: readonly EntityDef[] = [
  {
    name: 'user',
    linkTypes: ['user'],
    lists: ['users'],
    needs: ['users'],
    cursorList: null,
    issueEntity: null,
    fetchAll: async (client) => ({ users: await fetchUsers(client) }),
    // Список пользователей короткий и без updated_since: читается целиком.
    fetchChanged: async (client) => ({ users: await fetchUsers(client) }),
    fetchOne: null,
    references: noRefs,
    write: async (ctx) => (await ctx.users()).result,
  },
  {
    name: 'dictionary',
    linkTypes: ['pipeline', 'stage', 'lost_reason', 'task_type', 'product'],
    lists: ['pipelines', 'stages', 'activity_types', 'products'],
    needs: ['pipelines', 'stages', 'activity_types', 'products', 'deals'],
    cursorList: null,
    issueEntity: null,
    async fetchAll(client) {
      const source = await fetchDictionaries(client)
      return {
        pipelines: source.pipelines,
        stages: source.stages,
        activity_types: source.activityTypes,
        products: source.products,
      }
    },
    // Справочники короткие: опрос читает их целиком (типы задач — ещё /v1/recents, тикет 16).
    fetchChanged(client, _since, ctx) {
      return this.fetchAll(client, ctx)
    },
    fetchOne: null,
    references: noRefs,
    async write(ctx) {
      const routes = await ctx.routes()
      // Каталог товаров — в проекты, где у сделок есть товары (тикет 07 оставил выбор тикету
      // 15): products_count > 0, а без него (список прочитан без include_fields) — тоже.
      const productProjectIds = new Set<string>()
      for await (const raw of ctx.latest('deals')) {
        const deal = raw as {
          pipeline_id?: unknown
          products_count?: unknown
          is_deleted?: unknown
        }
        if (deal.is_deleted === true || deal.products_count === 0) continue
        const project = routes.get(Number(deal.pipeline_id))
        if (project) productProjectIds.add(project)
      }
      const reports = await syncDictionaries(ctx.db, {
        pipelines: await ctx.list('pipelines'),
        stages: await ctx.list('stages'),
        activityTypes: await ctx.list('activity_types'),
        products: await ctx.list('products'),
        deals: ctx.latest('deals'),
        // Воронка непрочитанной сделки не пустая.
        dealsComplete: ctx.complete && ctx.unread.deal.size === 0,
        productProjectIds,
      })
      const result = emptyResult()
      for (const r of reports) {
        add(result, 'pipelines', r.pipelines)
        add(result, 'stages', r.stages)
        add(result, 'lost_reasons', r.lostReasons)
        add(result, 'task_types', r.taskTypes)
        add(result, 'products', r.products)
        add(result, 'issues', r.issues.length)
      }
      return result
    },
  },
  {
    name: 'field',
    linkTypes: ['field', 'field_option', 'deal_label'],
    lists: [
      'deal_fields',
      'person_fields',
      'organization_fields',
      'deal_labels',
      'person_labels',
      'activity_fields',
    ],
    needs: [
      'deal_fields',
      'person_fields',
      'organization_fields',
      'deal_labels',
      'activity_fields',
      'deals',
      'persons',
      'organizations',
      'leads',
    ],
    cursorList: null,
    issueEntity: null,
    // Отдельно от остальных: архиву, снятому раньше, не хватает только этих списков.
    pages: {
      activity_fields: (client) => client.getAllCursor(TASK_FIELDS_PATH),
      person_labels: async function* (client) {
        const system: unknown[] = []
        await fetchPdFields(client, 'contact', system)
        yield labelFieldList(system)
      },
    },
    fetchAll: (client) => fetchFieldLists(client),
    // Описания полей опрос читает целиком раз в час (тикет 16).
    fetchChanged(client, _since, ctx) {
      return this.fetchAll(client, ctx)
    },
    fetchOne: null,
    references: noRefs,
    async write(ctx) {
      const result = emptyResult()
      const filled = await filledByProject(ctx)
      for (const projectId of [...ctx.projects].sort()) {
        for (const entity of ['deal', 'contact', 'organization'] as const) {
          const report = await syncProjectFields(
            ctx.db,
            projectId,
            entity,
            [...(await ctx.fields(entity)).values()],
            filled.get(`${projectId}:${entity}`) ?? new Set(),
            { complete: ctx.complete },
          )
          add(result, 'created', report.created.length)
          add(result, 'renamed', report.renamed.length)
          add(result, 'options_added', report.optionsAdded.length)
          add(result, 'deleted', report.deleted.length)
          add(result, 'retyped', report.retyped.length)
          add(result, 'unmapped', report.unmapped.length)
          add(result, 'group_restricted', report.groupRestricted.length)
          result.failed.push(...fieldFailures(report.failed))
        }
      }
      // Справочник меток — в проекты маршрутов среди проектов записи.
      const routed = new Set((await ctx.routes()).values())
      const { failed, ...labels } = await syncLabelDictionary(
        ctx.db,
        [...ctx.projects].filter((id) => routed.has(id)).sort(),
        await ctx.list('deal_labels'),
      )
      for (const [outcome, n] of Object.entries(labels))
        if (n > 0) add(result, `labels_${outcome}`, n)
      result.failed.push(...fieldFailures(failed))
      return result
    },
  },
  partyEntity('organization', 'organizations', '/api/v2/organizations'),
  partyEntity('contact', 'persons', '/api/v2/persons'),
  {
    name: 'deal',
    linkTypes: ['deal'],
    lists: ['deals'],
    needs: ['users', 'deal_fields', 'deals'],
    cursorList: 'deals',
    issueEntity: 'deal',
    ...fetchBoth({
      deals: (client, ctx) => {
        const query = { include_fields: DEAL_INCLUDE_FIELDS }
        return withReturned(dealPages(client, query), ctx, v2Since, (since) =>
          client.getAllCursor('/api/v2/deals', { ...query, ...since }),
        )
      },
    }),
    fetchChanged: async (client, since) => ({
      deals: await fetchDeals(client, {
        include_fields: DEAL_INCLUDE_FIELDS,
        ...v2Since(since),
      }),
    }),
    fetchOne: (client, id) =>
      client.get(`/api/v2/deals/${id}`, { include_fields: DEAL_INCLUDE_FIELDS }),
    references: (raw) => {
      const refs: References = {}
      const person = idField(raw, 'person_id')
      const org = idField(raw, 'org_id')
      if (person) refs.contact = [person]
      if (org) refs.organization = [org]
      return refs
    },
    async write(ctx, only, progress) {
      const routes = await ctx.routes()
      const dealCtx = {
        db: ctx.db,
        users: (await ctx.users()).map,
        fields: await ctx.fields('deal'),
        projects: ctx.projects,
        skippedPipelines: await ctx.skippedPipelines(),
        fresh: ctx.fresh,
        confirmed: ctx.confirmed.deal,
      }
      const isOld = await ctx.outdated('deals')
      return writeInSteps(ctx, 'deals', only, progress, async (part, result) => {
        for (const raw of part) {
          const id = recordId(raw) ?? 0
          await recordWrite(result, id, async () => {
            if (isOld(raw)) return ['skipped']
            // Маршрут в проект вне загрузки — не пишется; без маршрута — NO_ROUTE пишет deals.ts.
            const project = routes.get(idField(raw, 'pipeline_id') ?? 0)
            if (project !== undefined && !ctx.projects.has(project)) return ['outside']
            const writes = await upsertDeal(dealCtx, raw)
            // Метки сделки — сразу после её записи (labels.ts): исход `labels`, если связи менялись.
            const labels = await writeDealLabels(ctx.db, raw, writes)
            return [...writes.map((w) => w.outcome), ...labels]
          })
        }
      })
    },
  },
  {
    name: 'lead',
    linkTypes: ['lead'],
    // Архивные — первыми: лид, который вернули из архива после них, найдётся среди активных
    // (withReturned). Лид, который тем временем ушёл в архив, CRM не переносит.
    lists: ['archived_leads', 'leads'],
    needs: ['users', 'deal_fields', 'leads', 'archived_leads'],
    cursorList: 'leads',
    // Досвязывание (load.ts) ведёт записи по числовым id, а id лида — uuid: первичная загрузка
    // пишет лиды после него, а лид, ждущий контакт, допишет опрос или сверка (тикет 16).
    issueEntity: null,
    ...fetchBoth({
      archived_leads: (client) => v1Pages(client, ARCHIVED_LEADS_PATH),
      leads: (client, ctx) =>
        withReturned(v1Pages(client, LEADS_PATH), ctx, v2Since, (since) =>
          v1Pages(client, LEADS_PATH, since),
        ),
    }),
    // Архивные — без updated_since: их опрос не читает, лид, ушедший в архив, догоняет сверка
    // (полный список, тикет 16).
    fetchChanged: async (client, since) => ({ leads: await fetchLeads(client, v2Since(since)) }),
    fetchOne: null,
    references: (raw) => {
      const refs: References = {}
      const person = idField(raw, 'person_id')
      const org = idField(raw, 'organization_id')
      if (person) refs.contact = [person]
      if (org) refs.organization = [org]
      return refs
    },
    async write(ctx, only) {
      const result = emptyResult()
      if (only) return result
      const projectId = await ctx.defaultProject()
      const leadCtx = {
        db: ctx.db,
        users: (await ctx.users()).map,
        fields: await ctx.fields('deal'),
        projectId,
        homes: homesOf(ctx),
        fresh: ctx.fresh,
      }
      const both = await leadsInBoth(ctx)
      const isOld = await ctx.outdated('leads')
      for (const list of ['leads', 'archived_leads'] as const) {
        for await (const raw of ctx.items(list)) {
          const id = (raw as { id?: unknown } | null)?.id
          await recordWrite(result, typeof id === 'string' ? id : 0, async () => {
            // Лиды — в проекте по умолчанию; он вне загрузки — не пишутся.
            if (!ctx.projects.has(projectId)) return ['outside']
            if (isOld(raw) || (both.get(String(id)) ?? list) !== list) return ['skipped']
            return (await upsertLead(leadCtx, raw)).map((w) => w.outcome)
          })
        }
      }
      return result
    },
  },
  {
    name: 'deal_product',
    // Строки товаров Pipedrive (тикет 12) и строки из полей брони и пакетов (тикет 27,
    // purchases.ts) — одной записью: опрос, перечитывание и сверка товаров сделок пишут и их.
    linkTypes: ['deal_product', 'deal_product_field'],
    lists: ['deal_products'],
    needs: ['deals', 'deal_products', 'deal_fields'],
    cursorList: 'deal_products',
    issueEntity: 'deal_product',
    ...fetchBoth({ deal_products: (client, ctx) => dealProductPages(client, ctx.brief('deals')) }),
    async fetchChanged(client, since) {
      const deals = await fetchDeals(client, {
        include_fields: DEAL_INCLUDE_FIELDS,
        ...v2Since(since),
      })
      return { deal_products: await fetchDealProducts(client, deals) }
    },
    fetchOne: null,
    // Проблема строк товаров ключена id сделки: досвязывание дочитывает сделку.
    references: (raw) => {
      const id = recordId(raw)
      return id ? { deal: [id] } : {}
    },
    async write(ctx, only, progress) {
      const linesOf = (batch: unknown[]) =>
        ctx.dealLines(new Set(batch.flatMap((deal) => recordId(deal) ?? [])))
      const count = (
        result: EntityResult,
        writes: Awaited<ReturnType<typeof writeDealProducts>>,
      ) => {
        for (const w of writes) {
          add(result, 'created', w.created)
          add(result, 'updated', w.updated)
          add(result, 'deleted', w.deleted)
          add(result, 'unchanged', w.unchanged)
          add(result, 'pending', w.pending)
        }
      }
      const fields = await ctx.fields('deal')
      const skipped = await ctx.skippedDeals()
      const write = async (batch: unknown[]) =>
        writeDealProducts(
          ctx.db,
          batch,
          await linesOf(batch),
          purchaseLines(batch, fields),
          skipped,
        )
      return writeInSteps(ctx, 'deals', only, progress, async (part, result) => {
        for (let i = 0; i < part.length; i += DEAL_PRODUCTS_BATCH) {
          const batch = part.slice(i, i + DEAL_PRODUCTS_BATCH)
          try {
            count(result, await write(batch))
          } catch (error) {
            if (recordErrorCode(error) === null) throw error
            // Ошибка одной сделки пачки — пачка ещё раз по одной сделке: в failed только она.
            for (const deal of batch) {
              await recordWrite(result, recordId(deal) ?? 0, async () => {
                count(result, await write([deal]))
                return []
              })
            }
          }
        }
      })
    },
  },
  {
    name: 'deal_participant',
    linkTypes: ['deal_participant'],
    lists: ['deal_participants'],
    needs: ['deals', 'deal_participants'],
    // Номер строки списка — сделка: по ней же проблема и досвязывание.
    cursorList: 'deal_participants',
    issueEntity: 'deal_participant',
    // Запрос на сделку: кого спрашивать, решают загрузка (load.ts, fillParticipants), опрос и сверка.
    fetchAll: async () => ({}),
    fetchChanged: async () => ({}),
    fetchOne: null,
    references: (raw) => {
      const record = participantsOf(raw)
      return record ? { deal: [record.id], contact: otherPersons(record) } : {}
    },
    async write(ctx, only, progress) {
      const skipped = await ctx.skippedDeals()
      return writeInSteps(ctx, 'deal_participants', only, progress, async (part, result) => {
        const ids = part.map((raw) => recordId(raw) ?? 0)
        const view = await participantsView(ctx.db, ids)
        for (const [i, raw] of part.entries()) {
          const id = ids[i] ?? 0
          await recordWrite(result, id, () =>
            writeParticipants(ctx.db, readParticipants(raw), view, ctx.projects, skipped.has(id)),
          )
        }
      })
    },
  },
  {
    name: 'task',
    linkTypes: ['task'],
    lists: ['activities'],
    needs: ['users', 'activity_types', 'activity_fields', 'activities'],
    cursorList: 'activities',
    issueEntity: 'activity',
    ...fetchBoth({ activities: (client) => client.getAllCursor(TASKS_PATH) }),
    fetchChanged: async (client, since) => ({
      activities: await fetchTasks(client, v2Since(since)),
    }),
    fetchOne: (client, id) => client.get(`/api/v2/activities/${id}`),
    references: (raw) => {
      const refs: References = {}
      const deal = idField(raw, 'deal_id')
      const org = idField(raw, 'org_id')
      const persons = new Set<number>()
      const person = idField(raw, 'person_id')
      if (person) persons.add(person)
      const participants = (raw as { participants?: unknown } | null)?.participants
      if (Array.isArray(participants)) {
        for (const p of participants) {
          const id = idField(p, 'person_id')
          if (id) persons.add(id)
        }
      }
      if (deal) refs.deal = [deal]
      if (org) refs.organization = [org]
      if (persons.size > 0) refs.contact = [...persons]
      return refs
    },
    async write(ctx, only, progress) {
      // Задача называет тип ключом key_string, а ссылка типа — по id (долг тикета 15): ключи —
      // из того же ответа /v1/activityTypes, что записал справочник.
      const taskCtx = {
        db: ctx.db,
        users: (await ctx.users()).map,
        taskTypes: taskTypeIds(await ctx.list('activity_types')),
        priorities: taskPriorities(await ctx.list('activity_fields')),
        projects: ctx.projects,
        skippedDeals: await ctx.skippedDeals(),
      }
      return writeInSteps(ctx, 'activities', only, progress, async (part, result) => {
        const own = { ...taskCtx, homes: homesOf(ctx) }
        for (const raw of part) {
          await recordWrite(result, recordId(raw) ?? 0, async () =>
            (await upsertTask(own, raw)).map((w) => w.outcome),
          )
        }
      })
    },
  },
  {
    name: 'note',
    linkTypes: ['note'],
    lists: ['notes'],
    needs: ['users', 'notes'],
    cursorList: 'notes',
    issueEntity: 'note',
    ...fetchBoth({
      notes: (client, ctx) =>
        withReturned(v1Pages(client, NOTES_PATH), ctx, v1Since, (since) =>
          v1Pages(client, NOTES_PATH, since),
        ),
    }),
    fetchChanged: async (client, since) => ({ notes: await fetchNotes(client, v1Since(since)) }),
    fetchOne: (client, id) => client.get(`/v1/notes/${id}`),
    references: (raw) => {
      const refs: References = {}
      const deal = idField(raw, 'deal_id')
      const person = idField(raw, 'person_id')
      const org = idField(raw, 'org_id')
      if (deal) refs.deal = [deal]
      if (person) refs.contact = [person]
      if (org) refs.organization = [org]
      return refs
    },
    async write(ctx, only, progress) {
      const noteCtx = {
        db: ctx.db,
        users: (await ctx.users()).map,
        projects: ctx.projects,
        skippedDeals: await ctx.skippedDeals(),
      }
      const isOld = await ctx.outdated('notes')
      return writeInSteps(ctx, 'notes', only, progress, async (part, result) => {
        const own = { ...noteCtx, homes: homesOf(ctx) }
        for (const raw of part) {
          await recordWrite(result, recordId(raw) ?? 0, async () =>
            isOld(raw) ? ['skipped'] : (await upsertNote(own, raw)).map((w) => w.outcome),
          )
        }
      })
    },
  },
]

/** Сущность реестра по имени. */
export function entityDef(name: LoadEntity): EntityDef {
  const def = ENTITIES.find((e) => e.name === name)
  if (!def) throw new Error(`нет сущности ${name}`)
  return def
}

/**
 * Заполненность полей по проектам (тикет 08 — «поле заводится в проекте, где у него есть
 * значения»): ключи `<проект>:<сущность CRM>` → ключи полей с непустыми значениями. Сделка — в
 * проекте маршрута своей воронки, активный лид — в проекте по умолчанию; персона и организация — в проектах их сделок (организация —
 * ещё и персон), без сделок — в проекте по умолчанию, и ещё там, где копия нужна чужим сделкам и
 * лидам (neededProjects), как projectTargets (contacts.ts) без старых копий: на первичной загрузке их нет.
 */
async function filledByProject(ctx: LoadContext): Promise<Map<string, Set<string>>> {
  const routes = await ctx.routes()
  const index = await ctx.index()
  const fallback = await ctx.defaultProject()
  const filled = new Map<string, Set<string>>()
  const fill = (projectId: string, entity: FieldEntity, record: unknown) => {
    const key = `${projectId}:${entity}`
    filled.set(key, filledFieldKeys([record], filled.get(key)))
  }
  for await (const raw of ctx.latest('deals', 'full')) {
    const project = routes.get(idField(raw, 'pipeline_id') ?? 0)
    if (project) fill(project, 'deal', raw)
  }
  // Лиды — сделки проекта по умолчанию (тикет 17); их поля — поля сделок.
  const dealFields = await ctx.fields('deal')
  for await (const raw of ctx.latest('leads', 'full')) {
    fill(fallback, 'deal', { custom_fields: leadCustomFields(raw, dealFields) })
  }
  // Старые копии не спрашиваются (away пуст): лишнее поле в проекте по умолчанию безвредно.
  const fillParty = (entity: PartyEntity, raw: unknown) => {
    const id = recordId(raw) ?? 0
    const places = placesOf(indexPlaces(entity, id, index, routes), fallback, new Set())
    if (places.size === 0) places.add(fallback)
    const needed = neededProjects(entity, id, index, routes, fallback)
    for (const project of new Set([...places, ...needed])) fill(project, entity, raw)
  }
  for await (const raw of ctx.items('persons')) fillParty('contact', raw)
  for await (const raw of ctx.items('organizations')) fillParty('organization', raw)
  return filled
}
