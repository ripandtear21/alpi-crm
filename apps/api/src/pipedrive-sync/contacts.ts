import { type Database, withProject } from '@alpi/db'
import { normalizeEmail, normalizePhone } from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { mapCustomValues, type PdField, raiseUnmappedFields } from './fields.ts'
import {
  findLinked,
  PIPEDRIVE_SOURCE,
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
//   (ensureMember, users.ts), отключённый в Pipedrive — отключённым участником. Участие
//   заводят только сделки записи и проект по умолчанию записи, которая больше никуда не
//   попала; там пользователя нельзя сопоставить (UNKNOWN_USER, блокирующая) — копия не пишется
//   и не меняется. В проектах, куда запись попала иначе (организация — через персон, уже
//   существующая копия), владелец — только уже существующий участник, иначе копия без
//   владельца; несопоставимый ответственный там прежнего владельца не меняет (ProjectTarget).
// - Удаление перенесённого id Pipedrive (проигравшего при объединении) снимает только его
//   ссылку; удаление основного id кладёт копию в корзину (unlinkMerged).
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

const personOrgSchema = z.object({
  id: pipedriveId,
  org_id: pipedriveId.nullish(),
  is_deleted: z.boolean().nullish(),
})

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
    // Фамилия в имени и в фамилии сразу не повторяется.
    first = fit(pd.name?.trim() ? pd.name : pd.last_name, PERSON_NAME_MAX)
    last = { value: null, overflow: false }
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
    if (person.org_id && !person.is_deleted) {
      add(index.organizationPersons, person.org_id, person.id)
    }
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
 * Проект записи и можно ли там заводить участие для её владельца. `addOwnerMember: false` —
 * владелец ставится, только если ответственный уже участник проекта (иначе копия без владельца):
 * новое участие даёт менеджеру общую очередь сделок проекта (deals/scope.ts), поэтому его
 * заводят только сделки записи или проект по умолчанию записи, которая больше никуда не попала.
 */
export interface ProjectTarget {
  projectId: string
  addOwnerMember: boolean
}

/**
 * Проекты записи Pipedrive (В8) с правом завести участие владельцу:
 * - проекты маршрутов воронок её сделок по указателю `index` (из архива) — да;
 * - у организации — проекты её персон (их сделок; персона без сделок — проект по умолчанию) —
 *   нет: организация попала туда только ради копии контакта;
 * - проекты, где копия уже есть (её поставили прежние проходы), — нет;
 * - запись больше никуда не попала — проект по умолчанию, да.
 * Без `index` (опрос изменений) — только копии в CRM. Воронка без маршрута в счёт не идёт: её
 * сделки — NO_ROUTE.
 */
export async function projectTargets(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<ProjectTarget[]> {
  // shortcut: проекты, маршруты и ссылки читаются на каждую запись (по транзакции на проект),
  // when первичная загрузка (тикет 15) упрётся во время — читать их один раз на проход.
  const targets = new Map<string, boolean>()
  const put = (projectId: string, addOwnerMember: boolean) =>
    targets.set(projectId, (targets.get(projectId) ?? false) || addOwnerMember)
  for (const projectId of (await linkedCopies(db, entity, pipedriveId)).keys()) {
    put(projectId, false)
  }
  let fallback: string | undefined
  const defaultProject = async () => {
    fallback ??= await defaultProjectId(db)
    return fallback
  }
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
    const own = viaDeals(
      entity === 'contact' ? index.persons.get(pipedriveId) : index.organizations.get(pipedriveId),
    )
    for (const projectId of own) put(projectId, true)
    if (entity === 'organization') {
      for (const person of index.organizationPersons.get(pipedriveId) ?? []) {
        const viaPerson = viaDeals(index.persons.get(person))
        // Персона без сделок — в проекте по умолчанию, и её организация — там же.
        for (const projectId of viaPerson.size > 0 ? viaPerson : [await defaultProject()]) {
          put(projectId, false)
        }
      }
    }
  }
  // Проект по умолчанию даёт право на участие, только когда запись больше никуда не попала: если
  // он уже в списке через персону или старую копию, участие там не заводится.
  if (targets.size === 0) put(await defaultProject(), true)
  return [...targets]
    .map(([projectId, addOwnerMember]) => ({ projectId, addOwnerMember }))
    .sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0))
}

/** Проекты записи (`projectTargets`) без признака участия. */
export async function projectsOf(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<string[]> {
  return (await projectTargets(db, entity, pipedriveId, index)).map((t) => t.projectId)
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
 * `unlinked` — удалена в Pipedrive, но копию держат другие id (объединение): снята только ссылка;
 * `blocked` — блокирующая проблема (ответственный не сопоставлен), копия не тронута.
 */
export type PartyOutcome =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'trashed'
  | 'skipped'
  | 'unlinked'
  | 'blocked'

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
 * `addMember: false` (ProjectTarget) — участие не заводится и проблем нет: владелец — только
 * уже существующий участник этого пользователя, иначе копия без владельца. Ответственного
 * нельзя сопоставить (нет учётной записи, конфликт ссылки) — `ownerId` undefined: прежний
 * владелец копии остаётся (у новой копии — без владельца).
 */
async function resolveOwner(
  trx: Transaction<Database>,
  projectId: string,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
  issues: PendingIssues,
  addMember: boolean,
): Promise<{ ownerId: string | null | undefined; blocked: boolean }> {
  if (ownerPipedriveId === null) return { ownerId: null, blocked: false }
  const user = users.get(ownerPipedriveId)
  if (!addMember) {
    if (!user) return { ownerId: undefined, blocked: false }
    // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
    // ensureMember называет UNKNOWN_USER: владельца не меняем.
    const linked = await findLinked(trx, 'user', ownerPipedriveId)
    if (linked !== null && linked !== user.userId) return { ownerId: undefined, blocked: false }
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .executeTakeFirst()
    return { ownerId: member ? user.userId : null, blocked: false }
  }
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
          .select(['id', 'updated_at', 'deleted_at', 'owner_id', 'organization_id'])
          .where('id', '=', linkedId)
          .forUpdate()
          .executeTakeFirst()
      : await trx
          .selectFrom('organization')
          .select([
            'id',
            'updated_at',
            'deleted_at',
            'owner_id',
            sql<null>`null`.as('organization_id'),
          ])
          .where('id', '=', linkedId)
          .forUpdate()
          .executeTakeFirst()
  return { linkedId, row: row ?? null }
}

/** Другие id Pipedrive копии `id` (после объединения у неё их несколько). */
async function otherPipedriveIds(
  trx: Transaction<Database>,
  entity: PartyEntity,
  id: string,
  pipedriveId: number,
): Promise<string[]> {
  const rows = await trx
    .selectFrom('external_link')
    .select('external_id')
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', id)
    .where('external_id', '<>', String(pipedriveId))
    .execute()
  return rows.map((r) => r.external_id)
}

/** Снимает ссылку id Pipedrive в проекте транзакции; копия остаётся. */
async function unlink(trx: Transaction<Database>, entity: PartyEntity, pipedriveId: number) {
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', String(pipedriveId))
    .execute()
}

/** Проблема PENDING_LINK персоны в проекте больше не о чем (персона удалена или слита). */
function resolvePending(
  issues: PendingIssues,
  entity: PartyEntity,
  pipedriveId: number,
  projectId: string,
) {
  if (entity !== 'contact') return
  issues.resolve.push({ entity: ISSUE_ENTITY.contact, pipedriveId, projectId, code: PENDING_LINK })
}

/**
 * id Pipedrive удалён. Если он не основной id копии (перенесённый: проигравший при объединении),
 * снимается только его ссылка — копию держит основной id. Основной — тот, чей номер показывает
 * карточка (`pipedriveIds`, тикет 03: самая ранняя ссылка, затем меньший номер); его удаление
 * кладёт копию в корзину, перенесённые ссылки её не спасают (их снимает `unlinkAbsorbed`).
 * Возвращает, снята ли только ссылка.
 */
async function unlinkMerged(
  trx: Transaction<Database>,
  entity: PartyEntity,
  id: string,
  pipedriveId: number,
): Promise<boolean> {
  const primary = (await pipedriveIds(trx, entity, [id])).get(id)
  if (primary === undefined || primary === pipedriveId) return false
  await unlink(trx, entity, pipedriveId)
  return true
}

/**
 * Удалён основной id копии: снимаются ссылки перенесённых в неё id. Иначе после восстановления
 * основного id в Pipedrive сверка удаления проигравшего нашла бы ту же копию по старой ссылке.
 */
async function unlinkAbsorbed(
  trx: Transaction<Database>,
  entity: PartyEntity,
  id: string,
  pipedriveId: number,
) {
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', id)
    .where('external_id', '<>', String(pipedriveId))
    .execute()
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

/** Итог записи в одном проекте. */
type CopyWrite = Omit<PartyWrite, 'projectId'>

/**
 * Запись удалена в Pipedrive (`is_deleted`) — в проекте транзакции. Удалён перенесённый id
 * копии (проигравший при объединении) — снимается только его ссылка (`unlinkMerged`). Иначе,
 * если удаление новее копии, — копия в корзину, и её `updated_at` = `update_time` удаления:
 * более старая живая версия её из корзины не вернёт.
 */
async function deletedInPipedrive(
  trx: Transaction<Database>,
  entity: PartyEntity,
  projectId: string,
  pd: PartyBase,
  row: { id: string; updated_at: Date | string } | null,
  issues: PendingIssues,
): Promise<CopyWrite> {
  resolvePending(issues, entity, pd.pipedriveId, projectId)
  if (!row) return { id: null, outcome: 'skipped' }
  if (await unlinkMerged(trx, entity, row.id, pd.pipedriveId)) {
    return { id: row.id, outcome: 'unlinked' }
  }
  if (!isNewer(pd.updatedAt, row.updated_at)) return { id: row.id, outcome: 'unchanged' }
  await trashRow(trx, entity, row.id)
  await unlinkAbsorbed(trx, entity, row.id, pd.pipedriveId)
  await applySourceTimes(trx, entity, row.id, { updated_at: pd.updatedAt })
  return { id: row.id, outcome: 'trashed' }
}

/**
 * Та же версия Pipedrive, но копия без владельца, а в этом проекте участие уже можно завести
 * (у записи появились здесь свои сделки): владелец ставится, `updated_at` не меняется. Копия в
 * корзине не трогается: участие ради записи, которую удалили, не заводится.
 */
async function fillMissingOwner(
  trx: Transaction<Database>,
  entity: PartyEntity,
  target: ProjectTarget,
  row: { id: string; owner_id: string | null; deleted_at: Date | string | null },
  pd: PartyBase,
  users: ReadonlyMap<number, SyncedUser>,
  issues: PendingIssues,
): Promise<void> {
  if (row.deleted_at !== null || row.owner_id !== null) return
  if (!target.addOwnerMember || pd.ownerPipedriveId === null) return
  const owner = await resolveOwner(trx, target.projectId, pd.ownerPipedriveId, users, issues, true)
  if (!owner.ownerId) return
  if (entity === 'contact') {
    await trx
      .updateTable('contact')
      .set({ owner_id: owner.ownerId })
      .where('id', '=', row.id)
      .execute()
  } else {
    await trx
      .updateTable('organization')
      .set({ owner_id: owner.ownerId })
      .where('id', '=', row.id)
      .execute()
  }
}

/**
 * Пишет организацию Pipedrive `raw` (запись `/api/v2/organizations`) в проекты `targets`
 * (`projectTargets`: проект и право завести участие владельцу): в каждом проекте — своя
 * транзакция `withSyncProject`, затем проблемы.
 */
export async function upsertOrganization(
  ctx: PartySyncContext,
  raw: unknown,
  targets: readonly ProjectTarget[],
): Promise<PartyWrite[]> {
  const pd = toOrganization(raw)
  const writes: PartyWrite[] = []
  for (const target of targets) {
    const { projectId, addOwnerMember } = target
    const issues = newIssues()
    const write = await withSyncProject(ctx.db, projectId, async (trx): Promise<CopyWrite> => {
      const { row } = await linkedRow(trx, 'organization', pd.pipedriveId)
      if (pd.deleted) {
        return deletedInPipedrive(trx, 'organization', projectId, pd, row, issues)
      }
      if (row && !isNewer(pd.updatedAt, row.updated_at)) {
        await fillMissingOwner(trx, 'organization', target, row, pd, ctx.users, issues)
        return { id: row.id, outcome: 'unchanged' }
      }
      const owner = await resolveOwner(
        trx,
        projectId,
        pd.ownerPipedriveId,
        ctx.users,
        issues,
        addOwnerMember,
      )
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }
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
        // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины запись — переводится.
        await relink(trx, 'organization', id, pd.pipedriveId)
      }
      await writeStandardUnmapped(trx, 'organization', pd.pipedriveId, pd.unmapped)
      await applySourceTimes(trx, 'organization', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? 'updated' : 'created' }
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
 * Пишет персону Pipedrive `raw` (запись `/api/v2/persons`) в проекты `targets`
 * (`projectTargets`: проект и право завести участие владельцу): в каждом проекте — своя
 * транзакция `withSyncProject`, затем проблемы. Организации пишутся раньше контактов
 * (spec.md, порядок зависимостей).
 */
export async function upsertContact(
  ctx: PartySyncContext,
  raw: unknown,
  targets: readonly ProjectTarget[],
): Promise<PartyWrite[]> {
  const pd = toPerson(raw)
  const writes: PartyWrite[] = []
  for (const target of targets) {
    const { projectId, addOwnerMember } = target
    const issues = newIssues()
    const write = await withSyncProject(ctx.db, projectId, async (trx): Promise<CopyWrite> => {
      const { row } = await linkedRow(trx, 'contact', pd.pipedriveId)
      if (pd.deleted) return deletedInPipedrive(trx, 'contact', projectId, pd, row, issues)
      if (row && !isNewer(pd.updatedAt, row.updated_at)) {
        await fillMissingOwner(trx, 'contact', target, row, pd, ctx.users, issues)
        // Та же версия, но организации в проекте раньше не было (PENDING_LINK) — досвязать.
        if (row.organization_id === null && pd.organizationPipedriveId !== null) {
          const organizationId = await contactOrganization(trx, projectId, pd, issues)
          if (organizationId !== null) {
            await trx
              .updateTable('contact')
              .set({ organization_id: organizationId })
              .where('id', '=', row.id)
              .execute()
          }
        }
        return { id: row.id, outcome: 'unchanged' }
      }
      const owner = await resolveOwner(
        trx,
        projectId,
        pd.ownerPipedriveId,
        ctx.users,
        issues,
        addOwnerMember,
      )
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }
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
        // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины запись — переводится.
        await relink(trx, 'contact', id, pd.pipedriveId)
      }
      await replaceKeys(trx, projectId, id, pd)
      await writeStandardUnmapped(trx, 'contact', pd.pipedriveId, pd.unmapped)
      await applySourceTimes(trx, 'contact', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? 'updated' : 'created' }
    })
    await flushIssues(ctx.db, projectId, 'contact', issues)
    writes.push({ projectId, ...write })
  }
  return writes
}

/**
 * Удаление в Pipedrive (тикет 16; spec.md, «Конфликты»): копии записи во всех проектах — в
 * корзину, ссылка удалённого id остаётся, ссылки перенесённых в копию id снимаются. Не стирает: окончательно запись сотрёт очистка корзины через 30
 * дней (`trash-purge`, apps/api/src/jobs/jobs.ts). Удалён перенесённый id копии (после
 * объединения id проигравшей ведёт на копию победителя) — снимается только его ссылка, копия
 * остаётся живой (unlinkMerged). Возвращает проекты, где копия ушла в корзину.
 */
export async function trashLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
): Promise<string[]> {
  const trashed: string[] = []
  for (const projectId of (await linkedCopies(db, entity, pipedriveId)).keys()) {
    const issues = newIssues()
    resolvePending(issues, entity, pipedriveId, projectId)
    const done = await withSyncProject(db, projectId, async (trx) => {
      const { row } = await linkedRow(trx, entity, pipedriveId)
      if (!row || (await unlinkMerged(trx, entity, row.id, pipedriveId))) return false
      const moved = await trashRow(trx, entity, row.id)
      await unlinkAbsorbed(trx, entity, row.id, pipedriveId)
      return moved
    })
    await flushIssues(db, projectId, entity, issues)
    if (done) trashed.push(projectId)
  }
  return trashed
}

/**
 * Объединение в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте с копией проигравшей
 * `loserPipedriveId` её ссылки (и id, слитые в неё раньше) переводятся на копию победителя
 * `winnerPipedriveId`, контакты организации-проигравшей — на организацию-победителя, проигравшая —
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
    const issues = newIssues()
    resolvePending(issues, entity, loserPipedriveId, projectId)
    await withSyncProject(db, projectId, async (trx) => {
      const { row: loser } = await linkedRow(trx, entity, loserPipedriveId)
      const { row: winner } = await linkedRow(trx, entity, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        const absorbed = await otherPipedriveIds(trx, entity, loser.id, loserPipedriveId)
        for (const pdId of [String(loserPipedriveId), ...absorbed]) {
          await relink(trx, entity, winner.id, pdId)
        }
        if (entity === 'organization') {
          await trx
            .updateTable('contact')
            .set({ organization_id: winner.id })
            .where('organization_id', '=', loser.id)
            .execute()
        }
        await trashRow(trx, entity, loser.id)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, entity, winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        await relink(trx, entity, loser.id, winnerPipedriveId)
        // Основным id копии становится победитель: его номер в карточке (pipedriveIds) и его
        // удаление кладёт копию в корзину. Ссылки проигравшей (и слитых в неё раньше) — позже
        // ссылки победителя: `clock_timestamp()` позже `now()` вставки, как в relink (links.ts).
        await trx
          .updateTable('external_link')
          .set({ created_at: sql`clock_timestamp()`, updated_at: sql`clock_timestamp()` })
          .where('entity_type', '=', entity)
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where('entity_id', '=', loser.id)
          .where('external_id', '<>', String(winnerPipedriveId))
          .execute()
      }
    })
    await flushIssues(db, projectId, entity, issues)
  }
}
