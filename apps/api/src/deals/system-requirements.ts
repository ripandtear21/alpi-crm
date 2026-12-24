import type { Database } from '@alpi/db'
import {
  can,
  hasStandalone,
  isRequirableSystemField,
  type MissingSystemField,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { contactScopePredicate } from '../contacts/scope.ts'
import type { StageTarget } from './stage-requirements.ts'
import type { DealContext, DealRow } from './store.ts'

// Обязательные системные поля сделки (тикет crm-fields/11; .scratch/crm-mvp/spec.md, 13.0.5, пункт
// 33): какие из них не заполнены у сделки, которую ставят в `target`. Правила воронки — таблица
// system_field_required_stage (pipelines/required-fields.ts). Спрашивает точка расширения
// stage-requirements.ts, поэтому пути те же, что у своих полей; приём заявок, загрузка и сверка Pipedrive
// идут мимо неё.
//
// - Правило «с этапа X» действует на X, на этапах после него и при выигрыше; «при выигрыше» — только
//   при нём: так же, как у своих полей (fields/requirements.ts).
// - Сумма 0 — заполнена, если её указали явно (deal.amount_entered). Товары — хотя бы одна строка.
//   Телефон и email — хотя бы один у основного контакта; контакта нет — нет и их.
// - `fillable` — может ли действующий заполнить поле сам. Ни значений, ни записей ответ не называет.

/** Сделка, какой она станет после действия; товары и контакты записаны до проверки. */
export type PlacedDeal = Pick<
  DealRow,
  | 'amount'
  | 'amount_entered'
  | 'expected_close_date'
  | 'organization_id'
  | 'primary_contact_id'
  | 'owner_id'
> & {
  /** null — сделка ещё не записана: есть ли у неё товары, говорит `hasProducts`. */
  id: string | null
  hasProducts?: boolean
}

/** Системные поля воронки, обязательные в `target`, в порядке показа. */
async function requiredFields(
  db: Kysely<Database>,
  target: StageTarget,
): Promise<RequirableSystemField[]> {
  const rows = await db
    .selectFrom('system_field_required_stage as r')
    .select('r.field')
    .where('r.pipeline_id', '=', target.pipelineId)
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
  return REQUIRABLE_SYSTEM_FIELDS.filter((field) => required.has(field))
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

async function hasProducts(db: Kysely<Database>, deal: PlacedDeal): Promise<boolean> {
  if (deal.id === null) return deal.hasProducts === true
  const row = await db
    .selectFrom('deal_product')
    .select('id')
    .where('deal_id', '=', deal.id)
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

function isFilled(
  db: Kysely<Database>,
  field: RequirableSystemField,
  deal: PlacedDeal,
): boolean | Promise<boolean> {
  switch (field) {
    case 'amount':
      return deal.amount_entered || Number(deal.amount) !== 0
    case 'expectedCloseDate':
      return deal.expected_close_date !== null
    case 'organizationId':
      return deal.organization_id !== null
    case 'primaryContactId':
      return deal.primary_contact_id !== null
    case 'ownerId':
      return deal.owner_id !== null
    case 'products':
      return hasProducts(db, deal)
    case 'contactPhone':
      return hasContactKey(db, 'contact_phone', deal.primary_contact_id)
    case 'contactEmail':
      return hasContactKey(db, 'contact_email', deal.primary_contact_id)
  }
}

/** Может ли действующий менять контакт: право «контакты: изменять» и охват изменения. */
async function contactWritable(ctx: DealContext, contactId: string): Promise<boolean> {
  const row = await ctx.db
    .selectFrom('contact')
    .select('id')
    .where('id', '=', contactId)
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, ctx.permissions.scopes.contacts.write, ctx.viewer))
    .executeTakeFirst()
  return row !== undefined
}

function isFillable(
  ctx: DealContext,
  field: RequirableSystemField,
  deal: PlacedDeal,
): boolean | Promise<boolean> {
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
      return deal.primary_contact_id === null
        ? can(permissions, 'contacts', 'view')
        : contactWritable(ctx, deal.primary_contact_id)
  }
}

/** Незаполненные системные поля сделки `deal`, которую ставят в `target`. */
export async function missingSystemFields(
  ctx: DealContext,
  target: StageTarget,
  deal: PlacedDeal,
): Promise<MissingSystemField[]> {
  const missing: MissingSystemField[] = []
  // Запросы по очереди: транзакция проекта — одно соединение.
  for (const code of await requiredFields(ctx.db, target)) {
    if (await isFilled(ctx.db, code, deal)) continue
    missing.push({ code, fillable: await isFillable(ctx, code, deal) })
  }
  return missing
}
