import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { DEAL_CURRENCIES, DEFAULT_CURRENCY, MAX_AMOUNT, MAX_TITLE_LENGTH } from '../deals/store.ts'
import type { PipedriveSyncClient, Query } from '../pipedrive-filters/client.ts'
import { defaultProjectId } from './contacts.ts'
import { withSyncProject } from './context.ts'
import {
  calendarDate,
  linkedParty,
  NO_CONTACT,
  OPEN_DEAL_CONFLICT,
  openRival,
  UNKNOWN_CURRENCY,
} from './deals.ts'
import {
  fillCustomValues,
  mapCustomValues,
  type PdField,
  STANDARD_FIELDS_KEY,
  unmappedFieldIssues,
  writeUnmappedSection,
} from './fields.ts'
import { newIssues, PENDING_LINK, type PendingIssues, withIssues } from './issues.ts'
import { findLinked, linkedIds, relink } from './links.ts'
import { isNewer, optionalIdSchema, parse, pdTime, sameTime, timeSchema } from './pd-schema.ts'
import { projectIds, trashRow } from './trash-links.ts'
import { ensureOwner, type SyncedUser } from './users.ts'

// Лиды Pipedrive, Leads Inbox (тикет crm-pipedrive-sync/17; spec.md, решение владельца по В2 —
// вариант а; «Воронка лидов»). Сущности «лид» в CRM нет (GLOSSARY.md, «Сделка»): лид — сделка.
//
// - Активный лид (`/v1/leads`) — открытая сделка в проекте по умолчанию (ALPI,
//   DEFAULT_PROJECT_CODE) на первом этапе основной воронки (mainStage), с меткой LEAD_LABEL_NAME.
//   Ссылка — `lead` (id лида — uuid), не `deal`: повтор пишет ту же сделку, а номер сделки
//   Pipedrive у неё не показывается. Воронку и этап после вставки синхронизация не меняет.
// - Архивный лид (`/v1/leads/archived`, `is_archived`) в CRM не пишется — остаётся в архиве JSON
//   (archive.ts); копия, записанная раньше, уходит в корзину. Удалённый лид (в том числе
//   превращённый в сделку: Pipedrive переносит в сделку заметки и задачи и удаляет лид) — в
//   корзину функцией trashLinked (вызывает сверка или вебхук, тикет 16); сделка, ставшая из
//   лида, — обычная сделка deals.ts.
// - Правила как у сделок (тикет 11): валюта вне DEAL_CURRENCIES — UNKNOWN_CURRENCY; нет живой
//   копии контакта — PENDING_LINK (блокирующая), организации — PENDING_LINK (не блокирующая);
//   лид без персоны — NO_CONTACT (заглушки, как у сделки, у лида нет). Вторая открытая сделка
//   контакта в воронке — OPEN_DEAL_CONFLICT у лида: лид не вытесняет сделку, он ждёт, пока
//   соперница закроется; в первичной загрузке — и когда сама открытая сделка архива в CRM не
//   записана (`openDeals`). deals.ts сделку-лид тоже не вытесняет (у неё нет ссылки `deal`): у
//   сделки Pipedrive тогда OPEN_DEAL_CONFLICT. Проблемы — без названий, ключ — id лида.
// - Версия — `update_time` лида в `deal.updated_at` (UPDATE в транзакции синхронизации: триггер
//   deal_touch её не сдвигает). pipedrive_apply_source_times (0059) принимает только записи со
//   ссылкой `deal`, поэтому `created_at` сделки-лида — время записи, а `add_time` лида — в
//   `pipedrive_unmapped` (standard_fields).
// - Без событий CRM, журнала и guardedWrite, как сделки (deals.ts).

/** Метка сделки из лида (решение владельца по В2). */
export const LEAD_LABEL_NAME = 'Лід з Pipedrive'
/** Цвет метки при её заведении (DEAL_LABEL_COLORS, @alpi/shared). */
const LEAD_LABEL_COLOR = 'blue'

/** Сущность лида в проблемах и `pipedrive_unmapped` (тип ссылки — тоже `lead`). */
const ENTITY = 'lead'

/** Проблемы лида в проекте: закрываются, когда лид записан или ушёл в корзину. */
const LEAD_ISSUE_CODES = [OPEN_DEAL_CONFLICT, UNKNOWN_CURRENCY, NO_CONTACT, PENDING_LINK] as const

/** id лида Pipedrive — uuid. */
const leadIdSchema = z.string().regex(/^[0-9A-Za-z-]{1,100}$/)

// Лид Pipedrive v1: только нужные поля (id пользователя, персоны, организации 0 и null — «нет»).
const leadSchema = z.object({
  id: leadIdSchema,
  title: z.string().nullish(),
  owner_id: optionalIdSchema,
  creator_id: optionalIdSchema,
  person_id: optionalIdSchema,
  organization_id: optionalIdSchema,
  value: z.object({ amount: z.number().nullish(), currency: z.string().nullish() }).nullish(),
  expected_close_date: z.string().nullish(),
  is_archived: z.boolean().nullish(),
  is_deleted: z.boolean().nullish(),
  add_time: timeSchema,
  update_time: timeSchema,
})

/** Стандартные поля лида, которым нет места в сделке CRM: в `pipedrive_unmapped`, если не пусты. */
const UNMAPPED_LEAD_FIELDS = [
  'label_ids',
  'source_name',
  'origin',
  'origin_id',
  'channel',
  'channel_id',
] as const

/** Лид Pipedrive в виде сделки CRM. */
export interface PdLead {
  pipedriveId: string
  title: string
  /** В архиве Pipedrive: в CRM не пишется. */
  archived: boolean
  /** Удалён в Pipedrive (`is_deleted` — у записи вебхука или сверки). */
  deleted: boolean
  amount: number
  /** Валюта суммы; у лида без суммы — DEFAULT_CURRENCY. */
  currency: string
  ownerPipedriveId: number | null
  creatorPipedriveId: number | null
  personPipedriveId: number | null
  organizationPipedriveId: number | null
  /** `YYYY-MM-DD`. */
  expectedCloseDate: string | null
  updatedAt: Date
  /** Стандартные поля, которые не легли в CRM. */
  unmapped: Record<string, unknown>
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.length === 0)

/** Лид Pipedrive v1 в вид сделки CRM. */
export function toLead(raw: unknown): PdLead {
  const pd = parse(leadSchema, ENTITY, raw)
  const updatedAt = pdTime(pd.update_time) ?? pdTime(pd.add_time)
  if (!updatedAt) throw new Error(`Pipedrive ${ENTITY} ${pd.id}: нет update_time`)

  const unmapped: Record<string, unknown> = {}
  const record = raw as Record<string, unknown>
  for (const key of UNMAPPED_LEAD_FIELDS) if (!isEmpty(record[key])) unmapped[key] = record[key]
  // Время создания сделке-лиду не записать (см. шапку) — оно остаётся здесь.
  if (pd.add_time) unmapped.add_time = pd.add_time

  const rawTitle = (pd.title ?? '').trim()
  let title = rawTitle === '' ? `Pipedrive ${pd.id}` : rawTitle
  if (title.length > MAX_TITLE_LENGTH) {
    unmapped.title = pd.title
    title = title.slice(0, MAX_TITLE_LENGTH).trimEnd()
  }

  let amount = Math.round((pd.value?.amount ?? 0) * 100) / 100
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_AMOUNT) {
    unmapped.value = pd.value
    amount = 0
  }

  const expectedCloseDate = calendarDate(pd.expected_close_date)
  if (pd.expected_close_date && expectedCloseDate === null) {
    unmapped.expected_close_date = pd.expected_close_date
  }

  return {
    pipedriveId: pd.id,
    title,
    archived: pd.is_archived === true,
    deleted: pd.is_deleted === true,
    amount,
    currency: pd.value?.currency?.trim() || DEFAULT_CURRENCY,
    ownerPipedriveId: pd.owner_id,
    creatorPipedriveId: pd.creator_id,
    personPipedriveId: pd.person_id,
    organizationPipedriveId: pd.organization_id,
    expectedCloseDate,
    updatedAt,
    unmapped,
  }
}

/**
 * Пользовательские поля лида в виде `custom_fields` записи v2 (поля лида — поля сделок). Лид v1
 * несёт их ключами-хэшами верхнего уровня; сумма — ещё `<ключ>_currency`, интервал дат —
 * `<ключ>_until`. Уже вложенный `custom_fields` берётся как есть.
 */
export function leadCustomFields(
  raw: unknown,
  fields: ReadonlyMap<string, PdField>,
): Record<string, unknown> {
  if (!isObject(raw)) return {}
  if (isObject(raw.custom_fields)) return raw.custom_fields
  const out: Record<string, unknown> = {}
  for (const [key, field] of fields) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    if (field.type === 'monetary' && !isObject(value)) {
      out[key] = isEmpty(value) ? value : { value, currency: raw[`${key}_currency`] }
    } else if (field.type === 'daterange' && !isObject(value)) {
      out[key] = isEmpty(value) ? value : { value, until: raw[`${key}_until`] }
    } else {
      out[key] = value
    }
  }
  return out
}

/** Активные лиды (`/v1/leads`); `query` — отбор (например, `updated_since` опроса, тикет 16). */
export function fetchLeads(client: Pick<PipedriveSyncClient, 'getAll'>, query?: Query) {
  return client.getAll('/v1/leads', query)
}

/** Архивные лиды (`/v1/leads/archived`, без `updated_since`): только в архив JSON. */
export function fetchArchivedLeads(client: Pick<PipedriveSyncClient, 'getAll'>) {
  return client.getAll('/v1/leads/archived')
}

/** Пользователи и поля, которые нужны записи лидов. */
export interface LeadSyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts). */
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сделок (fields.ts): ключ → поле. */
  fields: ReadonlyMap<string, PdField>
  /** Проект лидов; не задан — проект по умолчанию (defaultProjectId). */
  projectId?: string
  /** Первичная загрузка: персона Pipedrive → воронки её открытых сделок архива (openDealsOf). */
  openDeals?: ReadonlyMap<number, ReadonlySet<number>>
}

/**
 * Что стало со сделкой-лидом: `created`, `updated`; `unchanged` — версия не новее; `trashed` —
 * в корзину (лид в архиве или удалён); `skipped` — в архиве или удалён, копии нет; `blocked` —
 * проблема, сделка не тронута.
 */
export type LeadOutcome = 'created' | 'updated' | 'unchanged' | 'trashed' | 'skipped' | 'blocked'

export interface LeadWrite {
  projectId: string
  /** id сделки CRM; null — сделки нет. */
  id: string | null
  outcome: LeadOutcome
}

const leadKey = (projectId: string, pipedriveId: string, code: string) => ({
  entity: ENTITY,
  pipedriveId,
  projectId,
  code,
})

/** Сделка-лид проекта транзакции по ссылке `lead`, под блокировкой; нет — null. */
async function leadRow(trx: Transaction<Database>, pipedriveId: string) {
  const id = await findLinked(trx, 'lead', pipedriveId)
  if (id === null) return null
  const row = await trx
    .selectFrom('deal')
    .select(['id', 'updated_at', 'deleted_at', 'pipeline_id', 'organization_id'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

/**
 * Первый этап основной воронки проекта транзакции: среди воронок из Pipedrive (ссылка
 * `pipeline`), не архивных и не допродажных — первая по порядку Pipedrive (`order_nr` →
 * `position`), в ней — первый живой этап. Нет — null (справочники ещё не записаны).
 */
export async function mainStage(
  trx: Transaction<Database>,
): Promise<{ pipelineId: string; stageId: string } | null> {
  const pipelines = [...(await linkedIds(trx, 'pipeline')).values()]
  if (pipelines.length === 0) return null
  const row = await trx
    .selectFrom('pipeline as p')
    .innerJoin('stage as s', 's.pipeline_id', 'p.id')
    .select(['p.id as pipelineId', 's.id as stageId'])
    .where('p.id', 'in', pipelines)
    .where('p.archived_at', 'is', null)
    .where('p.is_upsell', '=', false)
    .where('s.deleted_at', 'is', null)
    .orderBy('p.position')
    .orderBy('p.id')
    .orderBy('s.position')
    .orderBy('s.id')
    .executeTakeFirst()
  return row ?? null
}

/** Первый (самый ранний) действующий администратор проекта транзакции; нет — null. */
export async function firstAdmin(trx: Transaction<Database>): Promise<string | null> {
  const row = await trx
    .selectFrom('project_member as m')
    .innerJoin('role as r', 'r.id', 'm.role_id')
    .select('m.user_id')
    .where('r.is_admin', '=', true)
    .where('m.disabled_at', 'is', null)
    .orderBy('m.created_at')
    .orderBy('m.id')
    .executeTakeFirst()
  return row?.user_id ?? null
}

/**
 * Метка LEAD_LABEL_NAME на сделке `dealId` (модель crm-pipedrive-look/41): метки нет в
 * справочнике проекта — заводится последней. Автор связи (обязателен) — ответственный сделки,
 * без него — первый администратор проекта (как у меток, тикет 24); нет ни того, ни другого —
 * метка не ставится.
 */
async function attachLeadLabel(
  trx: Transaction<Database>,
  projectId: string,
  dealId: string,
  ownerId: string | null,
): Promise<void> {
  const existing = await trx
    .selectFrom('deal_label')
    .select('id')
    .where(sql<string>`lower(name)`, '=', LEAD_LABEL_NAME.toLowerCase())
    .executeTakeFirst()
  const label =
    existing ??
    (await trx
      .insertInto('deal_label')
      .values({
        project_id: projectId,
        name: LEAD_LABEL_NAME,
        color: LEAD_LABEL_COLOR,
        position: sql<number>`(select coalesce(max(position), 0) + 1 from deal_label)`,
        created_by: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow())
  const author = ownerId ?? (await firstAdmin(trx))
  if (author === null) return
  await trx
    .insertInto('deal_label_link')
    .values({ project_id: projectId, deal_id: dealId, label_id: label.id, created_by: author })
    .onConflict((oc) => oc.columns(['deal_id', 'label_id']).doNothing())
    .execute()
}

/** Есть ли у персоны в архиве открытая сделка воронки `pipelineId` (записана она или нет). */
async function archiveRival(
  trx: Transaction<Database>,
  ctx: LeadSyncContext,
  personPipedriveId: number | null,
  pipelineId: string,
): Promise<boolean> {
  for (const pipeline of ctx.openDeals?.get(personPipedriveId ?? 0) ?? []) {
    if ((await findLinked(trx, 'pipeline', pipeline)) === pipelineId) return true
  }
  return false
}

/** Закрывает открытые проблемы лида (LEAD_ISSUE_CODES) в проекте транзакции. */
async function resolveLeadIssues(trx: Transaction<Database>, pipedriveId: string) {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', pipedriveId)
    .where('code', 'in', [...LEAD_ISSUE_CODES])
    .where('resolved_at', 'is', null)
    .execute()
}

/**
 * Лид `pd` в проекте `projectId` (транзакция `withSyncProject`). Проверки — до первой записи:
 * заблокированный лид ничего не меняет (и участие ответственному не заводит). Активный лид той же
 * версии возвращает копию из корзины (тикет 16, ревью круга 1): лид, которого есть в списке, не
 * остаётся в корзине — сверка кладёт лид в корзину по отсутствию в списках, без перечитывания по
 * id, и вернувшийся в список лид той же версии иначе остался бы там. Более старая версия копию
 * из корзины не возвращает.
 */
async function writeLead(
  trx: Transaction<Database>,
  ctx: LeadSyncContext,
  projectId: string,
  pd: PdLead,
  raw: unknown,
  issues: PendingIssues,
): Promise<Omit<LeadWrite, 'projectId'>> {
  const key = (code: string) => leadKey(projectId, pd.pipedriveId, code)
  const row = await leadRow(trx, pd.pipedriveId)
  const comeBack = row?.deleted_at != null && sameTime(pd.updatedAt, row.updated_at)
  if (row && !isNewer(pd.updatedAt, row.updated_at) && !comeBack) {
    // Та же версия, а организации в проекте раньше не было (PENDING_LINK) — досвязать, как у
    // сделки: только живой копии и только той же версией.
    if (
      row.deleted_at === null &&
      sameTime(pd.updatedAt, row.updated_at) &&
      row.organization_id === null &&
      pd.organizationPipedriveId !== null
    ) {
      const organizationId = await linkedParty(trx, 'organization', pd.organizationPipedriveId)
      if (organizationId !== null) {
        await trx
          .updateTable('deal')
          .set({ organization_id: organizationId })
          .where('id', '=', row.id)
          .execute()
        issues.resolve.push(key(PENDING_LINK))
      }
    }
    if (row.deleted_at === null && sameTime(pd.updatedAt, row.updated_at)) {
      await fillCustomValues(
        trx,
        {
          projectId,
          id: row.id,
          entity: 'deal',
          unmappedAs: { entityType: 'lead', id: pd.pipedriveId },
        },
        { custom_fields: leadCustomFields(raw, ctx.fields) },
        ctx.fields,
        issues,
      )
    }
    return { id: row.id, outcome: 'unchanged' }
  }

  let blocked = false
  const verdict = (code: string, ok: boolean) => {
    if (ok) issues.resolve.push(key(code))
    else {
      issues.raise.push({ ...key(code), blocking: true })
      blocked = true
    }
  }
  verdict(UNKNOWN_CURRENCY, (DEAL_CURRENCIES as readonly string[]).includes(pd.currency))

  // PENDING_LINK — одна на все связи: блокирующая без этапа или контакта, иначе (организация)
  // — нет. Воронку записанной сделки-лида синхронизация не меняет.
  const target = row ? { pipelineId: row.pipeline_id, stageId: null } : await mainStage(trx)
  let pendingBlocking = target === null
  let contactId: string | null = null
  if (pd.personPipedriveId === null) {
    verdict(NO_CONTACT, false)
  } else {
    issues.resolve.push(key(NO_CONTACT))
    contactId = await linkedParty(trx, 'contact', pd.personPipedriveId)
    if (contactId === null) pendingBlocking = true
  }
  let organizationId: string | null = null
  let pending = false
  if (pd.organizationPipedriveId !== null) {
    organizationId = await linkedParty(trx, 'organization', pd.organizationPipedriveId)
    if (organizationId === null) pending = true
  }
  if (pendingBlocking || pending) {
    issues.raise.push({ ...key(PENDING_LINK), blocking: pendingBlocking })
    if (pendingBlocking) blocked = true
  } else {
    issues.resolve.push(key(PENDING_LINK))
  }

  // Другая открытая сделка контакта в воронке (deal_one_open_per_contact): лид её не вытесняет.
  // OPEN_DEAL_CONFLICT закрывает только состоявшаяся запись.
  if (target !== null && contactId !== null) {
    const rival =
      (await openRival(trx, target.pipelineId, contactId, row?.id ?? null)) !== null ||
      (await archiveRival(trx, ctx, pd.personPipedriveId, target.pipelineId))
    if (rival) {
      issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
      blocked = true
    }
  }

  if (blocked || target === null || contactId === null) {
    return { id: row?.id ?? null, outcome: 'blocked' }
  }
  const owner = await ensureOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return { id: row?.id ?? null, outcome: 'blocked' }

  const mapped = await mapCustomValues(
    trx,
    'deal',
    { custom_fields: leadCustomFields(raw, ctx.fields) },
    ctx.fields,
    { entityType: 'lead', id: pd.pipedriveId },
  )
  issues.raise.push(...unmappedFieldIssues(projectId, 'deal', mapped.unmappedFields))

  const values = {
    title: pd.title,
    status: 'open' as const,
    lost_reason_id: null,
    amount: pd.amount,
    currency: pd.currency,
    owner_id: owner.ownerId,
    primary_contact_id: contactId,
    organization_id: organizationId,
    won_at: null,
    lost_at: null,
    expected_close_date: pd.expectedCloseDate,
    custom: JSON.stringify(mapped.custom),
  }

  let id: string
  if (row) {
    id = row.id
    await trx
      .updateTable('deal')
      .set({
        ...values,
        archived_at: null,
        deleted_at: null,
        deleted_by: null,
        updated_at: pd.updatedAt,
      })
      .where('id', '=', id)
      .execute()
  } else {
    // target без строки — из mainStage: этап есть.
    const stageId = target.stageId as string
    const inserted = await trx
      .insertInto('deal')
      .values({
        project_id: projectId,
        pipeline_id: target.pipelineId,
        stage_id: stageId,
        ...values,
        created_by: pd.creatorPipedriveId
          ? (ctx.users.get(pd.creatorPipedriveId)?.userId ?? null)
          : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины сделку — переводится.
    await relink(trx, 'lead', id, pd.pipedriveId)
    await trx.updateTable('deal').set({ updated_at: pd.updatedAt }).where('id', '=', id).execute()
  }
  await attachLeadLabel(trx, projectId, id, owner.ownerId)
  await writeUnmappedSection(trx, ENTITY, pd.pipedriveId, STANDARD_FIELDS_KEY, pd.unmapped)
  issues.resolve.push(key(OPEN_DEAL_CONFLICT))
  return { id, outcome: row ? 'updated' : 'created' }
}

/**
 * Лид ушёл из CRM в проекте `projectId` — своя транзакция: копия в корзину (если она не новее
 * версии `updatedAt`), её `updated_at` = `updatedAt` — более старая живая версия её не вернёт;
 * проблемы лида закрываются и без копии. Копия новее — не трогается, проблемы остаются.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: string,
  updatedAt: Date | null,
): Promise<LeadWrite> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await leadRow(trx, pipedriveId)
    if (row && updatedAt !== null && isNewer(row.updated_at, updatedAt)) {
      return { projectId, id: row.id, outcome: 'unchanged' }
    }
    let outcome: LeadOutcome = 'skipped'
    if (row) {
      outcome = (await trashRow(trx, 'deal', row.id)) ? 'trashed' : 'unchanged'
      if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
        await trx
          .updateTable('deal')
          .set({ updated_at: updatedAt })
          .where('id', '=', row.id)
          .execute()
      }
    }
    await resolveLeadIssues(trx, pipedriveId)
    return { projectId, id: row?.id ?? null, outcome }
  })
}

/**
 * Пишет лид Pipedrive `raw` (запись `/v1/leads` или `/v1/leads/archived`) в проект лидов — своя
 * транзакция `withSyncProject` вместе с проблемами. Архивный или удалённый — копия в корзину.
 * Контакты, организации и сделки пишутся раньше лидов (entities.ts, порядок зависимостей).
 */
export async function upsertLead(ctx: LeadSyncContext, raw: unknown): Promise<LeadWrite[]> {
  const pd = toLead(raw)
  const projectId = ctx.projectId ?? (await defaultProjectId(ctx.db))
  if (pd.archived || pd.deleted) {
    return [await retireIn(ctx.db, projectId, pd.pipedriveId, pd.updatedAt)]
  }
  const issues = newIssues()
  const write = await withSyncProject(ctx.db, projectId, (trx) =>
    withIssues(trx, issues, () => writeLead(trx, ctx, projectId, pd, raw, issues)),
  )
  return [{ projectId, ...write }]
}

/**
 * Лид удалён в Pipedrive — в том числе превращён в сделку (тикет 16: вебхук или ночная сверка,
 * когда лида нет ни в `/v1/leads`, ни в `/v1/leads/archived`): копии во всех проектах — в
 * корзину, ссылка остаётся (вернувшийся лид восстановит ту же сделку), проблемы лида
 * закрываются. Не стирает: сделку сотрёт очистка корзины. `updatedAt` — время удаления в
 * Pipedrive: копия новее его не трогается. Сделку, в которую превратили лид, пишет deals.ts;
 * если её запись раньше упёрлась в сделку-лид (OPEN_DEAL_CONFLICT), её повтор после этой функции
 * проходит. Возвращает проекты, где копия ушла в корзину. `projects` — только эти проекты
 * (сверка — проекты зеркала).
 */
export async function trashLinked(
  db: Kysely<Database>,
  pipedriveId: string,
  updatedAt: Date | null = null,
  projects?: ReadonlySet<string>,
): Promise<string[]> {
  const id = parse(leadIdSchema, ENTITY, pipedriveId)
  const trashed: string[] = []
  for (const projectId of await projectIds(db, projects)) {
    const retired = await retireIn(db, projectId, id, updatedAt)
    if (retired.outcome === 'trashed') trashed.push(projectId)
  }
  return trashed
}
