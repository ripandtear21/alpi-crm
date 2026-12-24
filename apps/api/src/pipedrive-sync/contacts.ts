import { type Database, withProject } from '@alpi/db'
import { cutText, MAX_JOB_TITLE_LENGTH, normalizeEmail, phoneText } from '@alpi/shared'
import { type Kysely, type RawBuilder, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { lockContactKeys } from '../contacts/contacts.ts'
import { MAX_KEYS, phoneRow } from '../contacts/phones.ts'
import { CONTACT_INFO_KEY, type ContactPipedriveInfo } from '../contacts/pipedrive-info.ts'
import { linkWebinarViews } from '../intake/webinar-link.ts'
import { OUT_OF_TRASH } from '../trash/mark.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { otherPersons, participantsOf } from './deal-participants.ts'
import { calendarDate } from './deals.ts'
import {
  fillCustomValues,
  mapCustomValues,
  type PdField,
  replaceUnmappedSection,
  STANDARD_FIELDS_KEY,
  unmappedFieldIssues,
  writeUnmappedSection,
} from './fields.ts'
import {
  flushIssues,
  INCOMPLETE_LIST,
  newIssues,
  PENDING_LABEL,
  PENDING_LINK,
  type PendingIssues,
  withIssues,
} from './issues.ts'
import {
  findLinked,
  PIPEDRIVE_SOURCE,
  type PipedriveIssueKey,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import {
  isNewer,
  optionalIdSchema,
  parse,
  pdTimes,
  pipedriveIdSchema,
  sameTime,
  timeSchema,
} from './pd-schema.ts'
import { listRoutes } from './routes.ts'
import {
  comesBack,
  mergeLinkedCopies,
  projectIds,
  projectsWithLink,
  type ReturnContext,
  restoreEdited,
  trashedBySync,
  trashOrUnlink,
  trashRow,
  unlinkAbsorbed,
  unlinkMerged,
} from './trash-links.ts'
import { ensureOwner, existingOwner, type SyncedUser } from './users.ts'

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
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` копии. Копию, которую
//   убрала в корзину сама синхронизация, возвращает и та же версия, а прочитанная по id — и более старая
//   (comesBack, trash-links.ts; тикет 39). Удалённую в CRM и слитую — нет.
// - Ответственный Pipedrive (`owner_id`) — владелец копии (`owner_id`): участник этого проекта
//   (ensureMember, users.ts), отключённый в Pipedrive — отключённым участником. Участие
//   заводят только сделки записи и проект по умолчанию записи, которая больше никуда не
//   попала; там пользователя нельзя сопоставить (UNKNOWN_USER, блокирующая) — копия не пишется
//   и не меняется. В проектах, куда запись попала иначе (организация — через персон, уже
//   существующая копия), владелец — только уже существующий участник, иначе копия без
//   владельца; несопоставимый ответственный там прежнего владельца не меняет (ProjectTarget).
// - Удаление перенесённого id Pipedrive (проигравшего при объединении) снимает только его
//   ссылку; удаление основного id кладёт копию в корзину (unlinkMerged, trash-links.ts).
// - Запись идёт мимо HTTP и сервиса контактов: без событий CRM (`webhook_event`), без журнала
//   (`change_log`) и без поиска дублей — пометку «возможный дубль» ставит только приём
//   регистраций. Время — из Pipedrive (`applySourceTimes`).
// - Телефон — как в Pipedrive, вместе с подписью: страна не подставляется, общий номер — у каждого
//   контакта (решение владельца 2026-12-24, crm-mvp/spec.md, 13.0.5; тикет 35).
// - Чему нет места в CRM (телефон без цифр, длиннее 100 знаков или сверх предела на контакт; email,
//   который не разбирается; имя или адрес длиннее предела), — в `pipedrive_unmapped` записи под ключом STANDARD_FIELDS_KEY; значения
//   пользовательских полей — там же под `custom_fields` (mapCustomValues, fields.ts).
// - Должность и день рождения — поля контакта; метки (названиями) и мессенджеры — раздел
//   CONTACT_INFO_KEY той же строки: его показывает блок «З Pipedrive» карточки (contacts/
//   pipedrive-info.ts). Приходят они в списке персон без дополнительного параметра, должность, день
//   рождения и мессенджеры — если в аккаунте включена синхронизация контактов
//   (https://developers.pipedrive.com/docs/api/v1/Persons, getPersons); названия меток — варианты
//   поля меток персоны в `personFields`, метка без названия — PENDING_LABEL. Негодный день рождения
//   контакту не мешает: он — в `pipedrive_unmapped` и в проблеме UNMAPPED_FIELD (STANDARD_DATES,
//   fields.ts). Тикет 36.
// - Проблемы поднимаются в транзакции записи копии (withIssues, issues.ts): без имён,
//   телефонов и email — только id и код.

/** Код проекта по умолчанию: сюда идут записи без сделок (решение владельца по В8). */
export const DEFAULT_PROJECT_CODE = 'alpi'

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
/** Предел столбца `contact_phone.label` (0075). */
const PHONE_LABEL_MAX = 100

// Записи Pipedrive v2: только нужные поля, остальное отбрасывается (схемы id и времени —
// pd-schema.ts; id пользователя, персоны и организации 0 и null у Pipedrive — «нет»).
const text = z.string().nullish()
const valueList = z
  .array(z.object({ value: text, primary: z.boolean().nullish(), label: text }))
  .nullish()

const organizationSchema = z.object({
  id: pipedriveIdSchema,
  name: text,
  owner_id: optionalIdSchema,
  address: z.union([z.string(), z.object({ value: text, formatted_address: text })]).nullish(),
  add_time: timeSchema,
  update_time: timeSchema,
  is_deleted: z.boolean().nullish(),
})

const personSchema = z.object({
  id: pipedriveIdSchema,
  name: text,
  first_name: text,
  last_name: text,
  owner_id: optionalIdSchema,
  org_id: optionalIdSchema,
  phones: valueList,
  emails: valueList,
  // Негодное здесь контакта не останавливает: разбирают contactInfo и toPerson.
  im: z.unknown().optional(),
  label_ids: z.unknown().optional(),
  job_title: z.unknown().optional(),
  birthday: z.unknown().optional(),
  add_time: timeSchema,
  update_time: timeSchema,
  is_deleted: z.boolean().nullish(),
})

const dealSchema = z.object({
  pipeline_id: pipedriveIdSchema,
  person_id: optionalIdSchema,
  org_id: optionalIdSchema,
  is_deleted: z.boolean().nullish(),
})

const leadPartiesSchema = z.object({
  person_id: optionalIdSchema,
  organization_id: optionalIdSchema,
})
const personOrgSchema = z.object({
  id: pipedriveIdSchema,
  org_id: optionalIdSchema,
  is_deleted: z.boolean().nullish(),
})

/** Строка без пробелов по краям, не длиннее `max`; пустая — null. Длиннее — `overflow`. */
function fit(
  value: string | null | undefined,
  max: number,
): { value: string | null; overflow: boolean } {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') return { value: null, overflow: false }
  if (trimmed.length <= max) return { value: trimmed, overflow: false }
  return { value: cutText(trimmed, max).trimEnd(), overflow: true }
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

export interface PdPhone {
  /** Как в Pipedrive, без пробелов по краям. */
  phone: string
  label: string | null
}

export interface PdPerson extends PartyBase {
  firstName: string
  lastName: string | null
  /** Основной — первым, не больше MAX_KEYS. */
  phones: PdPhone[]
  /** В нижнем регистре, основной — первым. */
  emails: string[]
  organizationPipedriveId: number | null
  jobTitle: string | null
  /** `ГГГГ-ММ-ДД`. */
  birthday: string | null
  /** Раздел CONTACT_INFO_KEY: только непустые части. */
  info: Partial<ContactPipedriveInfo>
}

/** Названия меток персон: id варианта Pipedrive → название (поле меток в `personFields`). */
export type PersonLabels = ReadonlyMap<number, string>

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
    ownerPipedriveId: pd.owner_id,
    ...pdTimes('organization', pd.id, pd.add_time, pd.update_time),
    deleted: pd.is_deleted === true,
    unmapped,
  }
}

/** Непустые телефоны или email персоны: основной Pipedrive — первым. */
function listed(list: z.infer<typeof valueList>): { value: string; label: string | null }[] {
  return [...(list ?? [])]
    .sort((a, b) => Number(b.primary === true) - Number(a.primary === true))
    .map((item) => ({ value: (item.value ?? '').trim(), label: item.label?.trim() || null }))
    .filter((item) => item.value !== '')
}

/** Email персоны без повторов; что не разбирается — в `rejected`. */
function toEmails(list: z.infer<typeof valueList>): { values: string[]; rejected: string[] } {
  const values: string[] = []
  const rejected: string[] = []
  for (const { value: raw } of listed(list)) {
    const value = normalizeEmail(raw)
    if (value === null) rejected.push(raw)
    else if (!values.includes(value)) values.push(value)
  }
  return { values, rejected }
}

/**
 * Телефоны персоны. В `rejected` — чего CRM не хранит: номер без цифр, длиннее предела или сверх
 * MAX_KEYS, подпись длиннее предела, вторая подпись того же номера. Подпись остаётся при номере.
 */
function toPhones(list: z.infer<typeof valueList>): { values: PdPhone[]; rejected: unknown[] } {
  const values: PdPhone[] = []
  const rejected: unknown[] = []
  for (const { value, label } of listed(list)) {
    const reject = () => rejected.push(label === null ? value : { value, label })
    const phone = phoneText(value)
    const fits = label !== null && label.length <= PHONE_LABEL_MAX ? label : null
    const known = values.find((item) => item.phone === phone)
    if (known) {
      known.label ??= fits
      if (label !== null && known.label !== label) reject()
    } else if (phone === null || values.length === MAX_KEYS) reject()
    else {
      values.push({ phone, label: fits })
      if (fits !== label) reject()
    }
  }
  return { values, rejected }
}

const messengerSchema = z.object({ value: z.string(), label: text.catch(null) })

/** Мессенджеры персоны (`im`): основной — первым; элемент не той формы или пустой пропускается. */
function toMessengers(im: unknown): ContactPipedriveInfo['messengers'] {
  const items = (Array.isArray(im) ? im : []).flatMap((item: unknown) => {
    const read = messengerSchema.safeParse(item)
    const primary = (item as { primary?: unknown } | null)?.primary === true
    return read.success ? [{ ...read.data, primary }] : []
  })
  return listed(items).map(({ value, label }) => ({ label, value }))
}

/** Персона Pipedrive v2 (`/api/v2/persons`) в вид CRM; `labels` — названия меток. */
export function toPerson(raw: unknown, labels: PersonLabels = new Map()): PdPerson {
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
  const phones = toPhones(pd.phones)
  const emails = toEmails(pd.emails)
  if (phones.rejected.length > 0) unmapped.phones = phones.rejected
  if (emails.rejected.length > 0) unmapped.emails = emails.rejected
  const jobTitle = fit(typeof pd.job_title === 'string' ? pd.job_title : null, MAX_JOB_TITLE_LENGTH)
  if (jobTitle.overflow) unmapped.job_title = pd.job_title
  const day = typeof pd.birthday === 'string' ? pd.birthday.trim() : pd.birthday
  const birthday = typeof day === 'string' ? calendarDate(day) : null
  if (day && birthday === null) unmapped.birthday = pd.birthday
  const labelIds: unknown[] = Array.isArray(pd.label_ids) ? [...new Set(pd.label_ids)] : []
  const names = labelIds.map((id) => labels.get(Number(id))?.trim() ?? '')
  // Метка без названия в справочнике: номер ждёт его (PENDING_LABEL) и показан не будет.
  const unnamed = labelIds.filter((_, i) => names[i] === '')
  if (unnamed.length > 0) unmapped.label_ids = unnamed
  const named = names.filter((name) => name !== '')
  const messengers = toMessengers(pd.im)
  return {
    pipedriveId: pd.id,
    firstName: first.value ?? `Pipedrive ${pd.id}`,
    lastName: last.value,
    phones: phones.values,
    emails: emails.values,
    organizationPipedriveId: pd.org_id ?? null,
    jobTitle: jobTitle.value,
    birthday,
    info: {
      ...(named.length > 0 ? { labels: named } : {}),
      ...(messengers.length > 0 ? { messengers } : {}),
    },
    ownerPipedriveId: pd.owner_id,
    ...pdTimes('person', pd.id, pd.add_time, pd.update_time),
    deleted: pd.is_deleted === true,
    unmapped,
  }
}

/** Воронки сделок записей Pipedrive (из архива первичной загрузки, тикет 15). */
export interface DealIndex {
  /** id персоны → id воронок её сделок. */
  persons: Map<number, ReadonlySet<number>>
  /** id организации → id воронок её сделок. */
  organizations: Map<number, ReadonlySet<number>>
  /** id персоны → id воронок сделок, где она — участник, а не основной контакт (тикет 36). */
  participants: Map<number, ReadonlySet<number>>
  /** id организации → id её персон. */
  organizationPersons: Map<number, Set<number>>
  /** id персон и организаций активных лидов: сами лиды — в проекте по умолчанию (leads.ts). */
  leadPersons: Set<number>
  leadOrganizations: Set<number>
  /**
   * Указатель построен по всем сделкам и персонам Pipedrive (загрузка, ночная сверка), а не по
   * изменённым (опрос, тикет 16). Не задан — неполный.
   */
  complete?: boolean
  /**
   * Чей дом (homeProjects) указатель знает: контакта — по сделкам, организации — по сделкам и персонам.
   * Списки к концу прохода отпущены, поэтому это записано здесь, а не спрашивается у них.
   */
  homes?: ReadonlySet<PartyEntity>
  /**
   * Открыта проблема INCOMPLETE_LIST: Pipedrive отдал не весь список сделок или персон. Новая запись без
   * видимых сделок может быть из любого проекта (projectTargets).
   */
  short?: boolean
  /** Сделки, которых Pipedrive не отдал ни в списке, ни по id (unreadPlaces). */
  unread?: UnreadPlaces
}

/** Места непрочитанных записей: в Pipedrive их не видно, а в CRM есть живые копии. */
export interface UnreadPlaces {
  /** id персоны и организации → проекты, где живы их непрочитанные сделки. */
  contact: ReadonlyMap<number, ReadonlySet<string>>
  organization: ReadonlyMap<number, ReadonlySet<string>>
  /** Непрочитанные персоны и их организации. */
  persons: readonly { id: number; org_id: number }[]
  /** У какой-то непрочитанной сделки копии в CRM нет: чья она, неизвестно. */
  lost: boolean
}

/** Собирает указатель запись за записью: сами сделки и персоны в памяти не остаются. */
export function dealIndexer() {
  const index: DealIndex = {
    persons: new Map(),
    organizations: new Map(),
    participants: new Map(),
    organizationPersons: new Map(),
    leadPersons: new Set(),
    leadOrganizations: new Set(),
  }
  // Разных наборов воронок — единицы, а персон — 150 тысяч: набор хранится один на всех.
  const shared = new Map<string, ReadonlySet<number>>()
  const add = (map: Map<number, ReadonlySet<number>>, key: number, pipeline: number) => {
    const known = map.get(key)
    if (known?.has(pipeline)) return
    const ids = [...(known ?? []), pipeline]
    const name = ids.join(',')
    const set = shared.get(name) ?? new Set(ids)
    shared.set(name, set)
    map.set(key, set)
  }
  return {
    index,
    /** Нужны `pipeline_id`, `person_id`, `org_id`; удалённая — не в счёт. */
    addDeal(raw: unknown): void {
      const deal = parse(dealSchema, 'deal', raw)
      if (deal.is_deleted) return
      if (deal.person_id) add(index.persons, deal.person_id, deal.pipeline_id)
      if (deal.org_id) add(index.organizations, deal.org_id, deal.pipeline_id)
    },
    /** Строка списка `deal_participants`. */
    addParticipants(raw: unknown): void {
      const record = participantsOf(raw)
      if (!record || record.pipeline_id === null) return
      for (const person of otherPersons(record)) add(index.participants, person, record.pipeline_id)
    },
    /** Нужны `id`, `org_id`. */
    addPerson(raw: unknown): void {
      const person = parse(personOrgSchema, 'person', raw)
      if (!person.org_id || person.is_deleted) return
      const persons = index.organizationPersons.get(person.org_id)
      if (persons) persons.add(person.id)
      else index.organizationPersons.set(person.org_id, new Set([person.id]))
    },
    /** Строка списка `leads`: нужны `person_id`, `organization_id`. */
    addLead(raw: unknown): void {
      const lead = parse(leadPartiesSchema, 'lead', raw)
      if (lead.person_id) index.leadPersons.add(lead.person_id)
      if (lead.organization_id) index.leadOrganizations.add(lead.organization_id)
    },
  }
}

/** Указатель воронок по сделкам `deals` и персонам `persons`. */
export function indexDeals(deals: Iterable<unknown>, persons: Iterable<unknown> = []): DealIndex {
  const { index, addDeal, addPerson } = dealIndexer()
  for (const raw of deals) addDeal(raw)
  for (const raw of persons) addPerson(raw)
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
 * Проект записи и можно ли там заводить участие для её владельца. `addOwnerMember: false` —
 * владелец ставится, только если ответственный уже участник проекта (иначе копия без владельца):
 * новое участие даёт менеджеру общую очередь сделок проекта (deals/scope.ts), поэтому его
 * заводят только сделки записи или проект по умолчанию записи, которая больше никуда не попала.
 */
export interface ProjectTarget {
  projectId: string
  addOwnerMember: boolean
}

/** Проекты воронок `pipelines` по маршрутам `routes` (воронка → проект). */
function routeProjects(
  routes: ReadonlyMap<number, string>,
  pipelines: ReadonlySet<number> | undefined,
): Set<string> {
  const found = new Set<string>()
  for (const pipeline of pipelines ?? []) {
    const project = routes.get(pipeline)
    if (project) found.add(project)
  }
  return found
}

/**
 * Проекты собственных сделок персоны или организации: по маршрутам воронок, а у сделки, которую Pipedrive не
 * отдал (DealIndex.unread), — где её копия в CRM.
 */
export function ownDealProjects(
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex,
  routes: ReadonlyMap<number, string>,
): Set<string> {
  const pipelines = entity === 'contact' ? index.persons : index.organizations
  const found = routeProjects(routes, pipelines.get(pipedriveId))
  for (const projectId of index.unread?.[entity].get(pipedriveId) ?? []) found.add(projectId)
  return found
}

/**
 * Проекты, где копия нужна чужим записям: сделкам, где персона — участник, и активному лиду персоны или
 * организации (`fallback` — проект по умолчанию: лиды там). У организации — и те, где нужны её персоны.
 */
export function neededProjects(
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex,
  routes: ReadonlyMap<number, string>,
  fallback: string,
): Set<string> {
  const persons =
    entity === 'contact' ? [pipedriveId] : [...(index.organizationPersons.get(pipedriveId) ?? [])]
  const projects = new Set(
    persons.flatMap((id) => [...routeProjects(routes, index.participants.get(id))]),
  )
  const ofLead =
    persons.some((id) => index.leadPersons.has(id)) ||
    (entity === 'organization' && index.leadOrganizations.has(pipedriveId))
  if (ofLead) projects.add(fallback)
  return projects
}

const routesOf = async (db: Kysely<Database>) =>
  new Map((await listRoutes(db)).map((r) => [r.pipedrivePipelineId, r.projectId]))

/** Проекты сделок записи: её собственных и, у организации, каждой её персоны (id Pipedrive → проекты). */
interface DealPlaces {
  own: ReadonlySet<string>
  persons: ReadonlyMap<number, ReadonlySet<string>>
}

/** DealPlaces по указателю `index` (списки Pipedrive). */
export function indexPlaces(
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex,
  routes: ReadonlyMap<number, string>,
): DealPlaces {
  const persons = entity === 'contact' ? [] : (index.organizationPersons.get(pipedriveId) ?? [])
  return {
    own: ownDealProjects(entity, pipedriveId, index, routes),
    persons: new Map(
      [...persons].map((id) => [id, ownDealProjects('contact', id, index, routes)] as const),
    ),
  }
}

/**
 * Проекты, где быть записи по её сделкам и сделкам её персон. Персона без сделок даёт организации проект
 * по умолчанию (`fallback`), только если её копия там есть или копий у неё ещё нет — тогда она туда и
 * попадёт. Персона из `away` (copiedElsewhere) его не даёт: последнюю её сделку «Франча» удалили, в ALPI её
 * нет, и копия организации собрала бы там чужие задачи и участие ответственного (тикет 39).
 */
export function placesOf(
  { own, persons }: DealPlaces,
  fallback: string,
  away: ReadonlySet<number>,
): Set<string> {
  const places = new Set(own)
  for (const [id, deals] of persons) {
    for (const projectId of deals) places.add(projectId)
    if (deals.size === 0 && !away.has(id)) places.add(fallback)
  }
  return places
}

/** Персоны из `persons` (id Pipedrive), чьи копии есть только в других проектах, а не в `fallback`. */
export async function copiedElsewhere(
  db: Kysely<Database>,
  persons: readonly number[],
  fallback: string,
): Promise<Set<number>> {
  const copiedIn = async (projectId: string, ids: readonly number[]) => {
    if (ids.length === 0) return []
    const { rows } = await withProject(db, projectId, (trx) =>
      sql<{ id: string }>`
        select external_id as id from external_link where entity_type = 'contact'
          and source = ${PIPEDRIVE_SOURCE} and external_id = any(${ids.map(String)}::text[])
      `.execute(trx),
    )
    return rows.map((row) => Number(row.id))
  }
  const away = new Set<number>()
  for (const projectId of persons.length > 0 ? await projectIds(db) : []) {
    if (projectId === fallback) continue
    for (const id of await copiedIn(projectId, persons)) away.add(id)
  }
  for (const id of await copiedIn(fallback, [...away])) away.delete(id)
  return away
}

/** placesOf одной записи: проект по умолчанию и копии спрашиваются, только когда есть персоны без сделок. */
async function readPlaces(db: Kysely<Database>, places: DealPlaces): Promise<Set<string>> {
  const idle = [...places.persons].filter(([, deals]) => deals.size === 0).map(([id]) => id)
  const fallback = idle.length > 0 ? await defaultProjectId(db) : ''
  return placesOf(places, fallback, await copiedElsewhere(db, idle, fallback))
}

/**
 * Места сделок и персон `ids`, которых Pipedrive не отдал ни в списке, ни по id (unlistedRecords,
 * reconcile.ts): без сделки «Франча» задачи её человека ушли бы в ALPI.
 */
export async function unreadPlaces(
  db: Kysely<Database>,
  ids: Record<'contact' | 'deal', ReadonlySet<number>>,
): Promise<UnreadPlaces> {
  const contact = new Map<number, Set<string>>()
  const organization = new Map<number, Set<string>>()
  const persons: { id: number; org_id: number }[] = []
  const deals = new Set<string>()
  const put = (places: Map<number, Set<string>>, id: string | null, projectId: string) => {
    if (id !== null) places.set(Number(id), (places.get(Number(id)) ?? new Set()).add(projectId))
  }
  /** Ссылка `as` на запись из столбца `column`. */
  const party = (as: string, type: PartyEntity, column: string) =>
    sql`left join external_link ${sql.table(as)} on ${sql.ref(`${as}.entity_type`)} = ${type}
      and ${sql.ref(`${as}.source`)} = ${PIPEDRIVE_SOURCE}
      and ${sql.ref(`${as}.entity_id`)} = ${sql.ref(column)}::text
      and ${sql.ref(`${as}.external_id`)} ~ '^[0-9]{1,15}$'`
  const texts = (set: ReadonlySet<number>) => [...set].map(String)
  for (const projectId of ids.contact.size + ids.deal.size > 0 ? await projectIds(db) : []) {
    await withProject(db, projectId, async (trx) => {
      if (ids.deal.size > 0) {
        const { rows } = await sql<{ id: string; person: string | null; org: string | null }>`
          select l.external_id as id, p.external_id as person, o.external_id as org
          from external_link l join deal d on d.id::text = l.entity_id and d.deleted_at is null
          ${party('p', 'contact', 'd.primary_contact_id')}
          ${party('o', 'organization', 'd.organization_id')}
          where l.entity_type = 'deal' and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = any(${texts(ids.deal)}::text[])`.execute(trx)
        for (const row of rows) {
          deals.add(row.id)
          put(contact, row.person, projectId)
          put(organization, row.org, projectId)
        }
      }
      if (ids.contact.size > 0) {
        const { rows } = await sql<{ id: string; org: string }>`
          select l.external_id as id, o.external_id as org
          from external_link l join contact c on c.id::text = l.entity_id and c.deleted_at is null
          ${party('o', 'organization', 'c.organization_id')}
          where l.entity_type = 'contact' and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = any(${texts(ids.contact)}::text[])
            and o.external_id is not null`.execute(trx)
        for (const row of rows) persons.push({ id: Number(row.id), org_id: Number(row.org) })
      }
    })
  }
  return { contact, organization, persons, lost: deals.size < ids.deal.size }
}

/**
 * Ссылки Pipedrive типа `type` у записей `ids` (подзапрос текстом). Массивом, а не соединением: id,
 * приведённый к тексту, под row-level security в условие индекса не попадает — читались бы все ссылки.
 */
const linksOf = (type: 'deal' | 'contact', ids: RawBuilder<unknown>) =>
  sql`select l.external_id, l.entity_id from external_link l where l.entity_type = ${type}
    and l.source = ${PIPEDRIVE_SOURCE} and l.entity_id = any(array(${ids}))`

/** Сделка `d` в Pipedrive есть: в CRM она не удалена или удалена только здесь (crmPlaces). */
const inPipedrive = sql`(d.deleted_at is null
  or (d.merged_into_id is null and not ${trashedBySync('deal', 'd')}))`

/** id контактов из `contacts` (подзапрос), у которых есть сделки Pipedrive, в проекте транзакции. */
async function withDeals(trx: Transaction<Database>, contacts: RawBuilder<unknown>) {
  const { rows } = await sql<{ contact: string }>`
    with d as materialized (
      select d.id::text as id, d.primary_contact_id::text as contact from deal d
      where d.primary_contact_id = any(array(${contacts})) and ${inPipedrive}
    )
    select distinct d.contact from d
      join (${linksOf('deal', sql`select id from d`)}) l on l.entity_id = d.id
  `.execute(trx)
  return new Set(rows.map((row) => row.contact))
}

/**
 * DealPlaces по сделкам в CRM — когда полного указателя нет (опрос). В счёт идут сделки Pipedrive, а не
 * лиды и участие: копия ради них (neededProjects) — чужая. Сделку, которую убрали в корзину в CRM, Pipedrive
 * ещё ведёт, и указатель её видит — она в счёт; убранная синхронизацией — нет.
 */
async function crmPlaces(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
): Promise<DealPlaces> {
  const own = new Set<string>()
  const persons = new Map<number, Set<string>>()
  for (const projectId of await projectsWithLink(db, entity, pipedriveId)) {
    await withProject(db, projectId, async (trx) => {
      const id = sql`${await findLinked(trx, entity, pipedriveId)}::uuid`
      if (entity === 'contact') {
        if ((await withDeals(trx, sql`select ${id}`)).size > 0) own.add(projectId)
        return
      }
      const deals = sql`select d.id::text from deal d where d.organization_id = ${id} and ${inPipedrive}`
      if ((await linksOf('deal', deals).execute(trx)).rows.length > 0) own.add(projectId)
      const people = (column: RawBuilder<unknown>) =>
        sql`select ${column} from contact c where c.organization_id = ${id} and c.deleted_at is null`
      const linked = await sql<{ external_id: string; entity_id: string }>`
        ${linksOf('contact', people(sql`c.id::text`))}`.execute(trx)
      const busy = await withDeals(trx, people(sql`c.id`))
      for (const person of linked.rows) {
        const key = Number(person.external_id)
        const places = persons.get(key) ?? new Set()
        if (busy.has(person.entity_id)) places.add(projectId)
        persons.set(key, places)
      }
    })
  }
  return { own, persons }
}

/** Проекты сделок записи по указателю (сделок её персон — тоже) → право завести участие владельцу. */
async function dealProjects(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex,
): Promise<Map<string, boolean>> {
  const { own, persons } = indexPlaces(entity, pipedriveId, index, await routesOf(db))
  // По неполному указателю опроса (тикет 16) «персона без сделок» не знаем: её сделки могли не попасть
  // в выборку изменённых — копия организации в проекте по умолчанию из-за неё не заводится.
  const known =
    index.complete === false ? new Map([...persons].filter(([, deals]) => deals.size > 0)) : persons
  const targets = await readPlaces(db, { own, persons: known })
  return new Map([...targets].map((projectId) => [projectId, own.has(projectId)]))
}

/** Где быть записи по её сделкам. */
export interface PartyHome {
  projects: ReadonlySet<string>
  /**
   * null — сделки известны все. Иначе они взяты из CRM, и подтверждены только эти проекты: в них сделки
   * видны. Проект по умолчанию мог быть назван лишь потому, что CRM сделку не приняла.
   */
  proven: ReadonlySet<string> | null
}

/** Дома записей одной порции и то, что мешает им верить. */
export interface PartyHomes {
  /**
   * Где быть контакту или организации по их сделкам: туда их записала бы загрузка в чистую базу. Копия
   * в другом проекте осталась с тех пор, как у записи не было там своих сделок (воронке ещё не задали
   * маршрут), или заведена ради участия и лида: задачу и заметку записи она к себе не уводит.
   */
  of(entity: PartyEntity, pipedriveId: number): Promise<PartyHome>
  /** Есть ли сделки, которых CRM не приняла (hasUnacceptedDeals): спрашивается один раз. */
  unaccepted(): Promise<boolean>
}

/**
 * PartyHomes по указателю `index`; чего он не знает (DealIndex.homes) — по сделкам в CRM. Заводится на
 * порцию записей, а не на весь проход: проблему, которую открыла прошлая порция, следующая учтёт.
 */
export function partyHomes(
  db: Kysely<Database>,
  index: () => Promise<DealIndex | null> = async () => null,
): PartyHomes {
  let unaccepted: Promise<boolean> | undefined
  return {
    async of(entity, pipedriveId) {
      const known = await index()
      return homeProjects(db, entity, pipedriveId, known?.homes?.has(entity) ? known : null)
    },
    unaccepted: () => (unaccepted ??= hasUnacceptedDeals(db)),
  }
}

/**
 * Дом записи (PartyHomes): правило одно у загрузки, опроса и сверки, разный только источник сделок —
 * полный указатель `index`, а без него (null) — CRM.
 */
export async function homeProjects(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<PartyHome> {
  const places = index
    ? indexPlaces(entity, pipedriveId, index, await routesOf(db))
    : await crmPlaces(db, entity, pipedriveId)
  const homes = await readPlaces(db, places)
  return {
    projects: homes.size > 0 ? homes : new Set([await defaultProjectId(db)]),
    proven: index
      ? null
      : new Set([places.own, ...places.persons.values()].flatMap((own) => [...own])),
  }
}

/**
 * Проект из `candidates`: один — он; несколько — проект по умолчанию (ALPI, defaultProjectId), если он
 * среди них, иначе первый; нет — null.
 */
export async function chooseProject(
  db: Kysely<Database>,
  candidates: readonly string[],
): Promise<string | null> {
  if (candidates.length <= 1) return candidates[0] ?? null
  const alpi = await defaultProjectId(db)
  return candidates.includes(alpi) ? alpi : (candidates[0] ?? null)
}

/**
 * Проект задачи или заметки контакта (организации) среди проектов `copies` с его живой копией: из
 * собственных проектов записи, а ни одного такого нет — из всех.
 *
 * Сделки известны не все (PartyHome.proven) — записанная остаётся в своём проекте `current`, если этот
 * проект не подтверждён или CRM держит непринятые сделки: и подтверждённый сделкой «Франч» неверен, когда
 * не принята сделка ALPI. Новая, пока непринятые есть, ждёт ночной сверки (null): уведённая в чужой проект
 * завела бы там участие ответственному (тикет 39).
 */
export async function homeProject(
  db: Kysely<Database>,
  copies: readonly string[],
  homes: PartyHomes | undefined,
  [entity, pipedriveId]: readonly [PartyEntity, number],
  current: string | null,
): Promise<string | null> {
  if (copies.length <= 1 || !homes) return chooseProject(db, copies)
  const { projects, proven } = await homes.of(entity, pipedriveId)
  const own = copies.filter((projectId) => projects.has(projectId))
  const chosen = await chooseProject(db, own.length > 0 ? own : copies)
  if (proven === null || chosen === null) return chosen
  const unaccepted = await homes.unaccepted()
  if (current !== null && copies.includes(current)) {
    return unaccepted || !proven.has(chosen) ? current : chosen
  }
  return unaccepted ? null : chosen
}

/**
 * Есть ли сделки, которых CRM не приняла: открытая блокирующая проблема сделки или неизвестный
 * ответственный. Чьи они, проблема не помнит. NO_ROUTE не в счёт: проекта у такой сделки нет.
 *
 * shortcut: сделка с ошибкой записи (EntityResult.failed) проблемы не оставляет и здесь не видна, when
 * такие ошибки начнут попадать в pipedrive_issue — считать и их.
 */
async function hasUnacceptedDeals(db: Kysely<Database>): Promise<boolean> {
  const unaccepted = sql`resolved_at is null and blocking and (
    entity = 'deal' and code <> 'NO_ROUTE' or entity = 'user' and code = 'UNKNOWN_USER')`
  for (const projectId of await projectIds(db)) {
    const { rows } = await withProject(db, projectId, (trx) =>
      sql`select 1 from pipedrive_issue where ${unaccepted} limit 1`.execute(trx),
    )
    if (rows.length > 0) return true
  }
  const { rows } = await sql`
    select 1 from pipedrive_account_issues() where ${unaccepted} limit 1
  `.execute(db)
  return rows.length > 0
}

/** Открыта ли проблема неполного списка (INCOMPLETE_LIST) — для DealIndex.short. */
export async function hasIncompleteList(db: Kysely<Database>): Promise<boolean> {
  const { rows } = await sql`
    select 1 from pipedrive_account_issues()
    where code = ${INCOMPLETE_LIST} and resolved_at is null limit 1
  `.execute(db)
  return rows.length > 0
}

/**
 * Проблема записи, отложенной до полного списка (projectTargets): копии нет ни в одном проекте, поэтому
 * проблема — аккаунта.
 */
const waitingKey = (entity: PartyEntity, pipedriveId: number): PipedriveIssueKey => ({
  entity: ISSUE_ENTITY[entity],
  pipedriveId,
  projectId: null,
  code: PENDING_LINK,
})
export const raiseWaiting = (db: Kysely<Database>, entity: PartyEntity, pipedriveId: number) =>
  raiseIssue(db, { ...waitingKey(entity, pipedriveId), blocking: true })
export const resolveWaiting = (db: Kysely<Database>, entity: PartyEntity, pipedriveId: number) =>
  resolveIssue(db, waitingKey(entity, pipedriveId))

/** id Pipedrive отложенных записей `entity` (raiseWaiting). */
export async function waitingParties(
  db: Kysely<Database>,
  entity: PartyEntity,
): Promise<Set<number>> {
  const { rows } = await sql<{ pipedrive_id: string }>`
    select pipedrive_id from pipedrive_account_issues()
    where entity = ${ISSUE_ENTITY[entity]} and code = ${PENDING_LINK} and resolved_at is null
  `.execute(db)
  return new Set(rows.map((row) => Number(row.pipedrive_id)))
}

/**
 * Проекты записи Pipedrive (В8) с правом завести участие владельцу:
 * - проекты маршрутов воронок её сделок по указателю `index` (из архива) — да;
 * - у организации — проекты её персон (их сделок; персона без сделок — проект по умолчанию, если её копия
 *   там есть или копий ещё нет, placesOf) — нет: организация попала туда только ради копии контакта;
 * - проекты сделок, где персона — участник, а не основной контакт, — нет; у организации — проекты
 *   сделок, где участвуют её персоны, — тоже нет. На остальные проекты записи они не влияют;
 * - запись активного лида (у организации — и лида её персоны) — ещё и проект по умолчанию, где лид, —
 *   нет: без копии там лид не записался бы (тикет 37);
 * - проекты, где копия уже есть (её поставили прежние проходы), — нет;
 * - запись больше никуда не попала — проект по умолчанию, да.
 * При неполном списке (DealIndex.short) у записи без копии и без видимых сделок проекта нет: её сделки могли
 * не прийти. Пустой список значит «отложить до полного» — и ради лида или участия её не заводят: по этой
 * единственной копии её задачи и лиды сочли бы здешними.
 * Порядок — по нему копии и пишутся, каждая своей транзакцией: сначала проект, куда попали бы задачи и
 * заметки записи (tasks.ts, notes.ts: свой, из своих — по умолчанию), потом остальные свои, потом
 * прочие. Загрузка, прерванная между копиями, не уведёт их в чужой проект.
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
  for (const projectId of await projectsWithLink(db, entity, pipedriveId)) {
    put(projectId, false)
  }
  let fallback: string | undefined
  const defaultProject = async () => {
    fallback ??= await defaultProjectId(db)
    return fallback
  }
  const own = index
    ? await dealProjects(db, entity, pipedriveId, index)
    : new Map<string, boolean>()
  for (const target of own) put(...target)
  if (targets.size === 0 && index?.short === true) return []
  // Проект по умолчанию даёт право на участие, только когда запись больше никуда не попала: если
  // он уже в списке через персону или старую копию, участие там не заводится.
  if (targets.size === 0) put(await defaultProject(), true)
  // Контакт без сделок (по полному указателю — загрузка, ночная сверка), чья единственная копия —
  // в проекте по умолчанию: он туда и попал бы, будь копии нет, поэтому право на участие там же
  // (тикет 16, долг тикета 09). По неполному указателю опроса — нет: сделки контакта могли не
  // попасть в выборку изменённых.
  if (
    entity === 'contact' &&
    index?.complete === true &&
    (index.persons.get(pipedriveId)?.size ?? 0) === 0 &&
    targets.size === 1 &&
    targets.has(await defaultProject())
  ) {
    put(await defaultProject(), true)
  }
  if (index) {
    const routes = await routesOf(db)
    const needed = neededProjects(entity, pipedriveId, index, routes, await defaultProject())
    for (const projectId of needed) put(projectId, false)
  }
  const main = targets.size > 1 ? await defaultProject() : null
  const rank = (projectId: string) => {
    if (own.size > 0 && !own.has(projectId)) return 2
    return projectId === main ? 0 : 1
  }
  return [...targets]
    .map(([projectId, addOwnerMember]) => ({ projectId, addOwnerMember }))
    .sort((a, b) => rank(a.projectId) - rank(b.projectId) || (a.projectId < b.projectId ? -1 : 1))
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
export interface PartySyncContext extends ReturnContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сущности (`fetchPdFields`, fields.ts): ключ → поле. */
  fields: ReadonlyMap<string, PdField>
  /** Названия меток персон; организациям не нужны. */
  labels: PersonLabels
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

/** Копия по ссылке: строка или null (ссылки нет или запись стёрта очисткой корзины). */
async function linkedRow(trx: Transaction<Database>, entity: PartyEntity, pipedriveId: number) {
  const linkedId = await findLinked(trx, entity, pipedriveId)
  if (linkedId === null) return { linkedId, row: null }
  const row =
    entity === 'contact'
      ? await trx
          .selectFrom('contact')
          .select([
            'id',
            'updated_at',
            'deleted_at',
            'owner_id',
            'organization_id',
            trashedBySync('contact', 'contact').as('trashed_by_sync'),
          ])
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
            trashedBySync('organization', 'organization').as('trashed_by_sync'),
          ])
          .where('id', '=', linkedId)
          .forUpdate()
          .executeTakeFirst()
  return { linkedId, row: row ?? null }
}

/** Проблемы организации и меток персоны в проекте больше не о чем (персона удалена или слита). */
function resolvePending(
  issues: PendingIssues,
  entity: PartyEntity,
  pipedriveId: number,
  projectId: string,
) {
  if (entity !== 'contact') return
  const key = { entity: ISSUE_ENTITY.contact, pipedriveId, projectId }
  issues.resolve.push({ ...key, code: PENDING_LINK }, { ...key, code: PENDING_LABEL })
}

/**
 * Метка персоны, названия которой в справочнике ещё нет, — проблема PENDING_LABEL (не блокирующая),
 * как у сделки (labels.ts): её контакт ночная сверка перепишет уже со свежим справочником.
 */
function flagLabels(issues: PendingIssues, pd: PdPerson, projectId: string) {
  const key = {
    entity: ISSUE_ENTITY.contact,
    pipedriveId: pd.pipedriveId,
    projectId,
    code: PENDING_LABEL,
  }
  if ('label_ids' in pd.unmapped) issues.raise.push({ ...key, blocking: false })
  else issues.resolve.push(key)
}

/** Итог записи в одном проекте. */
type CopyWrite = Omit<PartyWrite, 'projectId'>

/**
 * Запись удалена в Pipedrive (`is_deleted`) — в проекте транзакции. Удалён перенесённый id
 * копии (проигравший при объединении) — снимается только его ссылка (`unlinkMerged`). Иначе,
 * если удаление новее копии, — копия в корзину, и её `updated_at` = `update_time` удаления:
 * более старая живая версия её из корзины не вернёт, пока запись не прочитали по id (comesBack).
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
 * Владелец копии в проекте `target`: с правом на участие — ensureOwner (заводит участие,
 * `blocked` при UNKNOWN_USER); без него — только существующий участник (existingOwner): `ownerId`
 * undefined при несопоставимом ответственном, и Kysely пропускает его — прежний владелец копии
 * остаётся.
 */
export async function ownerIn(
  trx: Transaction<Database>,
  target: ProjectTarget,
  ownerPipedriveId: number | null,
  users: ReadonlyMap<number, SyncedUser>,
  issues: PendingIssues,
): Promise<{ ownerId: string | null | undefined; blocked: boolean }> {
  return target.addOwnerMember
    ? ensureOwner(trx, target.projectId, ownerPipedriveId, users, issues)
    : {
        ownerId: await existingOwner(trx, target.projectId, ownerPipedriveId, users),
        blocked: false,
      }
}

/**
 * Та же версия Pipedrive, но копия без владельца: владелец ставится, `updated_at` не меняется.
 * Где участие можно завести (у записи появились здесь свои сделки) — ensureOwner; где нельзя —
 * только уже существующий участник (existingOwner): загрузка пишет организацию раньше сделок и
 * персон, которые заводят участие её ответственному в проекте (тикет 23, пункт 18 приёмки), и
 * повтор той же версии ставит владельца, когда он уже участник. Копия в корзине не трогается:
 * участие ради записи, которую удалили, не заводится.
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
  if (row.deleted_at !== null || row.owner_id !== null || pd.ownerPipedriveId === null) return
  const ownerId = target.addOwnerMember
    ? (await ensureOwner(trx, target.projectId, pd.ownerPipedriveId, users, issues)).ownerId
    : await existingOwner(trx, target.projectId, pd.ownerPipedriveId, users)
  if (!ownerId) return
  if (entity === 'contact') {
    await trx.updateTable('contact').set({ owner_id: ownerId }).where('id', '=', row.id).execute()
  } else {
    await trx
      .updateTable('organization')
      .set({ owner_id: ownerId })
      .where('id', '=', row.id)
      .execute()
  }
}

/**
 * Пишет организацию Pipedrive `raw` (запись `/api/v2/organizations`) в проекты `targets`
 * (`projectTargets`: проект и право завести участие владельцу): в каждом проекте — своя
 * транзакция `withSyncProject` вместе с проблемами.
 */
export async function upsertOrganization(
  ctx: PartySyncContext,
  raw: unknown,
  targets: readonly ProjectTarget[],
): Promise<PartyWrite[]> {
  const pd = toOrganization(raw)
  const writes: PartyWrite[] = []
  for (const target of targets) {
    const { projectId } = target
    const issues = newIssues(pd.updatedAt)
    const copy = async (trx: Transaction<Database>): Promise<CopyWrite> => {
      const { row } = await linkedRow(trx, 'organization', pd.pipedriveId)
      if (pd.deleted) {
        return deletedInPipedrive(trx, 'organization', projectId, pd, row, issues)
      }
      const returns = comesBack(ctx, row, pd.pipedriveId, pd.updatedAt)
      if (row && returns && (await restoreEdited(trx, 'organization', row.id, pd.updatedAt))) {
        return { id: row.id, outcome: 'updated' }
      }
      if (row && !returns && !isNewer(pd.updatedAt, row.updated_at)) {
        await fillMissingOwner(trx, 'organization', target, row, pd, ctx.users, issues)
        if (row.deleted_at === null && sameTime(pd.updatedAt, row.updated_at)) {
          const own = { projectId, id: row.id, entity: 'organization' } as const
          await fillCustomValues(trx, own, raw, ctx.fields, issues)
        }
        return { id: row.id, outcome: 'unchanged' }
      }
      const owner = await ownerIn(trx, target, pd.ownerPipedriveId, ctx.users, issues)
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }
      const mapped = await mapCustomValues(trx, 'organization', raw, ctx.fields)
      issues.raise.push(...unmappedFieldIssues(projectId, 'organization', mapped.unmappedFields))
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
          .set({ ...values, ...OUT_OF_TRASH })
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
      await writeUnmappedSection(
        trx,
        'organization',
        String(pd.pipedriveId),
        STANDARD_FIELDS_KEY,
        pd.unmapped,
      )
      await applySourceTimes(trx, 'organization', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? 'updated' : 'created' }
    }
    const write = await withSyncProject(ctx.db, projectId, (trx) =>
      withIssues(trx, issues, () => copy(trx)),
    )
    writes.push({ projectId, ...write })
  }
  return writes
}

/**
 * Телефоны копии — как в Pipedrive (основной — первым): номера, подписи и то, чего CRM не хранит.
 * Уже такие — не переписываются. Поиск дублей не зовётся.
 */
async function writePhones(
  trx: Transaction<Database>,
  projectId: string,
  contactId: string,
  pd: PdPerson,
): Promise<void> {
  const rows = pd.phones.map(({ phone, label }, i) => ({
    project_id: projectId,
    contact_id: contactId,
    ...phoneRow(phone),
    label,
    is_primary: i === 0,
  }))
  const stored = await trx
    .selectFrom('contact_phone')
    .select(['phone', 'label', 'is_primary'])
    .where('contact_id', '=', contactId)
    .execute()
  const same = (row: (typeof rows)[number]) =>
    stored.some(
      (old) =>
        old.phone === row.phone && old.label === row.label && old.is_primary === row.is_primary,
    )
  if (stored.length === rows.length && rows.every(same)) return
  await trx.deleteFrom('contact_phone').where('contact_id', '=', contactId).execute()
  if (rows.length > 0) await trx.insertInto('contact_phone').values(rows).execute()
}

/** Должность и день рождения копии — как в Pipedrive; уже такие не переписываются. */
async function writeJobAndBirthday(trx: Transaction<Database>, id: string, pd: PdPerson) {
  await trx
    .updateTable('contact')
    .set({ job_title: pd.jobTitle, birthday: pd.birthday })
    .where('id', '=', id)
    .where(
      sql<boolean>`(job_title, birthday) is distinct from (${pd.jobTitle}, ${pd.birthday}::date)`,
    )
    .execute()
}

/** Email копии — как в Pipedrive (основной — первым); поиск дублей не зовётся. */
async function replaceEmails(
  trx: Transaction<Database>,
  projectId: string,
  contactId: string,
  pd: PdPerson,
): Promise<void> {
  await trx.deleteFrom('contact_email').where('contact_id', '=', contactId).execute()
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
 * транзакция `withSyncProject` вместе с проблемами. Организации пишутся раньше контактов
 * (spec.md, порядок зависимостей).
 */
export async function upsertContact(
  ctx: PartySyncContext,
  raw: unknown,
  targets: readonly ProjectTarget[],
): Promise<PartyWrite[]> {
  const pd = toPerson(raw, ctx.labels)
  const writes: PartyWrite[] = []
  for (const target of targets) {
    const { projectId } = target
    const issues = newIssues(pd.updatedAt)
    const copy = async (trx: Transaction<Database>): Promise<CopyWrite> => {
      // До строки контакта, как у приёма: иначе разминулись бы с просмотром вебинара, который
      // приходит сейчас (intake/webinar-link.ts).
      const phones = pd.phones.map((key) => key.phone)
      await lockContactKeys({ db: trx, projectId }, phones, pd.emails)
      const writeSections = async () => {
        const id = String(pd.pipedriveId)
        await replaceUnmappedSection(trx, 'contact', id, STANDARD_FIELDS_KEY, pd.unmapped)
        await replaceUnmappedSection(trx, 'contact', id, CONTACT_INFO_KEY, pd.info)
        flagLabels(issues, pd, projectId)
      }
      const { row } = await linkedRow(trx, 'contact', pd.pipedriveId)
      if (pd.deleted) return deletedInPipedrive(trx, 'contact', projectId, pd, row, issues)
      const returns = comesBack(ctx, row, pd.pipedriveId, pd.updatedAt)
      if (row && returns && (await restoreEdited(trx, 'contact', row.id, pd.updatedAt))) {
        return { id: row.id, outcome: 'updated' }
      }
      if (row && !returns && !isNewer(pd.updatedAt, row.updated_at)) {
        await fillMissingOwner(trx, 'contact', target, row, pd, ctx.users, issues)
        if (row.deleted_at === null && sameTime(pd.updatedAt, row.updated_at)) {
          const own = { projectId, id: row.id, entity: 'contact' } as const
          await fillCustomValues(trx, own, raw, ctx.fields, issues)
          // Прежняя загрузка писала номера в E.164 без подписи, а непривычные — в служебную
          // таблицу (тикет 35); должность, день рождения, метки и мессенджеры не читала (36).
          await writePhones(trx, projectId, row.id, pd)
          await linkWebinarViews(trx, projectId, row.id)
          await writeJobAndBirthday(trx, row.id, pd)
          await writeSections()
        }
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
      const owner = await ownerIn(trx, target, pd.ownerPipedriveId, ctx.users, issues)
      if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }
      const organizationId = await contactOrganization(trx, projectId, pd, issues)
      const mapped = await mapCustomValues(trx, 'contact', raw, ctx.fields)
      issues.raise.push(...unmappedFieldIssues(projectId, 'contact', mapped.unmappedFields))
      const values = {
        first_name: pd.firstName,
        last_name: pd.lastName,
        organization_id: organizationId,
        owner_id: owner.ownerId,
        job_title: pd.jobTitle,
        birthday: pd.birthday,
        custom: JSON.stringify(mapped.custom),
      }
      let id: string
      if (row) {
        id = row.id
        await trx
          .updateTable('contact')
          .set({ ...values, ...OUT_OF_TRASH })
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
      await writePhones(trx, projectId, id, pd)
      await replaceEmails(trx, projectId, id, pd)
      await linkWebinarViews(trx, projectId, id)
      await writeSections()
      await applySourceTimes(trx, 'contact', id, {
        created_at: pd.createdAt,
        updated_at: pd.updatedAt,
      })
      return { id, outcome: row ? 'updated' : 'created' }
    }
    const write = await withSyncProject(ctx.db, projectId, (trx) =>
      withIssues(trx, issues, () => copy(trx)),
    )
    writes.push({ projectId, ...write })
  }
  return writes
}

/**
 * Удаление в Pipedrive (тикет 16; spec.md, «Конфликты»): копии записи во всех проектах — в
 * корзину, ссылка удалённого id остаётся, ссылки перенесённых в копию id снимаются. Не стирает: окончательно запись сотрёт очистка корзины через 30
 * дней (`trash-purge`, apps/api/src/jobs/jobs.ts). Удалён перенесённый id копии (после
 * объединения id проигравшей ведёт на копию победителя) — снимается только его ссылка, копия
 * остаётся живой (unlinkMerged). Возвращает проекты, где копия ушла в корзину. `projects` —
 * только эти проекты (опрос и сверка — проекты зеркала).
 */
export async function trashLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  projects?: ReadonlySet<string>,
): Promise<string[]> {
  const trashed: string[] = []
  for (const projectId of await projectsWithLink(db, entity, pipedriveId)) {
    if (projects !== undefined && !projects.has(projectId)) continue
    const issues = newIssues()
    resolvePending(issues, entity, pipedriveId, projectId)
    const done = await withSyncProject(db, projectId, async (trx) => {
      const { row } = await linkedRow(trx, entity, pipedriveId)
      return row !== null && (await trashOrUnlink(trx, entity, row.id, pipedriveId)) === 'trashed'
    })
    await flushIssues(db, issues)
    if (done) trashed.push(projectId)
  }
  return trashed
}

/**
 * Объединение организаций: контакты, сделки и задачи проигравшей — на организацию-победителя (до
 * её корзины; тикет 16, долг тикета 09). Pipedrive переносит их сам, но версия записи при этом
 * может не меняться — тогда опрос их не перечитает. Заметки так не переводятся (у роли
 * приложения нет права менять `note.organization_id`): заметку на организации в корзине ночная
 * сверка перечитывает, и запись заметки переносит её (reconcile.ts).
 */
async function moveContacts(
  trx: Transaction<Database>,
  loser: { id: string },
  winner: { id: string },
): Promise<void> {
  await trx
    .updateTable('contact')
    .set({ organization_id: winner.id })
    .where('organization_id', '=', loser.id)
    .execute()
  await trx
    .updateTable('deal')
    .set({ organization_id: winner.id })
    .where('organization_id', '=', loser.id)
    .execute()
  await trx
    .updateTable('task')
    .set({ organization_id: winner.id })
    .where('organization_id', '=', loser.id)
    .execute()
}

/**
 * Объединение персон: сделки (основной контакт и участники), люди задач и заметки проигравшего
 * контакта — на контакт-победителя, до корзины проигравшего (тикет 16, ревью круга 1). Pipedrive
 * переносит их сам, но версия сделки, задачи и заметки при этом может не меняться — опрос и сверка
 * их не перепишут, и сделка осталась бы на контакте в корзине. Человек задачи, который уже есть у
 * задачи победителем, не дублируется; участник, который у сделки уже участник или основной
 * контакт, — тоже.
 */
async function moveContactRefs(
  trx: Transaction<Database>,
  loser: { id: string },
  winner: { id: string },
): Promise<void> {
  await trx
    .updateTable('deal')
    .set({ primary_contact_id: winner.id })
    .where('primary_contact_id', '=', loser.id)
    .execute()
  await sql`
    update deal_participant p set contact_id = ${winner.id}::uuid
    where p.contact_id = ${loser.id}::uuid
      and not exists (
        select 1 from deal_participant o where o.deal_id = p.deal_id and o.contact_id = ${winner.id}::uuid
      )
      and not exists (
        select 1 from deal d where d.id = p.deal_id and d.primary_contact_id = ${winner.id}::uuid
      )
  `.execute(trx)
  await trx.deleteFrom('deal_participant').where('contact_id', '=', loser.id).execute()
  await trx
    .insertInto('task_contact')
    .columns(['project_id', 'task_id', 'contact_id'])
    .expression((eb) =>
      eb
        .selectFrom('task_contact')
        .select(['project_id', 'task_id', sql<string>`${winner.id}::uuid`.as('contact_id')])
        .where('contact_id', '=', loser.id),
    )
    .onConflict((oc) => oc.doNothing())
    .execute()
  await trx.deleteFrom('task_contact').where('contact_id', '=', loser.id).execute()
  await trx
    .updateTable('note')
    .set({ contact_id: winner.id })
    .where('contact_id', '=', loser.id)
    .execute()
}

/**
 * Объединение в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте (`projects` — только в
 * них) с копией проигравшей `loserPipedriveId` её ссылки (и id, слитые в неё раньше)
 * переводятся на копию победителя `winnerPipedriveId`, контакты, сделки и задачи
 * организации-проигравшей и сделки, люди задач и заметки контакта-проигравшего — на победителя
 * (moveContacts, moveContactRefs), проигравшая — в корзину. Копии победителя в проекте нет —
 * копия проигравшей становится его копией (ссылка победителя на неё) и остаётся живой: её сделки
 * и заметки в проекте не теряются.
 */
export async function mergeLinked(
  db: Kysely<Database>,
  entity: PartyEntity,
  loserPipedriveId: number,
  winnerPipedriveId: number,
  projects?: ReadonlySet<string>,
): Promise<void> {
  await mergeLinkedCopies(
    db,
    {
      entity,
      row: async (trx, pipedriveId) => (await linkedRow(trx, entity, pipedriveId)).row,
      beforeTrash: entity === 'organization' ? moveContacts : moveContactRefs,
      // Проблемы — своими транзакциями, после транзакции проекта со ссылкой проигравшей.
      afterProject: async (projectId) => {
        const issues = newIssues()
        resolvePending(issues, entity, loserPipedriveId, projectId)
        await flushIssues(db, issues)
      },
    },
    loserPipedriveId,
    winnerPipedriveId,
    projects,
  )
}
