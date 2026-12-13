import { type Database, withProject } from '@alpi/db'
import { normalizeEmail, normalizePhone } from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { applySourceTimes, withSyncProject } from './context.ts'
import { mapCustomValues, type PdField, raiseUnmappedFields } from './fields.ts'
import {
  findLinked,
  link,
  type PipedriveIssue,
  type PipedriveIssueKey,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import { listRoutes } from './routes.ts'
import { ensureMember, type SyncedUser } from './users.ts'

// Организации и контакты из Pipedrive (тикет crm-pipedrive-sync/09; spec.md, «Запись»; ADR 0001,
// 0008).
//
// - Копия записи — в каждом проекте, где у неё есть сделки (маршрут воронки сделки, routes.ts),
//   со ссылкой на один id Pipedrive (links.ts). Контакт без сделок — в проекте по умолчанию
//   (DEFAULT_PROJECT_CODE, решение владельца 2026-12-04 по В8). Организация — ещё и в проектах
//   своих контактов: иначе у копии контакта не было бы организации.
// - Копию, которая уже есть, синхронизация обновляет, даже если сделок в её проекте больше нет:
//   запись CRM не теряется и не устаревает; в корзину её переводят только удаление и
//   объединение в Pipedrive (trashLinked, mergeLinked).
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` копии.
// - Ответственный Pipedrive (`owner_id`) — владелец копии (`owner_id`): участник этого проекта
//   (ensureMember, users.ts), отключённый в Pipedrive — отключённым участником. Пользователя
//   нельзя сопоставить (UNKNOWN_USER, блокирующая) — копия в проекте не пишется и не меняется.
// - Запись идёт мимо HTTP и сервиса контактов: без событий CRM (`webhook_event`), без журнала
//   (`change_log`) и без поиска дублей — пометку «возможный дубль» ставит только приём
//   регистраций. Время — из Pipedrive (`applySourceTimes`).
// - Чему нет места в CRM (телефон или email, который не разбирается; имя или адрес длиннее
//   предела), — в `pipedrive_unmapped` записи под ключом STANDARD_FIELDS_KEY; значения
//   пользовательских полей — там же под `custom_fields` (mapCustomValues, fields.ts).
// - Проблемы поднимаются после транзакции записи, своими транзакциями (links.ts): без имён,
//   телефонов и email — только id и код.

/** Код проекта по умолчанию: сюда идут записи без сделок (решение владельца по В8). */
export const DEFAULT_PROJECT_CODE = 'alpi'

/** Ключ `pipedrive_unmapped.data` для стандартных полей, которые не легли в CRM. */
export const STANDARD_FIELDS_KEY = 'standard_fields'

/** Проблема: связанной записи (организации контакта) ещё нет в проекте. */
export const PENDING_LINK = 'PENDING_LINK'

/** Сущность CRM, которую пишет этот модуль (`external_link.entity_type`, имя таблицы). */
export type PartyEntity = 'organization' | 'contact'

/** Сущность Pipedrive в проблемах синхронизации. */
const ISSUE_ENTITY: Record<PartyEntity, string> = {
  organization: 'organization',
  contact: 'person',
}

/** Пределы столбцов (0009_contacts): имя организации, имя и фамилия контакта, адрес. */
const ORGANIZATION_NAME_MAX = 200
const PERSON_NAME_MAX = 100
const ADDRESS_MAX = 500

// Записи Pipedrive v2: только нужные поля, остальное отбрасывается.
const pipedriveId = z.number().int().positive()
/** id пользователя: 0 и null у Pipedrive — «нет». */
const userId = z.number().int().nonnegative().nullish()
const time = z.string().nullish()
const text = z.string().nullish()
const valueList = z
  .array(z.object({ value: z.string().nullish(), primary: z.boolean().nullish() }))
  .nullish()

const organizationSchema = z.object({
  id: pipedriveId,
  name: text,
  owner_id: userId,
  address: z.union([z.string(), z.object({ value: text, formatted_address: text })]).nullish(),
  add_time: time,
  update_time: time,
  is_deleted: z.boolean().nullish(),
})

const personSchema = z.object({
  id: pipedriveId,
  name: text,
  first_name: text,
  last_name: text,
  owner_id: userId,
  org_id: pipedriveId.nullish(),
  phones: valueList,
  emails: valueList,
  add_time: time,
  update_time: time,
  is_deleted: z.boolean().nullish(),
})

const dealSchema = z.object({
  pipeline_id: pipedriveId,
  person_id: pipedriveId.nullish(),
  org_id: pipedriveId.nullish(),
  is_deleted: z.boolean().nullish(),
})

const personOrgSchema = z.object({ id: pipedriveId, org_id: pipedriveId.nullish() })

/** Разбирает запись Pipedrive; не той формы — ошибка с сущностью и путём, без данных. */
function parse<T>(schema: z.ZodType<T>, entity: string, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Pipedrive ${entity}: запись не той формы (${parsed.error.issues[0]?.path.join('.')})`,
    )
  }
  return parsed.data
}

/** Время Pipedrive: v2 — RFC 3339; v1 и без зоны — UTC. Не разбирается — null. */
export function pdTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const trimmed = value.trim()
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
    ? trimmed
    : `${trimmed.replace(' ', 'T')}Z`
  const date = new Date(withZone)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Время создания и изменения записи; без `update_time` и `add_time` сравнивать нечего. */
function times(
  entity: string,
  id: number,
  add: string | null | undefined,
  upd: string | null | undefined,
) {
  const updatedAt = pdTime(upd) ?? pdTime(add)
  if (!updatedAt) throw new Error(`Pipedrive ${entity} ${id}: нет update_time`)
  return { createdAt: pdTime(add) ?? updatedAt, updatedAt }
}

/** Строка без пробелов по краям, не длиннее `max`; пустая — null. Длиннее — `overflow`. */
function fit(
  value: string | null | undefined,
  max: number,
): { value: string | null; overflow: boolean } {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') return { value: null, overflow: false }
  if (trimmed.length <= max) return { value: trimmed, overflow: false }
  return { value: trimmed.slice(0, max).trimEnd(), overflow: true }
}

/** Общее у организации и контакта после преобразования. */
interface PartyBase {
  pipedriveId: number
  /** Ответственный Pipedrive; null — нет. */
  ownerPipedriveId: number | null
  createdAt: Date
  updatedAt: Date
  deleted: boolean
  /** Стандартные поля, которые не легли в CRM: в `pipedrive_unmapped`. */
  unmapped: Record<string, unknown>
}

export interface PdOrganization extends PartyBase {
  name: string
  address: string | null
}

export interface PdPerson extends PartyBase {
  firstName: string
  lastName: string | null
  /** E.164, основной — первым. */
  phones: string[]
  /** В нижнем регистре, основной — первым. */
  emails: string[]
  organizationPipedriveId: number | null
}

const ownerOf = (id: number | null | undefined) => (id ? id : null)

/** Организация Pipedrive v2 (`/api/v2/organizations`) в вид CRM. */
export function toOrganization(raw: unknown): PdOrganization {
  const pd = parse(organizationSchema, 'organization', raw)
  const unmapped: Record<string, unknown> = {}
  const name = fit(pd.name, ORGANIZATION_NAME_MAX)
  if (name.overflow) unmapped.name = pd.name
  const rawAddress =
    typeof pd.address === 'string'
      ? pd.address
      : (pd.address?.value ?? pd.address?.formatted_address ?? null)
  const address = fit(rawAddress, ADDRESS_MAX)
  if (address.overflow) unmapped.address = rawAddress
  return {
    pipedriveId: pd.id,
    name: name.value ?? `Pipedrive ${pd.id}`,
    address: address.value,
    ownerPipedriveId: ownerOf(pd.owner_id),
    ...times('organization', pd.id, pd.add_time, pd.update_time),
    deleted: pd.is_deleted === true,
    unmapped,
  }
}

/**
 * Телефоны или email персоны: основной Pipedrive — первым, без повторов; что не разбирается —
 * в `rejected`.
 */
function keys(
  list: z.infer<typeof valueList>,
  normalize: (value: string) => string | null,
): { values: string[]; rejected: string[] } {
  const items = [...(list ?? [])].sort(
    (a, b) => Number(b.primary === true) - Number(a.primary === true),
  )
  const values: string[] = []
  const rejected: string[] = []
  for (const item of items) {
    const raw = (item.value ?? '').trim()
    if (raw === '') continue
    const value = normalize(raw)
    if (value === null) rejected.push(raw)
    else if (!values.includes(value)) values.push(value)
  }
  return { values, rejected }
}

/** Персона Pipedrive v2 (`/api/v2/persons`) в вид CRM. */
export function toPerson(raw: unknown): PdPerson {
  const pd = parse(personSchema, 'person', raw)
  const unmapped: Record<string, unknown> = {}
  let first = fit(pd.first_name, PERSON_NAME_MAX)
  let last = fit(pd.last_name, PERSON_NAME_MAX)
  if (first.value === null) {
    // Имени нет — полное имя Pipedrive (или фамилия) в имя CRM: имя у контакта обязательно.
    first = fit(pd.name ?? pd.last_name, PERSON_NAME_MAX)
    if (pd.name?.trim()) last = { value: null, overflow: false }
  }
  if (first.overflow || last.overflow) {
    unmapped.name = { name: pd.name, first_name: pd.first_name, last_name: pd.last_name }
  }
  const phones = keys(pd.phones, normalizePhone)
  const emails = keys(pd.emails, normalizeEmail)
  if (phones.rejected.length > 0) unmapped.phones = phones.rejected
  if (emails.rejected.length > 0) unmapped.emails = emails.rejected
  return {
    pipedriveId: pd.id,
    firstName: first.value ?? `Pipedrive ${pd.id}`,
    lastName: last.value,
    phones: phones.values,
    emails: emails.values,
    organizationPipedriveId: pd.org_id ?? null,
    ownerPipedriveId: ownerOf(pd.owner_id),
    ...times('person', pd.id, pd.add_time, pd.update_time),
    deleted: pd.is_deleted === true,
    unmapped,
  }
}

/** Воронки сделок записей Pipedrive (из архива первичной загрузки, тикет 15). */
export interface DealIndex {
  /** id персоны → id воронок её сделок. */
  persons: Map<number, Set<number>>
  /** id организации → id воронок её сделок. */
  organizations: Map<number, Set<number>>
  /** id организации → id её персон. */
  organizationPersons: Map<number, Set<number>>
}

function add(map: Map<number, Set<number>>, key: number, value: number) {
  const set = map.get(key) ?? new Set<number>()
  set.add(value)
  map.set(key, set)
}

/**
 * Указатель воронок по сделкам `deals` (нужны `pipeline_id`, `person_id`, `org_id`; удалённые —
 * не в счёт) и персонам `persons` (нужны `id`, `org_id`).
 */
export function indexDeals(deals: Iterable<unknown>, persons: Iterable<unknown> = []): DealIndex {
  const index: DealIndex = {
    persons: new Map(),
    organizations: new Map(),
    organizationPersons: new Map(),
  }
  for (const raw of deals) {
    const deal = parse(dealSchema, 'deal', raw)
    if (deal.is_deleted) continue
    if (deal.person_id) add(index.persons, deal.person_id, deal.pipeline_id)
    if (deal.org_id) add(index.organizations, deal.org_id, deal.pipeline_id)
  }
  for (const raw of persons) {
    const person = parse(personOrgSchema, 'person', raw)
    if (person.org_id) add(index.organizationPersons, person.org_id, person.id)
  }
  return index
}

/** id проекта по умолчанию (DEFAULT_PROJECT_CODE); нет такого проекта — ошибка. */
export async function defaultProjectId(db: Kysely<Database>): Promise<string> {
  const row = await db
    .selectFrom('project')
    .select('id')
    .where('code', '=', DEFAULT_PROJECT_CODE)
    .executeTakeFirst()
  if (!row) throw new Error(`нет проекта по умолчанию «${DEFAULT_PROJECT_CODE}»`)
  return row.id
}

/**
 * Копии записи Pipedrive `pipedriveId` по проектам: проект → id записи CRM по ссылке (запись
 * могла уйти из базы очисткой корзины — ссылка остаётся). Ссылки под RLS, поэтому каждый
 * проект читается в своей транзакции.
 */
export async function linkedCopies(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
): Promise<Map<string, string>> {
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const copies = new Map<string, string>()
  for (const { id } of projects) {
    const linked = await withProject(db, id, (trx) => findLinked(trx, entity, pipedriveId))
    if (linked !== null) copies.set(id, linked)
  }
  return copies
}

/**
 * Проекты записи Pipedrive (В8): проекты маршрутов воронок её сделок по указателю `index` (из
 * архива; у организации — и проекты её персон) и проекты, где копия уже есть (в CRM её
 * поставили сделки прежних проходов). Ничего — проект по умолчанию. Без `index` (опрос
 * изменений) — только по CRM. Воронка без маршрута в счёт не идёт: её сделки — NO_ROUTE.
 */
export async function projectsOf(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<string[]> {
  // shortcut: проекты, маршруты и ссылки читаются на каждую запись (по транзакции на проект),
  // when первичная загрузка (тикет 15) упрётся во время — читать их один раз на проход.
  const projects = new Set((await linkedCopies(db, entity, pipedriveId)).keys())
  if (index) {
    const routes = new Map((await listRoutes(db)).map((r) => [r.pipedrivePipelineId, r.projectId]))
    const viaDeals = (pipelines: ReadonlySet<number> | undefined) => {
      const found = new Set<string>()
      for (const pipeline of pipelines ?? []) {
        const project = routes.get(pipeline)
        if (project) found.add(project)
      }
      return found
    }
    const fallback = await defaultProjectId(db)
    if (entity === 'contact') {
      for (const p of viaDeals(index.persons.get(pipedriveId))) projects.add(p)
    } else {
      for (const p of viaDeals(index.organizations.get(pipedriveId))) projects.add(p)
      // Персона без сделок — в проекте по умолчанию, и её организация — там же.
      for (const person of index.organizationPersons.get(pipedriveId) ?? []) {
        const own = viaDeals(index.persons.get(person))
        for (const p of own.size > 0 ? own : [fallback]) projects.add(p)
      }
    }
  }
  if (projects.size === 0) projects.add(await defaultProjectId(db))
  return [...projects].sort()
}

/** Пользователи и поля, которые нужны записи организаций и контактов. */
export interface PartySyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сущности (`fetchPdFields`, fields.ts): ключ → поле. */
  fields: ReadonlyMap<string, PdField>
}

/**
 * Что стало с копией в проекте: `created`, `updated`; `unchanged` — `update_time` не новее;
 * `trashed` — удалена в Pipedrive, копия в корзине; `skipped` — удалена в Pipedrive, копии нет;
 * `blocked` — блокирующая проблема (ответственный не сопоставлен), копия не тронута.
 */
export type PartyOutcome = 'created' | 'updated' | 'unchanged' | 'trashed' | 'skipped' | 'blocked'

export interface PartyWrite {
  projectId: string
  /** id копии в проекте; null — копии нет. */
  id: string | null
  outcome: PartyOutcome
}

/** Проблемы прохода записи: открыть и закрыть после транзакции. */
interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
  unmappedFields: string[]
}

const newIssues = (): PendingIssues => ({ raise: [], resolve: [], unmappedFields: [] })

async function flushIssues(
  db: Kysely<Database>,
  projectId: string,
  entity: PartyEntity,
  issues: PendingIssues,
): Promise<void> {
  for (const key of issues.resolve) await resolveIssue(db, key)
  for (const issue of issues.raise) await raiseIssue(db, issue)
  await raiseUnmappedFields(db, projectId, entity, issues.unmappedFields)
}

/**
 * Владелец копии в проекте транзакции: участник, соответствующий ответственному Pipedrive.
 * `blocked` — пользователя нельзя сопоставить (UNKNOWN_USER): копию не писать.
 */
async function resolveOwner(
  trx: Transaction<Database>,
  projectId: string,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
  issues: PendingIssues,
): Promise<{ ownerId: string | null; blocked: boolean }> {
  if (ownerPipedriveId === null) return { ownerId: null, blocked: false }
  const user = users.get(ownerPipedriveId)
  if (!user) {
    // upsertUser не сопоставил пользователя (нет email) — проблема аккаунта.
    issues.raise.push({
      entity: 'user',
      pipedriveId: ownerPipedriveId,
      projectId: null,
      code: 'UNKNOWN_USER',
      blocking: true,
    })
    return { ownerId: null, blocked: true }
  }
  const member = await ensureMember(trx, projectId, user)
  if (member.issue) issues.raise.push(member.issue)
  if (member.userId === null) return { ownerId: null, blocked: true }
  const key = { entity: 'user', pipedriveId: ownerPipedriveId, projectId }
  issues.resolve.push({ ...key, code: 'UNKNOWN_USER' })
  // Участие отключено или пользователь снова активен — проблема больше не о чем.
  if (member.issue?.code !== 'MEMBER_NOT_DISABLED') {
    issues.resolve.push({ ...key, code: 'MEMBER_NOT_DISABLED' })
  }
  return { ownerId: member.userId, blocked: false }
}

/** Текущий проект транзакции (политика RLS `pipedrive_unmapped` требует того же). */
const currentProject = sql<string>`nullif(current_setting('app.project_id', true), '')::uuid`

/** `pipedrive_unmapped.data[STANDARD_FIELDS_KEY]` записи: заменяет целиком; пусто — убирает. */
async function writeStandardUnmapped(
  trx: Transaction<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  unmapped: Record<string, unknown>,
): Promise<void> {
  const entityId = String(pipedriveId)
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${STANDARD_FIELDS_KEY}::text`, updated_at: sql`now()` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', entityId)
      .where(sql<boolean>`data ? ${STANDARD_FIELDS_KEY}::text`)
      .execute()
    return
  }
  await trx
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: currentProject,
      entity_type: entity,
      entity_id: entityId,
      data: JSON.stringify({ [STANDARD_FIELDS_KEY]: unmapped }),
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'entity_type', 'entity_id']).doUpdateSet({
        data: sql`pipedrive_unmapped.data || excluded.data`,
        updated_at: sql`now()`,
      }),
    )
    .execute()
}

/** Копия по ссылке: строка или null (ссылки нет или запись стёрта очисткой корзины). */
async function linkedRow(trx: Transaction<Database>, entity: PartyEntity, pipedriveId: number) {
  const linkedId = await findLinked(trx, entity, pipedriveId)
  if (linkedId === null) return { linkedId, row: null }
  const row =
    entity === 'contact'
      ? await trx
          .selectFrom('contact')
          .select(['id', 'updated_at', 'deleted_at', 'organization_id'])
          .where('id', '=', linkedId)
          .forUpdate()
          .executeTakeFirst()
      : await trx
          .selectFrom('organization')
          .select(['id', 'updated_at', 'deleted_at', sql<null>`null`.as('organization_id')])
          .where('id', '=', linkedId)
          .forUpdate()
          .executeTakeFirst()
  return { linkedId, row: row ?? null }
}

/** Новая копия связывается: ссылка стёртой записи переводится на неё. */
async function linkCopy(
  trx: Transaction<Database>,
  entity: PartyEntity,
  id: string,
  pipedriveId: number,
  staleLink: boolean,
): Promise<void> {
  if (staleLink) await relink(trx, entity, id, pipedriveId)
  else await link(trx, entity, id, pipedriveId)
}

/** Копия — в корзину (без автора: удалила синхронизация). Уже в корзине — без изменений. */
async function trashRow(trx: Transaction<Database>, entity: PartyEntity, id: string) {
  const result =
    entity === 'contact'
      ? await trx
          .updateTable('contact')
          .set({ deleted_at: sql`now()`, deleted_by: null })
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
      : await trx
          .updateTable('organization')
          .set({ deleted_at: sql`now()`, deleted_by: null })
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
  return Number(result.numUpdatedRows) > 0
}

const isNewer = (pd: Date, stored: Date | string) => pd.getTime() > new Date(stored).getTime()

/**
 * Пишет организацию Pipedrive `raw` (запись `/api/v2/organizations`) в проекты `projectIds`
 * (`projectsOf`): в каждом проекте — своя транзакция `withSyncProject`, затем проблемы.
 */
export async function upsertOrganization(
  ctx: PartySyncContext,
  raw: unknown,
  projectIds: readonly string[],
): Promise<PartyWrite[]> {
  const pd = toOrganization(raw)
  const writes: PartyWrite[] = []
  for (const projectId of projectIds) {
    const issues = newIssues()
    const write = await withSyncProject(ctx.db, projectId, async (trx) => {
      const { linkedId, row } = await linkedRow(trx, 'organization', pd.pipedriveId)
      if (row && !isNewer(pd.updatedAt, row.updated_at))
        return { id: row.id, outcome: 'unchanged' as const }
      if (pd.deleted) {
        if (!row) return { id: null, outcome: 'skipped' as const }
        await trashRow(trx, 'organization', row.id)
        return { id: row.id, outcome: 'trashed' as const }
      }
      const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' as const }
      const mapped = await mapCustomValues(trx, 'organization', raw, ctx.fields)
      issues.unmappedFields.push(...mapped.unmappedFields)
      const values = {
        name: pd.name,
        address: pd.address,
        owner_id: owner.ownerId,
        custom: JSON.stringify(mapped.custom),
      }
      let id: string
      if (row) {
        id = row.id
        await trx
          .updateTable('organization')
          .set({ ...values, deleted_at: null, deleted_by: null })
          .where('id', '=', id)
          .execute()
      } else {
        const inserted = await trx
          .insertInto('organization')
          .values({ project_id: projectId, ...values })
          .returning('id')
          .executeTakeFirstOrThrow()
        id = inserted.id
        await linkCopy(trx, 'organization', id, pd.pipedriveId, linkedId !== null)
      }
      await writeStandardUnmapped(trx, 'organization', pd.pipedriveId, pd.unmapped)
      await applySourceTimes(trx, 'organization', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? ('updated' as const) : ('created' as const) }
    })
    await flushIssues(ctx.db, projectId, 'organization', issues)
    writes.push({ projectId, ...write })
  }
  return writes
}

/** Телефоны и email копии — как в Pipedrive (основной — первым); поиск дублей не зовётся. */
async function replaceKeys(
  trx: Transaction<Database>,
  projectId: string,
  contactId: string,
  pd: PdPerson,
): Promise<void> {
  await trx.deleteFrom('contact_phone').where('contact_id', '=', contactId).execute()
  await trx.deleteFrom('contact_email').where('contact_id', '=', contactId).execute()
  if (pd.phones.length > 0) {
    await trx
      .insertInto('contact_phone')
      .values(
        pd.phones.map((phone, i) => ({
          project_id: projectId,
          contact_id: contactId,
          phone,
          is_primary: i === 0,
        })),
      )
      .execute()
  }
  if (pd.emails.length > 0) {
    await trx
      .insertInto('contact_email')
      .values(
        pd.emails.map((email, i) => ({
          project_id: projectId,
          contact_id: contactId,
          email,
          is_primary: i === 0,
        })),
      )
      .execute()
  }
}

/**
 * Организация контакта в проекте транзакции — по ссылке. Её копии в проекте ещё нет — без
 * организации и проблема PENDING_LINK (не блокирующая): следующий проход досвяжет.
 */
async function contactOrganization(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdPerson,
  issues: PendingIssues,
): Promise<string | null> {
  const key = {
    entity: ISSUE_ENTITY.contact,
    pipedriveId: pd.pipedriveId,
    projectId,
    code: PENDING_LINK,
  }
  if (pd.organizationPipedriveId === null) {
    issues.resolve.push(key)
    return null
  }
  const { row } = await linkedRow(trx, 'organization', pd.organizationPipedriveId)
  if (row) issues.resolve.push(key)
  else issues.raise.push({ ...key, blocking: false })
  return row?.id ?? null
}

/**
 * Пишет персону Pipedrive `raw` (запись `/api/v2/persons`) в проекты `projectIds`
 * (`projectsOf`): в каждом проекте — своя транзакция `withSyncProject`, затем проблемы.
 * Организации пишутся раньше контактов (spec.md, порядок зависимостей).
 */
export async function upsertContact(
  ctx: PartySyncContext,
  raw: unknown,
  projectIds: readonly string[],
): Promise<PartyWrite[]> {
  const pd = toPerson(raw)
  const writes: PartyWrite[] = []
  for (const projectId of projectIds) {
    const issues = newIssues()
    const write = await withSyncProject(ctx.db, projectId, async (trx) => {
      const { linkedId, row } = await linkedRow(trx, 'contact', pd.pipedriveId)
      if (row && !isNewer(pd.updatedAt, row.updated_at)) {
        // Та же версия, но организации в проекте раньше не было (PENDING_LINK) — досвязать.
        if (!pd.deleted && row.organization_id === null && pd.organizationPipedriveId !== null) {
          const organizationId = await contactOrganization(trx, projectId, pd, issues)
          if (organizationId !== null) {
            await trx
              .updateTable('contact')
              .set({ organization_id: organizationId })
              .where('id', '=', row.id)
              .execute()
          }
        }
        return { id: row.id, outcome: 'unchanged' as const }
      }
      if (pd.deleted) {
        if (!row) return { id: null, outcome: 'skipped' as const }
        await trashRow(trx, 'contact', row.id)
        return { id: row.id, outcome: 'trashed' as const }
      }
      const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' as const }
      const organizationId = await contactOrganization(trx, projectId, pd, issues)
      const mapped = await mapCustomValues(trx, 'contact', raw, ctx.fields)
      issues.unmappedFields.push(...mapped.unmappedFields)
      const values = {
        first_name: pd.firstName,
        last_name: pd.lastName,
        organization_id: organizationId,
        owner_id: owner.ownerId,
        custom: JSON.stringify(mapped.custom),
      }
      let id: string
      if (row) {
        id = row.id
        await trx
          .updateTable('contact')
          .set({ ...values, deleted_at: null, deleted_by: null })
          .where('id', '=', id)
          .execute()
      } else {
        const inserted = await trx
          .insertInto('contact')
          .values({ project_id: projectId, ...values })
          .returning('id')
          .executeTakeFirstOrThrow()
        id = inserted.id
        await linkCopy(trx, 'contact', id, pd.pipedriveId, linkedId !== null)
      }
      await replaceKeys(trx, projectId, id, pd)
      await writeStandardUnmapped(trx, 'contact', pd.pipedriveId, pd.unmapped)
      await applySourceTimes(trx, 'contact', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? ('updated' as const) : ('created' as const) }
    })
    await flushIssues(ctx.db, projectId, 'contact', issues)
    writes.push({ projectId, ...write })
  }
  return writes
}

/**
 * Удаление в Pipedrive (тикет 16; spec.md, «Конфликты»): копии записи во всех проектах — в
 * корзину, ссылка остаётся. Не стирает: окончательно запись сотрёт очистка корзины через 30
 * дней (`trash-purge`, apps/api/src/jobs/jobs.ts). Возвращает проекты, где копия ушла в корзину.
 */
export async function trashLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
): Promise<string[]> {
  const trashed: string[] = []
  for (const [projectId, id] of await linkedCopies(db, entity, pipedriveId)) {
    const done = await withSyncProject(db, projectId, (trx) => trashRow(trx, entity, id))
    if (done) trashed.push(projectId)
  }
  return trashed
}

/**
 * Объединение в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте с копией проигравшей
 * `loserPipedriveId` её ссылка переводится на копию победителя `winnerPipedriveId`, проигравшая —
 * в корзину. Копии победителя в проекте нет — копия проигравшей становится его копией (ссылка
 * победителя на неё) и остаётся живой: её сделки и заметки в проекте не теряются.
 */
export async function mergeLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  loserPipedriveId: number,
  winnerPipedriveId: number,
): Promise<void> {
  if (loserPipedriveId === winnerPipedriveId) return
  for (const projectId of (await linkedCopies(db, entity, loserPipedriveId)).keys()) {
    await withSyncProject(db, projectId, async (trx) => {
      const { row: loser } = await linkedRow(trx, entity, loserPipedriveId)
      const { row: winner } = await linkedRow(trx, entity, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        await relink(trx, entity, winner.id, loserPipedriveId)
        await trashRow(trx, entity, loser.id)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, entity, winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        // shortcut: номер Pipedrive у копии показывается по самой ранней ссылке — останется номер
        // проигравшей, when владелец увидит в карточке «чужой» номер — сдвинуть ссылку победителя
        // первой (функция в links.ts).
        await relink(trx, entity, loser.id, winnerPipedriveId)
      }
    })
  }
}
