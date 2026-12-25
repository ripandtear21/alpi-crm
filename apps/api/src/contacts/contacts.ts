import { isDeepStrictEqual } from 'node:util'
import type { ContactTable, Database } from '@alpi/db'
import {
  type CustomFieldErrorCode,
  can,
  formatPhone,
  isCalendarDay,
  isListValueCode,
  MAX_JOB_TITLE_LENGTH,
  normalizeEmail,
  PAGE_LIMIT_MAX,
  type Page,
  phoneKey,
  phoneLinkKey,
  phoneTail,
  phoneText,
  type ResourceScope,
  type RolePermissions,
  type Scope,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, type Selectable, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { audit } from '../audit/record.ts'
import {
  type ChangeAuthor,
  diffFields,
  type FieldChange,
  purgeFromTrash,
  recordChanges,
} from '../change-log/record.ts'
import { enqueueDuplicateScan } from '../duplicates/queue.ts'
import { emitEvent } from '../events/emit.ts'
import type { FieldViewer } from '../fields/access.ts'
import { clearedRequired, missingRequired, requiredFieldsOutcome } from '../fields/requirements.ts'
import {
  type CustomValues,
  changesCustom,
  customInsert,
  customUpdate,
  finishCustom,
  prepareCustom,
  readCustomInput,
  visibleCustom,
} from '../fields/values.ts'
import { linkWebinarViews } from '../intake/webinar-link.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import {
  contactsQuery,
  MAX_QUERY_LENGTH,
  MIN_QUERY_LENGTH,
  nearestRows,
  parseMatch,
  rankedRows,
  type TextMatches,
} from '../search/match.ts'
import { OUT_OF_TRASH, trashedBy } from '../trash/mark.ts'
import { checkListValue } from '../value-lists/value-lists.ts'
import { birthdaysOf } from './birthdays.ts'
import { contactChains, lockContactChains } from './chains.ts'
import {
  type ContactDependents,
  type DealsChoice,
  type DependentRecord,
  type DependentRefusal,
  NO_CONTACT_DEPENDENTS,
} from './dependents.ts'
import { type ContactRegistrations, contactRegistrations, hasHiddenRecords } from './hidden.ts'
import {
  type Ctx,
  fail,
  likePattern,
  type Outcome,
  ok,
  optionalText,
  readBody,
  readLimit,
  refusalHook,
  refuse,
  requiredText,
  typed,
  UUID,
} from './http.ts'
import { emailsOfContacts, keysOfContact } from './keys.ts'
import {
  contactListRows,
  type FilterIdErrorCode,
  readContactListQuery,
  withUnavailable,
} from './list.ts'
import { findEmailContact, type LeavingEmail } from './match.ts'
import { mergedContactRefusal } from './merged.ts'
import {
  contactRemovalRoute,
  createContactRoute,
  getContactRoute,
  patchContactRoute,
  restoreContactRoute,
  searchContactsRoute,
  trashContactRoute,
} from './openapi.ts'
import {
  checkNewOwner,
  checkOwner,
  type OwnerErrorCode,
  type OwnerWarnings,
  readOwnerId,
} from './owner.ts'
import {
  hiddenAmong,
  liveContacts,
  MAX_KEYS,
  type OutOfScope,
  type PhoneDetails,
  type PhoneMatch,
  phoneDetails,
  phoneMatches,
  phoneRow,
  withPhoneKey,
  withPhoneTail,
} from './phones.ts'
import { type ContactPipedriveInfo, contactPipedriveInfo } from './pipedrive-info.ts'
import { contactScopePredicate } from './scope.ts'

// Контакты проекта (тикет crm-deals/03; spec.md, разделы 3.2 и 4): маршруты `/v1/contacts`
// (снаружи — /api/v1/contacts: прокси Vite и Caddy снимают префикс /api).
//
// - События (тикет crm-api/05): contact.created при создании, contact.possible_duplicate — когда
//   контакт получает отметку «возможный дубль» (создание, правка, восстановление); той же
//   транзакцией, сразу после записи — markedDuplicate ниже.
// - Права — часть системы `contacts`; восстановить из корзины — «корзина: изменять»,
//   окончательно удалить — «корзина: удалять».
// - Охват чтения и изменения — contacts/scope.ts. Контакт вне охвата чтения — 404, как
//   несуществующий; в охвате чтения, но не изменения — 403.
// - Телефоны и email: первый в списке — основной. Телефон хранится как введён, один номер бывает у
//   нескольких клиентов (тикет crm-deals/18, contacts/phones.ts): отказа из-за занятого номера нет,
//   ответ на создание, изменение и восстановление говорит, у кого он уже есть (`phoneMatches`).
//   Клиент вне охвата («чужой клиент») не раскрывается: только имя менеджера его открытой сделки
//   («клиент уже в работе у <менеджер>», spec.md, раздел 4), если такая сделка есть.
//   Совпал email — контакт пишется с отметкой «возможный дубль» (решено без владельца,
//   подтвердить) и ссылкой на найденный контакт (`possibleDuplicateOf`, тикет crm-intake/01).
// - Контакт, слитый с другим (тикет crm-intake/01, merge/), скрыт: любой запрос к нему по id —
//   404 CONTACT_MERGED с id оставшегося (contacts/merged.ts).
// - Контакт, основной в сделках: что с ними станет, выбирает запрос удаления (тикет
//   crm-deals/20) — `?deals=keep` (остаются без контакта) или `?deals=trash&confirm=<id сделок>`
//   (уходят вместе с ним; `confirm` без `deals` — то же). Без выбора — 409 CONTACT_HAS_DEALS со
//   списком сделок. Восстановление возвращает сделки, удалённые вместе с ним, а оставленным —
//   контакт. `GET /v1/contacts/:id/removal` — что спросить до удаления.
// - Каждое изменение полей пишется в change_log той же транзакцией; окончательное удаление —
//   ещё и в журнал опасных действий (audit_log), а история записи стирается.
// - CRM сама ничего не делает и событий не шлёт (ADR 0003).
// - Ключ API (тикет crm-api/04) проходит на поиск по телефону и email, чтение, создание и PATCH
//   (contacts/openapi.ts); удаление, восстановление и PUT — только сессия. «Свои» контакты
//   ключа — созданные им (contacts/scope.ts).
// - Владелец (`ownerId`, тикет crm-pipedrive-look/46, contacts/owner.ts): действующий участник
//   проекта или null, ставит его тот, кто может создавать и изменять контакт. Владельцу и его
//   команде контакт виден и доступен для изменения (contacts/scope.ts; тикет crm-deals/30), поэтому
//   сам себе чужой контакт никто не откроет: сменить владельца может лишь тот, кто его уже меняет.
// - Сделки, задачи и заявки контакта, закрытые от читающего, карточка называет одним признаком
//   `hasHiddenRecords` — без чисел и названий (contacts/hidden.ts).

export type ContactsErrorCode =
  | 'PERMISSION_DENIED'
  | 'INVALID_CONTACT'
  /** В номере нет ни одной цифры, или он длиннее 100 знаков. */
  | 'INVALID_PHONE'
  | 'INVALID_EMAIL'
  | 'CONTACT_NOT_FOUND'
  /** Контакт слит с другим: `details.merged_into_id` — оставшийся (contacts/merged.ts). */
  | 'CONTACT_MERGED'
  /**
   * Контакт основной в сделках (`details.deals`), а что с ними сделать, запрос не сказал.
   * `details.choices` — что можно: `keep` — оставить без контакта, `trash` — удалить вместе с ним.
   */
  | 'CONTACT_HAS_DEALS'
  /**
   * Восстановление: открытая сделка контакта (`details.dealId`) стоит на удалённом этапе —
   * контакт остаётся в корзине, пока сделку не перенесут.
   */
  | 'STAGE_DELETED'
  | 'ORGANIZATION_NOT_FOUND'
  /** Язык общения в архиве: новому контакту и вместо другого языка он не ставится. */
  | 'CONTACT_LANGUAGE_ARCHIVED'
  /** Восстановить или окончательно удалить можно только запись из корзины. */
  | 'NOT_IN_TRASH'
  /** Значения пользовательских полей (`custom`, fields/values.ts). */
  | CustomFieldErrorCode
  /** Сохранённый фильтр `filter_id` не виден или другой сущности (contacts/list.ts). */
  | FilterIdErrorCode
  /** Владелец — не действующий участник проекта (contacts/owner.ts). */
  | OwnerErrorCode

type Result<T> = Outcome<T, ContactsErrorCode>

/** Контакт в ответах API. */
export interface ContactView {
  id: string
  firstName: string
  lastName: string | null
  /** Должность; null — не указана. */
  jobTitle: string | null
  /** День рождения ГГГГ-ММ-ДД, без времени и часового пояса; null — не указан. */
  birthday: string | null
  /** Язык общения — код из справочника проекта (value-lists); null — не указан. */
  language: string | null
  organizationId: string | null
  possibleDuplicate: boolean
  /** С каким контактом совпал email при отметке «возможный дубль»; null — не известно. */
  possibleDuplicateOf: string | null
  /** Как введены, основной — первым. */
  phones: string[]
  /** Те же номера в том же порядке с подробностями (contacts/phones.ts). */
  phoneDetails: PhoneDetails[]
  /** В нижнем регистре, основной — первым. */
  emails: string[]
  /** Значения пользовательских полей по коду (fields/values.ts). */
  custom: CustomValues
  /**
   * Владелец контакта (тикет crm-pipedrive-look/46, contacts/owner.ts): участник проекта; null —
   * нет. Контакт — в его охвате (contacts/scope.ts, OWNER_RULE).
   */
  ownerId: string | null
  /**
   * id контакта (персоны) в Pipedrive — внешняя ссылка проекта (тикет crm-pipedrive-sync/03,
   * pipedriveIds); null — ссылки нет.
   */
  pipedriveId: number | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

/** Контакт в ответе на запрос по id: ещё и данные Pipedrive и признак закрытых записей. */
export interface ContactCardView extends ContactView {
  /** Метки и мессенджеры персоны, только для чтения (pipedrive-info.ts); null — их нет. */
  fromPipedrive: ContactPipedriveInfo | null
  /** Есть сделки, задачи или заявки контакта, закрытые от читающего (contacts/hidden.ts). */
  hasHiddenRecords: boolean
}

/** Контакт в ответе на создание, изменение и восстановление. */
export interface SavedContactView extends ContactCardView {
  /** У кого ещё есть номера этого контакта; пусто — ни у кого. */
  phoneMatches: PhoneMatch[]
}

/** Контакт в ответе на восстановление из корзины. */
export interface RestoredContactView extends SavedContactView {
  /** Скольким сделкам, которые остались без него при удалении, контакт вернулся; без лежащих в корзине. */
  returnedDeals: number
}

/** Поля, изменения которых пишутся в журнал изменений. */
export const LOGGED_FIELDS = [
  'firstName',
  'lastName',
  'jobTitle',
  'birthday',
  'language',
  'organizationId',
  'possibleDuplicate',
  'phones',
  'emails',
  'ownerId',
] as const satisfies readonly (keyof ContactView)[]

const MAX_NAME_LENGTH = 100

/** Изменяемые поля контакта; при изменении отсутствующее поле не меняется. */
export interface ContactInput {
  firstName?: string
  lastName?: string | null
  jobTitle?: string | null
  /** ГГГГ-ММ-ДД (isCalendarDay); null — очистить. */
  birthday?: string | null
  language?: string | null
  organizationId?: string | null
  phones?: string[]
  emails?: string[]
  /** Владелец — участник проекта; null — снять (contacts/owner.ts). */
  ownerId?: string | null
  /** Значения пользовательских полей: меняются только переданные коды. */
  custom?: CustomValues
}

const INPUT_FIELDS = new Set([
  'firstName',
  'lastName',
  'jobTitle',
  'birthday',
  'language',
  'organizationId',
  'phones',
  'emails',
  'ownerId',
  'custom',
])

/**
 * Список ключей: строки, не больше MAX_KEYS, без повторов. Email — в нижнем регистре, телефон — как
 * введён: один номер в двух записях — две строки контакта.
 */
function parseKeys(value: unknown, field: 'phones' | 'emails'): Result<string[]> {
  if (!Array.isArray(value) || value.length > MAX_KEYS) {
    return refuse(400, 'INVALID_CONTACT', { path: field })
  }
  const keys: string[] = []
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== 'string')
      return refuse(400, 'INVALID_CONTACT', { path: `${field}.${index}` })
    const key = field === 'phones' ? phoneText(raw) : normalizeEmail(raw)
    if (key === null) {
      return refuse(422, field === 'phones' ? 'INVALID_PHONE' : 'INVALID_EMAIL', {
        path: `${field}.${index}`,
      })
    }
    if (!keys.includes(key)) keys.push(key)
  }
  return ok(keys)
}

/** Тело создания (`create`) или изменения контакта. */
function parseInput(body: Record<string, unknown>, create: boolean): Result<ContactInput> {
  const invalid = (path: string) => refuse(400, 'INVALID_CONTACT', { path })
  for (const key of Object.keys(body)) {
    if (!INPUT_FIELDS.has(key)) return invalid(key)
  }
  const input: ContactInput = {}
  if (create || body.firstName !== undefined) {
    const firstName = requiredText(body.firstName, MAX_NAME_LENGTH)
    if (firstName === undefined) return invalid('firstName')
    input.firstName = firstName
  }
  if (body.lastName !== undefined) {
    const lastName = optionalText(body.lastName, MAX_NAME_LENGTH)
    if (lastName === undefined) return invalid('lastName')
    input.lastName = lastName
  }
  if (body.jobTitle !== undefined) {
    const jobTitle = optionalText(body.jobTitle, MAX_JOB_TITLE_LENGTH)
    if (jobTitle === undefined) return invalid('jobTitle')
    input.jobTitle = jobTitle
  }
  if (body.birthday !== undefined) {
    const birthday = body.birthday
    if (birthday !== null && !isCalendarDay(birthday)) return invalid('birthday')
    input.birthday = birthday
  }
  if (body.language !== undefined) {
    const language = body.language
    // Есть ли такой код в справочнике проекта — checkLanguage, уже по базе.
    if (language !== null && !isListValueCode(language)) return invalid('language')
    input.language = language
  }
  if (body.organizationId !== undefined) {
    // Организация одна: ни список, ни второй id сюда не пройдут.
    const id = body.organizationId
    if (id !== null && (typeof id !== 'string' || !UUID.test(id))) return invalid('organizationId')
    input.organizationId = id
  }
  for (const field of ['phones', 'emails'] as const) {
    if (body[field] === undefined) continue
    const keys = parseKeys(body[field], field)
    if (!keys.ok) return keys
    input[field] = keys.value
  }
  const ownerId = readOwnerId(body.ownerId)
  if (ownerId === false) return invalid('ownerId')
  if (ownerId !== undefined) input.ownerId = ownerId
  const custom = readCustomInput(body.custom)
  if (custom === null) return invalid('custom')
  if (custom !== undefined) input.custom = custom
  if (!create && Object.keys(input).length === 0) return invalid('')
  return ok(input)
}

/** Запрос в контексте проекта: кто меняет, его охват, транзакция. */
export interface ContactContext extends ChangeAuthor {
  ip: string | null
  scope: ResourceScope
  permissions: RolePermissions
  viewer: Viewer
  dependents: ContactDependents
}

async function contactContext(c: Ctx, dependents: ContactDependents): Promise<ContactContext> {
  const db = c.get('db')
  // Автор — участник или ключ API (тикет crm-api/03): сделка с новым контактом по ключу пишет
  // contact.created и историю от имени ключа; сессии у такого запроса нет.
  const actor = c.get('actor')
  const { permissions } = c.get('access')
  return {
    db,
    projectId: c.get('projectId'),
    ...requestAuthor(actor),
    ip: c.get('clientIp'),
    scope: permissions.scopes.contacts,
    permissions,
    viewer: await requestViewer(db, actor, permissions.pipelines),
    dependents,
  }
}

export type ContactRow = Selectable<ContactTable>

/** Контакт `id` в охвате `scope` (в корзине или нет); `lock` — заблокировать строку. */
function findContact(ctx: ContactContext, id: string, scope: Scope, lock = false) {
  const query = ctx.db
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', id)
    .where((eb) => contactScopePredicate(eb, scope, ctx.viewer))
  return (lock ? query.forUpdate() : query).executeTakeFirst()
}

/**
 * Контакт, который пользователь может менять: вне охвата чтения — 404, вне охвата
 * изменения — 403. Строка блокируется до конца транзакции.
 */
async function writableContact(ctx: ContactContext, id: string): Promise<Result<ContactRow>> {
  if (!UUID.test(id)) return refuse(404, 'CONTACT_NOT_FOUND')
  const row = await findContact(ctx, id, ctx.scope.read, true)
  if (!row) return notFound(ctx, id)
  if (ctx.scope.write !== ctx.scope.read && !(await findContact(ctx, id, ctx.scope.write))) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  return ok(row)
}

/** Контакта нет для пользователя: слитый — 404 CONTACT_MERGED, иначе CONTACT_NOT_FOUND. */
async function notFound(ctx: ContactContext, id: string): Promise<Result<never>> {
  return (
    (await mergedContactRefusal(ctx.db, id, ctx.scope.read, ctx.viewer)) ??
    refuse(404, 'CONTACT_NOT_FOUND')
  )
}

const iso = (value: Date | string) => new Date(value).toISOString()

// ---- Номер Pipedrive (тикет crm-pipedrive-sync/03, ADR 0008) --------------------------------
// id записи в Pipedrive — внешняя ссылка `external_link` с `source = 'pipedrive'` (отдельного
// столбца нет). Ссылки — под row-level security: запрос проекта видит только свои. Здесь же — для
// сделок и организаций (deals/, organizations/): контакты — общий модуль записей CRM.

/** Записи CRM, у которых бывает id Pipedrive в ответе и отборе. */
export type PipedriveEntity = 'deal' | 'contact' | 'organization'

/** `external_link.source` ссылок Pipedrive. */
const PIPEDRIVE_SOURCE = 'pipedrive'

/** Запись id Pipedrive в параметре и в `external_link.external_id`: только цифры. */
const PIPEDRIVE_DIGITS = /^\d{1,16}$/

/**
 * id Pipedrive из строки цифр: целое от 1 до 2^53 − 1, иначе null. Больше 2^53 − 1 число JS
 * теряет точность, и отбор нашёл бы чужой номер.
 */
export function pipedriveNumber(digits: string): number | null {
  if (!PIPEDRIVE_DIGITS.test(digits)) return null
  const id = Number(digits)
  return id >= 1 && Number.isSafeInteger(id) ? id : null
}

/**
 * Параметр `pipedrive_id`: нет — undefined; целое от 1 до 2^53 − 1 — число; иначе null (400 у
 * вызывающего).
 */
export function readPipedriveId(raw: string | undefined): number | null | undefined {
  return raw === undefined ? undefined : pipedriveNumber(raw)
}

/**
 * Подзапрос id записей `entity` проекта со ссылкой Pipedrive `pipedriveId` (0 или 1 строка: ссылка
 * уникальна в проекте, индекс уникальности external_link) — для `where('id', 'in', …)`. Проект —
 * политикой row-level security: ссылки другого проекта запрос не видит. Номер сравнивается в
 * десятичной записи без нулей впереди (String(число)).
 */
export function pipedriveLinked(entity: PipedriveEntity, pipedriveId: number) {
  return sql<string>`(
    select entity_id::uuid from external_link
    where entity_type = ${entity}
      and source = ${PIPEDRIVE_SOURCE}
      and external_id = ${String(pipedriveId)}
  )`
}

/**
 * id Pipedrive записей `entity` с id `ids` одним запросом; записи без ссылки в ответе нет.
 *
 * У записи бывает две ссылки и больше: объединение в Pipedrive переводит ссылку проигравшей на
 * победителя (spec.md, «Конфликты»; relink тикета 02, mergeLinked тикета 09), и у победителя
 * остаётся и своя. Какая из них «своя», по строке не отличить: признака «ссылка переведена» в
 * external_link нет. Поэтому правило детерминированное: самая ранняя по времени создания ссылка,
 * при равенстве — меньший номер (id в Pipedrive выдаются по возрастанию). По номеру проигравшей
 * запись находится отбором `pipedrive_id`: ссылка ведёт на победителя.
 */
export async function pipedriveIds(
  db: Kysely<Database>,
  entity: PipedriveEntity | 'task',
  ids: readonly string[],
): Promise<Map<string, number>> {
  const byRecord = new Map<string, number>()
  if (ids.length === 0) return byRecord
  // shortcut: индекса external_link по entity_id нет, и запрос читает ссылки проекта подряд,
  // нужен индекс (project_id, entity_type, source, entity_id), как только первичная загрузка
  // Pipedrive (тикет crm-pipedrive-sync/15) наполнит external_link.
  const rows = await db
    .selectFrom('external_link')
    .select(['entity_id', 'external_id'])
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', 'in', [...ids])
    .orderBy('created_at')
    .orderBy(sql`length(external_id)`)
    .orderBy('external_id')
    .execute()
  for (const row of rows) {
    if (byRecord.has(row.entity_id)) continue
    const id = pipedriveNumber(row.external_id)
    if (id !== null) byRecord.set(row.entity_id, id)
  }
  return byRecord
}

/**
 * Ответ API для строк контактов: телефоны и email — по одному запросу на всех. Ссылка «возможный
 * дубль с» — только на контакт в охвате чтения `viewer.viewer` («чужой клиент» не выдаёт ни
 * id, ни данных); без охвата — null.
 */
export async function contactViews(
  viewer: FieldViewer & { viewer?: Viewer },
  rows: ContactRow[],
): Promise<ContactView[]> {
  const { db } = viewer
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const duplicateIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.possible_duplicate && row.possible_duplicate_of ? [row.possible_duplicate_of] : [],
      ),
    ),
  ]
  const scope = viewer.viewer
  const visibleDuplicates =
    duplicateIds.length === 0 || scope === undefined
      ? new Set<string>()
      : new Set(
          (
            await db
              .selectFrom('contact')
              .select('id')
              .where('id', 'in', duplicateIds)
              .where((eb) =>
                contactScopePredicate(eb, viewer.permissions.scopes.contacts.read, scope),
              )
              .execute()
          ).map((row) => row.id),
        )
  const emails = await emailsOfContacts(db, ids)
  // `phones` — из тех же строк, что `phoneDetails`: два чтения могли бы разойтись.
  const details = await phoneDetails(db, ids)
  const custom = await visibleCustom(
    viewer,
    'contact',
    rows.map((row) => row.custom),
  )
  const pipedrive = await pipedriveIds(db, 'contact', ids)
  const birthdays = await birthdaysOf(db, rows)
  return rows.map((row, index) => ({
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    jobTitle: row.job_title,
    birthday: birthdays.get(row.id) ?? null,
    language: row.language,
    organizationId: row.organization_id,
    possibleDuplicate: row.possible_duplicate,
    possibleDuplicateOf:
      row.possible_duplicate_of !== null && visibleDuplicates.has(row.possible_duplicate_of)
        ? row.possible_duplicate_of
        : null,
    phones: (details.get(row.id) ?? []).map(({ phone }) => phone),
    phoneDetails: details.get(row.id) ?? [],
    emails: emails.get(row.id) ?? [],
    custom: custom[index] ?? {},
    ownerId: row.owner_id,
    pipedriveId: pipedrive.get(row.id) ?? null,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }))
}

export async function contactView(
  viewer: FieldViewer & { viewer?: Viewer },
  row: ContactRow,
): Promise<ContactView> {
  const [view] = await contactViews(viewer, [row])
  if (!view) throw new Error('контакт пропал в той же транзакции')
  return view
}

/** Карточка контакта `view`, найденного в охвате чтения: ещё и то, чего нет в списках. */
async function contactCard(ctx: ContactContext, view: ContactView): Promise<ContactCardView> {
  return {
    ...view,
    fromPipedrive: await contactPipedriveInfo(ctx.db, view.id),
    hasHiddenRecords: await hasHiddenRecords(ctx, view.id),
  }
}

/** Ответ на запись контакта: карточка и подсказка, у кого ещё есть его номера. */
async function saved(ctx: ContactContext, view: ContactView): Promise<SavedContactView> {
  return {
    ...(await contactCard(ctx, view)),
    phoneMatches: await phoneMatches(ctx, view.id, view.phoneDetails),
  }
}

async function reload(ctx: ContactContext, id: string): Promise<ContactRow> {
  return ctx.db.selectFrom('contact').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

/** Организация есть в проекте и не в корзине. */
async function organizationExists(db: Kysely<Database>, id: string): Promise<boolean> {
  const row = await db
    .selectFrom('organization')
    .select('id')
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

// ---- Общие функции записи контакта ----------------------------------------------------------
// Ими пишут и ручные пути (создание, правка, восстановление), и приём регистраций (тикет
// crm-intake/06, intake/process.ts): на них же надсмотрщик за дублями (тикет 05) ставит свою
// задачу после создания контакта и смены телефонов или email.

/**
 * Одновременные запросы с одним телефоном или email проверяют совпадение по очереди:
 * блокировка в проекте до конца транзакции — на email и на последние 9 цифр телефона (у короткого —
 * на все): разные записи одного номера (`0671234567`, `+380671234567`, `671234567`) ждут друг друга.
 * Ключи — одним отсортированным списком (телефоны и email вместе), чтобы не было взаимной
 * блокировки.
 * Порядок с блокировками строк: сначала ключи, потом строка контакта, потом сделки.
 */
export async function lockContactKeys(
  author: Pick<ChangeAuthor, 'db' | 'projectId'>,
  phones: readonly string[],
  emails: readonly string[],
): Promise<void> {
  const keys = [
    ...phones.map(
      (phone) => `contact_phone:${author.projectId}:${phoneTail(phoneKey(phone) ?? phone)}`,
    ),
    ...emails.map((email) => `contact_email:${author.projectId}:${email}`),
  ].sort()
  for (const key of keys) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(author.db)
  }
}

/**
 * Контакт под блокировкой (writableContact) вместе с блокировками его записанных телефонов и email
 * (lockContactKeys). Ключи — до строки контакта, как у updateContact и приёма регистраций: иначе
 * одновременные восстановление и правка ждали бы друг друга (40P01). Пока ждали строку, ключи мог
 * сменить другой запрос — и у контакта в корзине (отмена изменений ключа API): тогда блокировки
 * отпускаются, и всё повторяется с новыми ключами.
 */
async function writableWithKeys(ctx: ContactContext, id: string): Promise<Result<ContactRow>> {
  if (!UUID.test(id)) return writableContact(ctx, id)
  for (;;) {
    await sql`savepoint contact_keys`.execute(ctx.db)
    const locked = await keysOfContact(ctx.db, id)
    await lockContactKeys(ctx, locked.phones, locked.emails)
    const found = await writableContact(ctx, id)
    const same = !found.ok || isDeepStrictEqual(await keysOfContact(ctx.db, id), locked)
    if (!same) await sql`rollback to savepoint contact_keys`.execute(ctx.db)
    await sql`release savepoint contact_keys`.execute(ctx.db)
    if (same) return found
  }
}

/** Отметка «возможный дубль» после записи: уже стоящая не меняется, новая — со ссылкой. */
function duplicateMark(row: ContactRow, duplicateOf: string | null) {
  if (row.possible_duplicate) {
    return { possible_duplicate: true, possible_duplicate_of: row.possible_duplicate_of }
  }
  return { possible_duplicate: duplicateOf !== null, possible_duplicate_of: duplicateOf }
}

/**
 * Подпись номера из списка `phones`, который заменяет номера `rows`: своя у того же текста; у номера,
 * который только записали иначе, — прежняя. Иначе любая правка списка стёрла бы подписи.
 */
function keptLabels(
  rows: readonly { phone: string; phone_key: string; label: string | null }[],
  phones: readonly string[],
): (phone: string) => string | null {
  return (phone) => {
    const same = rows.find((row) => row.phone === phone)
    if (same) return same.label
    const { phone_key } = phoneRow(phone)
    const rewritten = rows.find(
      (row) => row.phone_key === phone_key && row.label !== null && !phones.includes(row.phone),
    )
    return rewritten?.label ?? null
  }
}

/**
 * Номера `phones`, которые форма прислала так, как показывала (formatPhone), — так, как они записаны в
 * `stored`: иначе сохранение карточки с другой правкой переписало бы номера и попало в историю.
 */
function asStored(stored: readonly string[], phones: readonly string[]): string[] {
  const kept = phones.map((phone) =>
    stored.includes(phone) ? phone : (stored.find((old) => formatPhone(old) === phone) ?? phone),
  )
  return [...new Set(kept)]
}

/**
 * Заменяет телефоны или email контакта (что передано); первый — основной. Подписи оставшихся
 * номеров не меняются (keptLabels). Ставит поиск дублей
 * контакта той же транзакцией (duplicates/queue.ts) — и без ключей во `input`: её зовут создание
 * и каждая правка контакта, а пары зависят и от имени, и от отметки «возможный дубль».
 */
export async function replaceContactKeys(
  ctx: ChangeAuthor,
  contactId: string,
  input: {
    /** Как введены, уже проверенные (phoneText). */
    phones?: readonly string[]
    emails?: readonly string[]
    /** Подписи номеров, которых у контакта сейчас нет: отмена возвращает номер вместе с подписью. */
    phoneLabels?: ReadonlyMap<string, string>
  },
) {
  if (input.phones !== undefined) {
    const label = keptLabels(
      await ctx.db
        .selectFrom('contact_phone')
        .select(['phone', 'phone_key', 'label'])
        .where('contact_id', '=', contactId)
        .orderBy('phone')
        .execute(),
      input.phones,
    )
    await ctx.db.deleteFrom('contact_phone').where('contact_id', '=', contactId).execute()
    if (input.phones.length > 0) {
      await ctx.db
        .insertInto('contact_phone')
        .values(
          input.phones.map((phone, index) => ({
            project_id: ctx.projectId,
            contact_id: contactId,
            ...phoneRow(phone),
            label: label(phone) ?? input.phoneLabels?.get(phone) ?? null,
            is_primary: index === 0,
          })),
        )
        .execute()
    }
  }
  if (input.emails !== undefined) {
    await ctx.db.deleteFrom('contact_email').where('contact_id', '=', contactId).execute()
    if (input.emails.length > 0) {
      await ctx.db
        .insertInto('contact_email')
        .values(
          input.emails.map((email, index) => ({
            project_id: ctx.projectId,
            contact_id: contactId,
            email,
            is_primary: index === 0,
          })),
        )
        .execute()
    }
  }
  // Просмотры вебинара, которые ждали клиента с этим номером или email (тикет crm-intake/17).
  if (input.phones?.length || input.emails?.length) {
    await linkWebinarViews(ctx.db, ctx.projectId, contactId)
  }
  await enqueueDuplicateScan(ctx.db, ctx.projectId, [{ entity: 'contact', id: contactId }])
}

/** Контакт получил отметку «возможный дубль» — событие contact.possible_duplicate. */
export async function markedDuplicate(
  ctx: ChangeAuthor,
  id: string,
  before: boolean,
  after: boolean,
) {
  if (!before && after) await emitEvent(ctx, 'contact.possible_duplicate', { contact_id: id })
}

/** Новый контакт: что пишет insertContact. */
export interface NewContact {
  firstName: string
  lastName?: string | null
  jobTitle?: string | null
  birthday?: string | null
  language?: string | null
  organizationId?: string | null
  /** Как введены, уже проверенные (phoneText). */
  phones: readonly string[]
  emails: readonly string[]
  /** С каким контактом совпал email: отметка «возможный дубль» со ссылкой; null — нет. */
  duplicateOf: string | null
  /** Колонка `custom` (customInsert); по умолчанию — пусто. */
  custom?: string
  /** Владелец, уже проверенный (contacts/owner.ts); по умолчанию — нет. */
  ownerId?: string | null
}

/**
 * Пишет новый контакт с телефонами и email, затем `beforeEvents` (значения пользовательских
 * полей ручного создания), затем события contact.created и, при отметке, contact.possible_duplicate.
 * Совпадения проверяет вызывающий — под lockContactKeys.
 */
export async function insertContact(
  author: ChangeAuthor,
  contact: NewContact,
  beforeEvents?: (row: ContactRow) => Promise<void>,
): Promise<ContactRow> {
  const row = await author.db
    .insertInto('contact')
    .values({
      project_id: author.projectId,
      first_name: contact.firstName,
      last_name: contact.lastName ?? null,
      job_title: contact.jobTitle ?? null,
      birthday: contact.birthday ?? null,
      language: contact.language ?? null,
      organization_id: contact.organizationId ?? null,
      possible_duplicate: contact.duplicateOf !== null,
      possible_duplicate_of: contact.duplicateOf,
      ...(contact.custom === undefined ? {} : { custom: contact.custom }),
      owner_id: contact.ownerId ?? null,
      created_by: author.actorId,
      created_by_api_key_id: author.actorApiKeyId ?? null,
    })
    .returningAll()
    .executeTakeFirstOrThrow()
  await replaceContactKeys(author, row.id, { phones: contact.phones, emails: contact.emails })
  await beforeEvents?.(row)
  await emitEvent(author, 'contact.created', { contact_id: row.id })
  await markedDuplicate(author, row.id, false, row.possible_duplicate)
  return row
}

/**
 * Язык контакта `code` вместо `current`: кода нет в справочнике — 400, как поле не той формы; значение
 * в архиве — 422, оставить прежнее архивное можно.
 */
async function checkLanguage(
  ctx: ContactContext,
  code: string | null | undefined,
  current: string | null = null,
): Promise<Result<null>> {
  const problem = await checkListValue(ctx.db, ctx.projectId, 'contactLanguages', code, current)
  if (problem === 'unknown') return refuse(400, 'INVALID_CONTACT', { path: 'language' })
  return problem ? refuse(422, 'CONTACT_LANGUAGE_ARCHIVED', { path: 'language' }) : ok(null)
}

async function createContact(
  ctx: ContactContext,
  input: ContactInput,
): Promise<Result<SavedContactView & OwnerWarnings>> {
  const language = await checkLanguage(ctx, input.language)
  if (!language.ok) return language
  if (input.organizationId && !(await organizationExists(ctx.db, input.organizationId))) {
    return refuse(404, 'ORGANIZATION_NOT_FOUND')
  }
  const custom = await prepareCustom(ctx, 'contact', {}, input.custom ?? {})
  if (!custom.ok) return custom
  // Поля «всегда» (тикет crm-fields/04): без значения контакт не создаётся.
  const required = requiredFieldsOutcome(
    await missingRequired(ctx, { entity: 'contact' }, custom.value.set),
  )
  if (!required.ok) return required
  // Без поля: сессией — тот, кто создаёт; ключом — без владельца.
  const owner = await checkNewOwner(ctx.db, input.ownerId, ctx.actorId)
  if (!owner.ok) return owner
  const { ownerId, ...warnings } = owner.value
  await lockContactKeys(ctx, input.phones ?? [], input.emails ?? [])
  const row = await insertContact(
    ctx,
    {
      firstName: input.firstName ?? '',
      lastName: input.lastName ?? null,
      jobTitle: input.jobTitle ?? null,
      birthday: input.birthday ?? null,
      language: input.language ?? null,
      organizationId: input.organizationId ?? null,
      phones: input.phones ?? [],
      emails: input.emails ?? [],
      duplicateOf: await findEmailContact(ctx.db, input.emails ?? []),
      custom: customInsert(custom.value),
      ownerId,
    },
    (inserted) =>
      finishCustom(ctx, { type: 'contact', id: inserted.id }, custom.value, { history: false }),
  )
  return ok({ ...(await saved(ctx, await contactView(ctx, row))), ...warnings })
}

/** Подписи номеров {номер: подпись} — в строку истории телефонов; undefined — подписей нет. */
function labelsOf(view: ContactView): Record<string, string> | undefined {
  const labels = view.phoneDetails.flatMap(({ phone, label }) =>
    label === null ? [] : [[phone, label] as const],
  )
  return labels.length === 0 ? undefined : Object.fromEntries(labels)
}

/** `given` вместе с телефонами и email, которые у контакта уже есть: прежние остаются первыми. */
async function withStoredKeys(
  db: Kysely<Database>,
  id: string,
  given: ContactInput,
): Promise<ContactInput> {
  const stored = await keysOfContact(db, id)
  const input = { ...given }
  for (const field of ['phones', 'emails'] as const) {
    if (given[field]) input[field] = [...new Set([...stored[field], ...given[field]])]
  }
  return input
}

/**
 * Дописать контакту `id` телефон и email — форма обязательных полей сделки (тикет crm-fields/11,
 * deals/deals.ts). Право «контакты: изменять» проверяется здесь: маршрут сделки его не требует.
 */
export async function addContactKeys(
  ctx: ContactContext,
  id: string,
  { phone, email }: { phone?: string | undefined; email?: string | undefined },
): Promise<Result<null>> {
  if (!can(ctx.permissions, 'contacts', 'edit')) return refuse(403, 'PERMISSION_DENIED')
  const input = parseInput(
    {
      ...(phone === undefined ? {} : { phones: [phone] }),
      ...(email === undefined ? {} : { emails: [email] }),
    },
    false,
  )
  if (!input.ok) return input
  const updated = await updateContact(ctx, id, input.value, { append: true })
  return updated.ok ? ok(null) : updated
}

/**
 * Правка контакта. Зовут маршруты и отмена изменений ключа (history/key-undo/contact-keys.ts); у
 * отмены `leaving` — email, которые она сейчас уберёт у других контактов: «возможного дубля» с ними
 * нет; `phoneLabels` — подписи возвращаемых номеров; `inTrash` — и у контакта в корзине: «возможный
 * дубль» ему проверит восстановление. `append` — телефоны и email дописываются к имеющимся.
 */
export async function updateContact(
  ctx: ContactContext,
  id: string,
  given: ContactInput,
  {
    leaving = [],
    phoneLabels,
    inTrash = false,
    append = false,
  }: {
    leaving?: readonly LeavingEmail[]
    phoneLabels?: ReadonlyMap<string, string>
    inTrash?: boolean
    append?: boolean
  } = {},
): Promise<Result<SavedContactView>> {
  // Ключи — до строки контакта: тот же порядок блокировок, что у приёма регистраций.
  await lockContactKeys(ctx, given.phones ?? [], given.emails ?? [])
  const found = await writableContact(ctx, id)
  if (!found.ok) return found
  const row = found.value
  const input = append ? await withStoredKeys(ctx.db, id, given) : given
  const trashed = row.deleted_at !== null
  if (trashed && !inTrash) return refuse(404, 'CONTACT_NOT_FOUND')
  const language = await checkLanguage(ctx, input.language, row.language)
  if (!language.ok) return language
  if (
    input.organizationId &&
    input.organizationId !== row.organization_id &&
    !(await organizationExists(ctx.db, input.organizationId))
  ) {
    return refuse(404, 'ORGANIZATION_NOT_FOUND')
  }
  // Проверяется только новый владелец: прежний, отключённый после назначения, правке не мешает.
  if (input.ownerId !== undefined) {
    const owner = await checkOwner(ctx.db, input.ownerId, row.owner_id)
    if (!owner.ok) return owner
  }
  const custom = await prepareCustom(ctx, 'contact', row.custom, input.custom ?? {})
  if (!custom.ok) return custom
  // Поле «всегда» не очищается; правка других полей старого контакта с пустым полем проходит.
  const cleared = requiredFieldsOutcome(await clearedRequired(ctx, 'contact', null, custom.value))
  if (!cleared.ok) return cleared
  const duplicateOf = trashed
    ? null
    : await findEmailContact(ctx.db, given.emails ?? [], { excludeId: id, leaving })
  const before = await contactView(ctx, row)
  await ctx.db
    .updateTable('contact')
    .set({
      ...(input.firstName === undefined ? {} : { first_name: input.firstName }),
      ...(input.lastName === undefined ? {} : { last_name: input.lastName }),
      ...(input.jobTitle === undefined ? {} : { job_title: input.jobTitle }),
      ...(input.birthday === undefined ? {} : { birthday: input.birthday }),
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.organizationId === undefined ? {} : { organization_id: input.organizationId }),
      ...(input.ownerId === undefined ? {} : { owner_id: input.ownerId }),
      ...(changesCustom(custom.value) ? { custom: customUpdate(custom.value) } : {}),
      ...duplicateMark(row, duplicateOf),
      updated_at: sql`now()`,
    })
    .where('id', '=', id)
    .execute()
  await replaceContactKeys(ctx, id, {
    ...input,
    // Отмена возвращает номер буква в букву.
    ...(phoneLabels
      ? { phoneLabels }
      : input.phones && { phones: asStored(before.phones, input.phones) }),
  })
  const after = await contactView(ctx, await reload(ctx, id))
  const phoneLabelsBefore = labelsOf(before)
  await recordChanges(
    ctx,
    { type: 'contact', id },
    diffFields(before, after, LOGGED_FIELDS).map((change) =>
      change.field === 'phones' && phoneLabelsBefore
        ? { ...change, phoneLabels: phoneLabelsBefore }
        : change,
    ),
  )
  await finishCustom(ctx, { type: 'contact', id }, custom.value, { history: true })
  await markedDuplicate(ctx, id, before.possibleDuplicate, after.possibleDuplicate)
  return ok(await saved(ctx, after))
}

function deletedAtChange(before: Date | string | null, after: Date | string | null): FieldChange {
  return {
    field: 'deletedAt',
    before: before === null ? null : iso(before),
    after: after === null ? null : iso(after),
  }
}

/** Что сделать со сделками удаляемого контакта; `ids` — сделки, удаление которых подтвердили. */
export type DealsDecision = { deals: 'keep' } | { deals: 'trash'; ids: readonly string[] }

/** Подтверждение — ровно тот список, что удалится: иначе за время между запросами он сменился. */
function confirmed(records: readonly DependentRecord[], confirm: readonly string[]): boolean {
  const ids = new Set(confirm.map((id) => id.toLowerCase()))
  return ids.size === records.length && records.every((r) => ids.has(r.id))
}

const dealRefs = (records: readonly DependentRecord[]) =>
  records.map(({ id, title }) => ({ id, title }))

/** Контакт можно удалить в корзину: его сделки и что с ними вправе сделать пользователь. */
async function removable(
  ctx: ContactContext,
  id: string,
): Promise<Result<Awaited<ReturnType<ContactDependents['pending']>>>> {
  const found = await writableContact(ctx, id)
  if (!found.ok) return found
  if (found.value.deleted_at !== null) return refuse(404, 'CONTACT_NOT_FOUND')
  const pending = await ctx.dependents.pending(ctx, id)
  return pending.choices.length === 0 ? refuse(403, 'PERMISSION_DENIED') : ok(pending)
}

/**
 * В корзину: контакт и, по выбору `decision`, его сделки (ContactDependents) — остаются без контакта
 * или уходят вместе с ним, если подтверждён ровно их список. Выбора нет или список сменился — 409
 * CONTACT_HAS_DEALS, ничего не удаляется; на выбранное нет права — 403. Зовут маршрут и движок
 * отката (history/undo/records.ts: сделки остаются).
 */
export async function trashContact(
  ctx: ContactContext,
  id: string,
  decision: DealsDecision | null,
): Promise<Result<null>> {
  const found = await removable(ctx, id)
  if (!found.ok) return found
  const { records, choices } = found.value
  if (records.length > 0) {
    if (decision && !choices.includes(decision.deals)) return refuse(403, 'PERMISSION_DENIED')
    if (!decision || (decision.deals === 'trash' && !confirmed(records, decision.ids))) {
      return refuse(409, 'CONTACT_HAS_DEALS', { deals: dealRefs(records), choices })
    }
  }
  const { deleted_at } = await ctx.db
    .updateTable('contact')
    .set({ deleted_at: sql`now()`, ...trashedBy(ctx) })
    .where('id', '=', id)
    .returning('deleted_at')
    .executeTakeFirstOrThrow()
  const deletedAt = new Date(deleted_at ?? Date.now())
  // Новой сделки у контакта за это время не появилось: его строка заблокирована (writableContact).
  if (decision?.deals === 'keep') {
    await ctx.dependents.keep(
      ctx,
      id,
      records.map((r) => r.id),
    )
  } else await ctx.dependents.trash(ctx, id, deletedAt)
  await recordChanges(ctx, { type: 'contact', id }, [deletedAtChange(null, deletedAt)])
  return ok(null)
}

/** Отказ зависимых записей — ответ API: без прав на них 403, сделка на удалённом этапе 409. */
function dependentRefusal(refused: DependentRefusal): Result<never> {
  return refused.code === 'PERMISSION_DENIED'
    ? refuse(403, 'PERMISSION_DENIED')
    : refuse(409, refused.code, { dealId: refused.dealId })
}

/**
 * Восстановление из корзины проверяет совпадения по тем же правилам, что создание: пока контакт
 * лежал в корзине, его телефон или email могли появиться у другого контакта. Телефон
 * восстановлению не мешает — ответ говорит, у кого он ещё есть; совпал email — отметка «возможный
 * дубль». Зовут маршрут и отмена изменений ключа (history/undo/records.ts).
 */
export async function restoreContact(
  ctx: ContactContext,
  id: string,
): Promise<Result<RestoredContactView>> {
  const found = await writableWithKeys(ctx, id)
  if (!found.ok) return found
  const row = found.value
  const { deleted_at } = row
  if (deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  const before = await contactView(ctx, row)
  const duplicateOf = await findEmailContact(ctx.db, before.emails, { excludeId: id })
  // Пока контакт в корзине, его отметка deleted_at — та же, что у сделок, удалённых с ним.
  const deals = await ctx.dependents.restore(ctx, id)
  if (deals.refusal) return dependentRefusal(deals.refusal)
  await ctx.db
    .updateTable('contact')
    .set({
      ...OUT_OF_TRASH,
      ...duplicateMark(row, duplicateOf),
      updated_at: sql`now()`,
    })
    .where('id', '=', id)
    .execute()
  // Просмотры вебинара, пришедшие, пока он лежал в корзине.
  await linkWebinarViews(ctx.db, ctx.projectId, row.id)
  // Живой снова — снова в парах дублей (вместе со сделками, вернувшимися с ним).
  await enqueueDuplicateScan(ctx.db, ctx.projectId, [{ entity: 'contact', id }])
  const after = await contactView(ctx, await reload(ctx, id))
  await recordChanges(ctx, { type: 'contact', id }, [
    deletedAtChange(deleted_at, null),
    ...diffFields(before, after, LOGGED_FIELDS),
  ])
  await markedDuplicate(ctx, id, before.possibleDuplicate, after.possibleDuplicate)
  return ok({ ...(await saved(ctx, after)), returnedDeals: deals.returned })
}

/** Что спросить до удаления контакта в корзину (`GET /v1/contacts/:id/removal`). */
export interface ContactRemoval extends ContactRegistrations {
  /** Сделки, где контакт основной. */
  deals: { id: string; title: string }[]
  /** Что можно сделать со сделками: `keep` — оставить без контакта, `trash` — удалить вместе с ним. */
  choices: readonly DealsChoice[]
}

/**
 * Право и отказы — как у самого удаления; ничего не меняет. `registrations` — заявки, которые
 * сотрутся, если потом удалить контакт из корзины окончательно.
 */
async function contactRemoval(ctx: ContactContext, id: string): Promise<Result<ContactRemoval>> {
  const found = await removable(ctx, id)
  if (!found.ok) return found
  const { records, choices } = found.value
  return ok({ deals: dealRefs(records), choices, ...(await contactRegistrations(ctx, id)) })
}

/**
 * Окончательное удаление из корзины: телефоны, email и заявки уходят каскадом, история «было →
 * стало» стирается (в ней персональные данные), в журнал опасных действий — только id. Так же
 * уходят слитые в него. Сделки контакта и слитых остаются без них.
 */
async function purgeContact(ctx: ContactContext, id: string): Promise<Result<null>> {
  // Слитые в него уходят вместе с ним: блокируются до него и до сделок, по id (chains.ts).
  if (UUID.test(id)) await lockContactChains(ctx.db, [id])
  const found = await writableContact(ctx, id)
  if (!found.ok) return found
  if (found.value.deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  const refused = await ctx.dependents.purge(ctx, id)
  if (refused) return dependentRefusal(refused)
  const chain = (await contactChains(ctx.db, [id])).get(found.value.id)
  await purgeFromTrash(ctx, { type: 'contact', id }, chain)
  await audit.record(ctx.db, ctx.projectId, {
    action: 'contact.purged',
    actorId: ctx.actorId,
    ip: ctx.ip,
    entity: { type: 'contact', id },
  })
  return ok(null)
}

/**
 * Выдача для карточек и выбора (только сессия). `q` — поиск клиента в окнах (тикет crm-deals/19): по
 * имени, телефону и email, по правилам быстрого поиска (search/match.ts) и в его порядке; без `q` —
 * новые сверху. Точный поиск по телефону и email с «чужим клиентом» — searchContacts.
 */
async function listContacts(ctx: ContactContext, c: Ctx): Promise<Result<ContactView[]>> {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_CONTACT', { path: 'limit' })
  const organizationId = c.req.query('organizationId')
  if (organizationId !== undefined && !UUID.test(organizationId)) return ok([])
  const q = c.req.query('q')?.trim() ?? ''
  if (q.length > MAX_QUERY_LENGTH) return refuse(400, 'INVALID_CONTACT', { path: 'q' })
  if (q.length >= MIN_QUERY_LENGTH) {
    return ok(await matchingContacts(ctx, q, limit, organizationId))
  }
  let query = ctx.db
    .selectFrom('contact')
    .selectAll()
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, ctx.scope.read, ctx.viewer))
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
  // Одна буква или цифра: триграммам её мало, а новые контакты с ней находятся сразу.
  if (q !== '') {
    query = query.where(sql<boolean>`concat_ws(' ', first_name, last_name) ilike ${likePattern(q)}`)
  }
  if (organizationId !== undefined) query = query.where('organization_id', '=', organizationId)
  return ok(await contactViews(ctx, await query.execute()))
}

/** Первые `limit` контактов под запрос `q` — порядок быстрого поиска. */
async function matchingContacts(
  ctx: ContactContext,
  q: string,
  limit: number,
  organizationId: string | undefined,
): Promise<ContactView[]> {
  const match = parseMatch(q)
  const build = (matches: TextMatches, nearest = false) => {
    const query = contactsQuery(ctx.db, match, ctx.scope.read, ctx.viewer, matches, limit, nearest)
    return organizationId === undefined
      ? query
      : query.where('organization_id', '=', organizationId)
  }
  const found =
    match.kind === 'text'
      ? await rankedRows(ctx.db, (matches) => build(matches), limit, undefined, {
          match,
          find: () => build('similar', true).execute(),
        })
      : await nearestRows(ctx.db, match, (nearest) => build('all', nearest), limit)
  if (found.length === 0) return []
  const order = new Map(found.map((row, index) => [row.id, index]))
  const rows = await ctx.db
    .selectFrom('contact')
    .selectAll()
    .where('id', 'in', [...order.keys()])
    .execute()
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  return contactViews(ctx, rows)
}

/**
 * Ответ поиска контакта по телефону или email (`GET /v1/contacts?phone=…&email=…`) и по id
 * Pipedrive (`?pipedrive_id=…`).
 */
export interface ContactSearchPage extends Page<ContactView> {
  /**
   * «Чужой клиент»: совпал контакт вне охвата чтения — без его id, имени, телефонов и email,
   * только менеджер его открытой сделки (spec.md MVP, раздел 4); null — таких совпадений нет.
   */
  outOfScope: OutOfScope | null
  /**
   * Только у поиска по телефону: контакты в охвате, у которых с номером совпали лишь последние 9
   * цифр, — это может быть другой человек (`612345678` и `+34612345678`). Вне охвата — не упомянуты.
   */
  possibleMatches: ContactView[]
}

/**
 * Поиск по телефону (любая запись номера, phoneKey), email (normalizeEmail, без учёта регистра) или
 * id Pipedrive (ссылка проекта, тикет crm-pipedrive-sync/03) среди контактов проекта вне корзины:
 * видимые — в `data`, старые первыми, совпадение вне охвата — `outOfScope` без данных контакта;
 * совпали только последние 9 цифр номера — `possibleMatches`. Контакты и ссылки другого проекта не
 * видны вовсе (row-level security).
 *
 * shortcut: одна страница без курсора, больше PAGE_LIMIT_MAX совпадений не отдаёт; нужен курсор,
 * если один телефон или email окажется у сотен контактов проекта.
 */
async function searchContacts(
  ctx: ContactContext,
  rawPhone: string | undefined,
  rawEmail: string | undefined,
  pipedriveId?: number,
): Promise<Result<ContactSearchPage>> {
  const key = rawPhone === undefined ? undefined : searchedPhone(rawPhone)
  if (key === null) return refuse(422, 'INVALID_PHONE', { path: 'phone' })
  let others = liveContacts(ctx.db)
  if (rawEmail !== undefined) {
    const email = normalizeEmail(rawEmail)
    if (email === null) return refuse(422, 'INVALID_EMAIL', { path: 'email' })
    others = others.where('contact.id', 'in', (eb) =>
      eb.selectFrom('contact_email').select('contact_id').where('email', '=', email),
    )
  }
  if (pipedriveId !== undefined) {
    others = others.where('contact.id', 'in', pipedriveLinked('contact', pipedriveId))
  }
  const matched = key === undefined ? others : others.where('contact.id', 'in', withPhoneKey(key))
  const visible = async (query: typeof matched) =>
    contactViews(
      ctx,
      await query
        .selectAll('contact')
        .where((eb) => contactScopePredicate(eb, ctx.scope.read, ctx.viewer))
        .orderBy('contact.created_at')
        .orderBy('contact.id')
        .limit(PAGE_LIMIT_MAX)
        .execute(),
    )
  return ok({
    data: await visible(matched),
    next_cursor: null,
    outOfScope: await hiddenAmong(ctx, matched),
    possibleMatches:
      key === undefined || phoneLinkKey(key) === null
        ? []
        : await visible(
            others
              .where('contact.id', 'in', withPhoneTail(phoneTail(key)))
              .where('contact.id', 'not in', withPhoneKey(key)),
          ),
  })
}

/** Ключ номера из параметра `phone`; null — не номер. */
function searchedPhone(raw: string): string | null {
  const phone = phoneText(raw)
  return phone === null ? null : phoneKey(phone)
}

/**
 * `GET /v1/contacts?filter_id=` (тикет crm-filters/05): контакты сохранённого фильтра в охвате
 * чтения — по правилам списка (contacts/list.ts: `filter_id`, `limit`, `cursor`, новые сверху),
 * в форме карточки контакта, как у поиска. Контакт вне охвата в выдачу не попадает, поэтому
 * `outOfScope` — null, `possibleMatches` — пусто.
 */
async function contactsByFilter(
  ctx: ContactContext,
  c: Ctx,
): Promise<Result<ContactSearchPage & { unavailableConditions?: number }>> {
  const query = await readContactListQuery(c)
  if (!query.ok) return query
  const page = await contactListRows({ ...ctx, scope: ctx.scope.read }, query.value)
  return ok(
    withUnavailable(
      {
        data: await contactViews(ctx, page.rows),
        next_cursor: page.next_cursor,
        outOfScope: null,
        possibleMatches: [],
      },
      query.value,
    ),
  )
}

/**
 * Новый контакт из тела запроса `body` по правилам `POST /v1/contacts` (права проверяет
 * вызывающий): «создать сделку с новым контактом» (deals/deals.ts).
 */
export async function createContactInRequest(
  c: Ctx,
  body: Record<string, unknown>,
): Promise<Result<SavedContactView & OwnerWarnings>> {
  const input = parseInput(body, true)
  if (!input.ok) return input
  return createContact(await contactContext(c, NO_CONTACT_DEPENDENTS), input.value)
}

/**
 * Что сделать со сделками удаляемого контакта: `deals=keep|trash`, `confirm=<id сделок через
 * запятую>`. `confirm` без `deals` — «удалить вместе»: так подтверждает окно удаления apps/web до
 * crm-deals/21; ключ API выбирает явно (тикет crm-integrations-api/30) — 400. Ни того, ни другого —
 * null: запрос не выбрал.
 */
function readDealsDecision(c: Ctx): Result<DealsDecision | null> {
  const confirm = c.req.query('confirm')
  if (c.get('apiKey') && confirm !== undefined && c.req.query('deals') === undefined) {
    return refuse(400, 'INVALID_CONTACT', { path: 'deals' })
  }
  const deals = c.req.query('deals') ?? (confirm === undefined ? undefined : 'trash')
  if (deals === undefined) return ok(null)
  if (deals === 'keep') return ok({ deals })
  if (deals !== 'trash') return refuse(400, 'INVALID_CONTACT', { path: 'deals' })
  return ok({ deals, ids: (confirm ?? '').split(',').filter((dealId) => dealId !== '') })
}

/** Маршруты контактов: `/v1/contacts`. `dependents` — что станет со сделками контакта. */
export function contactsRoutes({
  dependents = NO_CONTACT_DEPENDENTS,
}: {
  dependents?: ContactDependents
} = {}) {
  const context = (c: Ctx) => contactContext(c, dependents)
  const hook = refusalHook('INVALID_CONTACT')
  const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
    typed(outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome))
  const update = async (c: Ctx) => {
    const body = await readBody(c)
    if (!body) return fail(c, refuse(400, 'INVALID_CONTACT', { path: '' }))
    const input = parseInput(body, false)
    if (!input.ok) return fail(c, input)
    const outcome = await updateContact(await context(c), c.req.param('id') ?? '', input.value)
    return outcome.ok ? c.json<SavedContactView>(outcome.value) : fail(c, outcome)
  }
  // Маршруты, открытые ключу API, — `openapi()` с keyRoute (contacts/openapi.ts); остальные —
  // только сессия: ключ получает 403 API_KEY_NOT_ALLOWED.
  const app = new OpenAPIHono<PermissionsEnv>()
  // С `phone` или `email` — поиск (страница и «чужой клиент»); с `filter_id` — контакты
  // сохранённого фильтра (тикет crm-filters/05; вместе с `phone`/`email` — 400, решено без
  // владельца); с `pipedrive_id` — контакт по ссылке Pipedrive, как поиск по телефону (тикет
  // crm-pipedrive-sync/03; вместе с любым из трёх — 400); без них — прежняя выдача карточек и
  // подсказок apps/web (массив), ключу она не открыта.
  app.openapi(
    searchContactsRoute,
    async (c) => {
      const phone = c.req.query('phone')
      const email = c.req.query('email')
      const ctx = await context(c)
      const rawPipedriveId = c.req.query('pipedrive_id')
      if (rawPipedriveId !== undefined) {
        const pipedriveId = readPipedriveId(rawPipedriveId)
        const alone =
          phone === undefined && email === undefined && c.req.query('filter_id') === undefined
        if (!alone || pipedriveId == null) {
          return respond(c, refuse(400, 'INVALID_CONTACT', { path: 'pipedrive_id' }))
        }
        return respond(c, await searchContacts(ctx, undefined, undefined, pipedriveId))
      }
      if (c.req.query('filter_id') !== undefined) {
        if (phone !== undefined || email !== undefined) {
          return respond(c, refuse(400, 'INVALID_CONTACT', { path: 'filter_id' }))
        }
        return respond(c, await contactsByFilter(ctx, c))
      }
      if (phone !== undefined || email !== undefined) {
        return respond(c, await searchContacts(ctx, phone, email))
      }
      if (c.get('apiKey')) return respond(c, refuse(400, 'INVALID_CONTACT', { path: 'phone' }))
      return respond(c, await listContacts(ctx, c))
    },
    hook,
  )
  app.openapi(
    getContactRoute,
    async (c) => {
      const id = c.req.param('id') ?? ''
      const ctx = await context(c)
      const row = UUID.test(id) ? await findContact(ctx, id, ctx.scope.read) : undefined
      if (!row && UUID.test(id)) return respond(c, await notFound(ctx, id))
      if (!row || row.deleted_at !== null) return respond(c, refuse(404, 'CONTACT_NOT_FOUND'))
      return respond(c, ok(await contactCard(ctx, await contactView(ctx, row))))
    },
    hook,
  )
  app.openapi(
    createContactRoute,
    async (c) => {
      const body = await readBody(c)
      if (!body) return respond(c, refuse(400, 'INVALID_CONTACT', { path: '' }))
      const input = parseInput(body, true)
      if (!input.ok) return respond(c, input)
      return respond(c, await createContact(await context(c), input.value), 201)
    },
    hook,
  )
  app.openapi(patchContactRoute, async (c) => typed(await update(c)), hook)
  // Корзина (тикет crm-integrations-api/30): убрать и вернуть может и ключ, стереть — только сессия.
  app.openapi(
    contactRemovalRoute,
    async (c) => respond(c, await contactRemoval(await context(c), c.req.param('id') ?? '')),
    hook,
  )
  app.openapi(
    trashContactRoute,
    async (c) => {
      const decision = readDealsDecision(c)
      if (!decision.ok) return typed(fail(c, decision))
      const outcome = await trashContact(await context(c), c.req.param('id') ?? '', decision.value)
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    hook,
  )
  app.openapi(
    restoreContactRoute,
    async (c) => respond(c, await restoreContact(await context(c), c.req.param('id') ?? '')),
    hook,
  )
  // Карточка контакта apps/web — PUT с теми же правилами, что PATCH; ключу закрыт.
  return app
    .put('/:id', requirePermission('contacts', 'edit'), update)
    .delete('/:id/permanent', requirePermission('trash', 'delete'), async (c) => {
      const outcome = await purgeContact(await context(c), c.req.param('id'))
      return outcome.ok ? c.body(null, 204) : fail(c, outcome)
    })
}
