import type { ContactTable, Database, OrganizationTable } from '@alpi/db'
import {
  can,
  closedWithout,
  FIELD_ENTITY_RESOURCE,
  fieldGroupAccess,
  hasStandalone,
  isRequirableSystemField,
  type MissingRecordField,
  type MissingSystemField,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
  type RequiredRecord,
} from '@alpi/shared'
import { type Kysely, type Selectable, sql } from 'kysely'
import { contactScopePredicate } from '../contacts/scope.ts'
import { customValue } from '../fields/values.ts'
import { type OwnRequiredField, ownFieldOf, requiredRules } from '../pipelines/required-rules.ts'
import type { StageTarget } from './stage-requirements.ts'
import type { DealContext, DealRow } from './store.ts'

// Обязательные поля сделки, кроме её своих (тикеты crm-fields/11 и 12; .scratch/crm-mvp/spec.md, 13.0.5,
// пункты 14 и 33): системные поля, метки, участники, поля основного контакта и организации, свои их поля
// тоже — какие из них не заполнены у сделки, которую ставят в `target`. Правила воронки — таблица
// system_field_required_stage (pipelines/required-fields.ts). Спрашивает точка расширения
// stage-requirements.ts, поэтому пути те же, что у своих полей; приём заявок, загрузка и сверка Pipedrive
// идут мимо неё.
//
// - Правило «с этапа X» действует на X, на этапах после него и при выигрыше; «при выигрыше» — только
//   при нём: так же, как у своих полей (fields/requirements.ts).
// - Сумма 0 — заполнена, если её указали явно (deal.amount_entered). Товары, метки и участники — хотя бы
//   один; основной контакт участником не считается. Телефон и email — хотя бы один у основного контакта.
//   Контакта или организации у сделки нет — нет и их полей.
// - Архивное и удаляемое своё поле не проверяется, правило остаётся: вернётся поле — вернётся и оно.
// - Правило тикета 12 на поле, закрытом для роли (нет права смотреть такие записи, контакт вне охвата
//   чтения, группа поля скрыта), в ответе не названо — только посчитано (`hiddenCount`).
// - `fillable` — может ли действующий заполнить поле сам. Ни значений, ни записей ответ не называет.
// - Правил нет — запрос один, как до тикета 12: контакт и организация читаются, только если их поле
//   требуется.

/** Сделка, какой она станет после действия; товары, метки, участники и контакты записаны до проверки. */
export type PlacedDeal = Pick<
  DealRow,
  | 'amount'
  | 'amount_entered'
  | 'expected_close_date'
  | 'organization_id'
  | 'primary_contact_id'
  | 'owner_id'
> & {
  /** null — сделка ещё не записана: что у неё будет, говорят поля `has…`. */
  id: string | null
  hasProducts?: boolean
  hasLabels?: boolean
  hasParticipants?: boolean
}

/** Поля воронки, обязательные в `target`, в порядке показа. */
async function requiredFields(
  db: Kysely<Database>,
  target: StageTarget,
): Promise<{ system: RequirableSystemField[]; own: OwnRequiredField[] }> {
  const rows = await requiredRules(db, target.pipelineId)
    .where('f.archived_at', 'is', null)
    .where('f.purge_requested_at', 'is', null)
    .where(
      'won' in target
        ? sql<boolean>`true`
        : sql<boolean>`r.stage_id is not null and exists (
            select from stage rs, stage ts
            where rs.id = r.stage_id and ts.id = ${target.stageId}
              and (rs.position, rs.created_at, rs.id) <= (ts.position, ts.created_at, ts.id)
          )`,
    )
    .execute()
  const required = new Set(rows.map((row) => row.field).filter(isRequirableSystemField))
  return {
    system: REQUIRABLE_SYSTEM_FIELDS.filter((field) => required.has(field)),
    own: rows.flatMap((row) => ownFieldOf(row) ?? []),
  }
}

async function hasContactKey(
  db: Kysely<Database>,
  table: 'contact_phone' | 'contact_email',
  contactId: string | null,
): Promise<boolean> {
  if (contactId === null) return false
  const row = await db
    .selectFrom(table)
    .select('contact_id')
    .where('contact_id', '=', contactId)
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

type DealRows = 'deal_product' | 'deal_label_link' | 'deal_participant'

/** Есть ли у сделки `dealId` хоть одна строка `table`. */
export async function hasDealRow(
  db: Kysely<Database>,
  table: DealRows,
  dealId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom(table)
    .select('deal_id')
    .where('deal_id', '=', dealId)
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

/** То же у сделки после действия; `before` — у ещё не записанной. */
const hasRow = (
  db: Kysely<Database>,
  table: DealRows,
  deal: PlacedDeal,
  before: boolean | undefined,
): boolean | Promise<boolean> =>
  deal.id === null ? before === true : hasDealRow(db, table, deal.id)

/** Заполнена ли сумма: 0 — только если её указали явно. */
export const hasAmount = (deal: Pick<DealRow, 'amount' | 'amount_entered'>): boolean =>
  deal.amount_entered || Number(deal.amount) !== 0

/** Заполнено ли поле; `records` — контакт и организация сделки, если их поля требуются. */
function isFilled(
  db: Kysely<Database>,
  field: RequirableSystemField,
  deal: PlacedDeal,
  { contact, organization }: DealRecords,
): boolean | Promise<boolean> {
  switch (field) {
    case 'amount':
      return hasAmount(deal)
    case 'expectedCloseDate':
      return deal.expected_close_date !== null
    case 'organizationId':
      return deal.organization_id !== null
    case 'primaryContactId':
      return deal.primary_contact_id !== null
    case 'ownerId':
      return deal.owner_id !== null
    case 'products':
      return hasRow(db, 'deal_product', deal, deal.hasProducts)
    case 'labels':
      return hasRow(db, 'deal_label_link', deal, deal.hasLabels)
    case 'participants':
      return hasRow(db, 'deal_participant', deal, deal.hasParticipants)
    case 'contactPhone':
      return hasContactKey(db, 'contact_phone', deal.primary_contact_id)
    case 'contactEmail':
      return hasContactKey(db, 'contact_email', deal.primary_contact_id)
    case 'contactLastName':
      return hasText(contact?.last_name)
    case 'contactJobTitle':
      return hasText(contact?.job_title)
    case 'contactBirthday':
      return hasText(contact?.birthday)
    case 'contactLanguage':
      return hasText(contact?.language)
    case 'contactOrganizationId':
      return hasText(contact?.organization_id)
    case 'contactOwnerId':
      return hasText(contact?.owner_id)
    case 'organizationAddress':
      return hasText(organization?.address)
    case 'organizationWebsite':
      return hasText(organization?.website)
    case 'organizationOwnerId':
      return hasText(organization?.owner_id)
  }
}

/** Контакт сделки и что с ним может действующий; undefined — контакта нет или его поля не требуются. */
interface RequiredContact extends ContactFields {
  readable: boolean
  writable: boolean
}
/** То же об организации: охвата у неё нет, менять нельзя только ту, что в корзине. */
interface RequiredOrganization extends OrganizationFields {
  writable: boolean
}
type ContactFields = Pick<
  Selectable<ContactTable>,
  'last_name' | 'job_title' | 'birthday' | 'language' | 'organization_id' | 'owner_id' | 'custom'
>
type OrganizationFields = Pick<
  Selectable<OrganizationTable>,
  'address' | 'website' | 'owner_id' | 'custom'
>

interface DealRecords {
  contact?: RequiredContact | undefined
  organization?: RequiredOrganization | undefined
}

const hasText = (value: unknown): boolean => value !== undefined && value !== null && value !== ''

/**
 * Контакт `id` с признаками охвата чтения и изменения (право на раздел — у вызывающего). Охват
 * сравнивает владельца и создателя, а у контакта их может не быть: `is true` — чтобы NULL значил «нет».
 */
function requiredContact(ctx: DealContext, id: string): Promise<RequiredContact | undefined> {
  const { read, write } = ctx.permissions.scopes.contacts
  return ctx.db
    .selectFrom('contact')
    .select([
      'last_name',
      'job_title',
      'birthday',
      'language',
      'organization_id',
      'owner_id',
      'custom',
    ])
    .select((eb) => {
      const writable = eb.and([
        eb('deleted_at', 'is', null),
        contactScopePredicate(eb, write, ctx.viewer),
      ])
      return [
        sql<boolean>`(${contactScopePredicate(eb, read, ctx.viewer)}) is true`.as('readable'),
        sql<boolean>`(${writable}) is true`.as('writable'),
      ]
    })
    .where('id', '=', id)
    .executeTakeFirst()
}

const requiredOrganization = (
  db: Kysely<Database>,
  id: string,
): Promise<RequiredOrganization | undefined> =>
  db
    .selectFrom('organization')
    .select(['address', 'website', 'owner_id', 'custom'])
    .select((eb) => [eb('deleted_at', 'is', null).$castTo<boolean>().as('writable')])
    .where('id', '=', id)
    .executeTakeFirst()

/** Записи сделки, чьи поля требует этап. */
async function requiredRecords(
  ctx: DealContext,
  { system, own }: { system: readonly RequirableSystemField[]; own: readonly OwnRequiredField[] },
  deal: PlacedDeal,
): Promise<DealRecords> {
  // Телефон и email — тоже поля контакта, но им самого контакта читать незачем (isFillable прочтёт охват).
  const needs = (entity: RequiredRecord) =>
    own.some((field) => field.entity === entity) ||
    system.some(
      (field) => field !== 'participants' && closedWithout(field) === FIELD_ENTITY_RESOURCE[entity],
    )
  const { primary_contact_id: contactId, organization_id: organizationId } = deal
  return {
    contact:
      contactId !== null && needs('contact') ? await requiredContact(ctx, contactId) : undefined,
    organization:
      organizationId !== null && needs('organization')
        ? await requiredOrganization(ctx.db, organizationId)
        : undefined,
  }
}

/** Видит ли действующий поля контакта или организации сделки: право смотреть и охват чтения. */
const recordVisible = (
  { permissions }: DealContext,
  entity: RequiredRecord,
  { contact }: DealRecords,
): boolean =>
  can(permissions, FIELD_ENTITY_RESOURCE[entity], 'view') &&
  (entity === 'organization' || contact === undefined || contact.readable === true)

/** Может ли действующий менять запись: у сделки её ещё нет — ту, что он выберет. */
const recordWritable = (
  { permissions }: DealContext,
  entity: RequiredRecord,
  { [entity]: record }: DealRecords,
): boolean =>
  can(permissions, FIELD_ENTITY_RESOURCE[entity], 'edit') &&
  (record === undefined || record.writable === true)

/** Закрыто ли от действующего само требование: тогда его не называют. */
function isHidden(ctx: DealContext, field: RequirableSystemField, records: DealRecords): boolean {
  const resource = closedWithout(field)
  if (resource === null) return false
  if (field === 'participants') return !can(ctx.permissions, 'contacts', 'view')
  return !recordVisible(ctx, resource === 'contacts' ? 'contact' : 'organization', records)
}

async function isFillable(
  ctx: DealContext,
  field: RequirableSystemField,
  deal: PlacedDeal,
  records: DealRecords,
): Promise<boolean> {
  const { permissions } = ctx
  switch (field) {
    // Сумму и дату меняет каждый, кому доступно само действие.
    case 'amount':
    case 'expectedCloseDate':
      return true
    case 'organizationId':
      return can(permissions, 'organizations', 'view')
    case 'primaryContactId':
      return can(permissions, 'contacts', 'view')
    // Себя на сделку очереди ставит каждый, у ключа API «себя» нет (deals.ts, resolveOwner).
    case 'ownerId':
      return ctx.actorId !== null || hasStandalone(permissions, 'transfer_deals')
    // Без права видеть товары выбрать их в форме не из чего.
    case 'products':
      return can(permissions, 'deals', 'edit') && can(permissions, 'products', 'view')
    case 'contactPhone':
    case 'contactEmail':
      if (!can(permissions, 'contacts', 'edit')) return false
      if (deal.primary_contact_id === null) return can(permissions, 'contacts', 'view')
      return (
        (records.contact ?? (await requiredContact(ctx, deal.primary_contact_id)))?.writable ===
        true
      )
    // Метку ставит и создание сделки, участника — только право её менять.
    case 'labels':
      return can(permissions, 'deals', 'edit') || can(permissions, 'deals', 'create')
    case 'participants':
      return can(permissions, 'deals', 'edit') && can(permissions, 'contacts', 'view')
    case 'contactLastName':
    case 'contactJobTitle':
    case 'contactBirthday':
    case 'contactLanguage':
    case 'contactOwnerId':
      return recordWritable(ctx, 'contact', records)
    // Без права смотреть организации выбрать её не из чего.
    case 'contactOrganizationId':
      return recordWritable(ctx, 'contact', records) && can(permissions, 'organizations', 'view')
    case 'organizationAddress':
    case 'organizationWebsite':
    case 'organizationOwnerId':
      return recordWritable(ctx, 'organization', records)
  }
}

/** Незаполненные поля сделки `deal`, которую ставят в `target`; закрытые от роли — числом. */
export async function missingSystemFields(
  ctx: DealContext,
  target: StageTarget,
  deal: PlacedDeal,
): Promise<{ system: MissingSystemField[]; records: MissingRecordField[]; hiddenCount: number }> {
  const required = await requiredFields(ctx.db, target)
  const records = await requiredRecords(ctx, required, deal)
  const system: MissingSystemField[] = []
  const own: MissingRecordField[] = []
  let hiddenCount = 0
  // Запросы по очереди: транзакция проекта — одно соединение.
  for (const code of required.system) {
    if (await isFilled(ctx.db, code, deal, records)) continue
    if (isHidden(ctx, code, records)) hiddenCount += 1
    else system.push({ code, fillable: await isFillable(ctx, code, deal, records) })
  }
  for (const { entity, code, nameUk, nameRu, groupId } of required.own) {
    const record = records[entity]
    if (record && customValue(record.custom, code) !== null) continue
    const access = fieldGroupAccess(ctx.permissions, { id: groupId, entity })
    if (access === 'hidden' || !recordVisible(ctx, entity, records)) {
      hiddenCount += 1
      continue
    }
    const fillable = access === 'edit' && recordWritable(ctx, entity, records)
    own.push({ entity, code, nameUk, nameRu, fillable })
  }
  return { system, records: own, hiddenCount }
}
