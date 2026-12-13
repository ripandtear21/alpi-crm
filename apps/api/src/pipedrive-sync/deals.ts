import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { DEAL_CURRENCIES, type DealStatus, MAX_AMOUNT, MAX_TITLE_LENGTH } from '../deals/store.ts'
import type { PipedriveSyncClient, Query } from '../pipedrive-filters/client.ts'
import { PENDING_LINK, pdTime, STANDARD_FIELDS_KEY } from './contacts.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { lostReasonId } from './dictionaries.ts'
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
import { findRoute } from './routes.ts'
import { ensureMember, type SyncedUser } from './users.ts'

// Сделки из Pipedrive (тикет crm-pipedrive-sync/11; spec.md, «Запись» и «Конфликты»; ADR 0001,
// 0008).
//
// - Сделка — в проекте маршрута своей воронки (routes.ts); проект выбирает этот модуль, а не
//   вызывающий. Воронка без маршрута — NO_ROUTE (проблема аккаунта), сделка не пишется.
// - Ответственный — участник проекта сделки (ensureMember): здесь участие заводить можно, это
//   проект её воронки. Ответственного нельзя сопоставить — UNKNOWN_USER, сделка не пишется и
//   прежняя версия (с прежним ответственным) остаётся.
// - Контакт и организация — их копии в проекте сделки по ссылкам (тикет 09). Копии контакта
//   нет — PENDING_LINK (блокирующая), организации нет — сделка без неё и PENDING_LINK (не
//   блокирующая); следующий проход досвязывает.
// - Правила CRM (spec.md, «Конфликты») — проблемы: запись не пишется и не меняется частично,
//   прежняя версия в CRM остаётся. Валюта вне DEAL_CURRENCIES — UNKNOWN_CURRENCY (В13). Сделка
//   без контакта — контакт-заглушка или NO_CONTACT (В11, NO_CONTACT_MODE). Вторая открытая
//   сделка контакта в воронке (индекс deal_one_open_per_contact) — OPEN_DEAL_CONFLICT (В12):
//   в CRM открыта последняя изменённая, остальные — в архиве CRM с блокирующей проблемой.
//   Проблема снимается, когда следующая запись сделки прошла.
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` сделки.
//   Время (`created_at`, `updated_at`, `stage_changed_at`) — из Pipedrive (applySourceTimes);
//   вход в этап (deal_stage_entry) получает время Pipedrive: при вставке его ставит
//   applySourceTimes, при смене этапа `stage_id` и `stage_changed_at` пишутся одним UPDATE.
// - Сделку перенесли в воронку другого проекта — в новом проекте создаётся (своя ссылка), в
//   старом уходит в корзину, когда новая записана. Версия старше копии в другом проекте ничего
//   не пишет.
// - Запись идёт мимо HTTP и сервиса сделок: без событий CRM (`webhook_event`), без журнала
//   (`change_log`, историю переносит тикет 19), без требований этапа (stage-requirements.ts) и
//   guardedWrite.
// - Проблемы поднимаются после транзакции записи, своими транзакциями (links.ts): без названий и
//   имён — только id и код.

/**
 * Сделка Pipedrive без контакта (В11): `stub` — контакт-заглушка NO_CONTACT_STUB_NAME, своя у
 * каждой сделки (иначе открытые сделки без контакта в воронке столкнулись бы на
 * deal_one_open_per_contact); `issue` — блокирующая проблема NO_CONTACT, сделка не пишется.
 */
export type NoContactMode = 'stub' | 'issue'

/**
 * В11, решение владельца 2026-12-04 (вариант а): заглушка, если пробный прогон покажет немного
 * таких сделок; много — `issue` и новый тикет до первичной загрузки.
 */
export const NO_CONTACT_MODE: NoContactMode = 'stub'

/** Имя контакта-заглушки (В11). */
export const NO_CONTACT_STUB_NAME = 'з Pipedrive без контакту'

/** Проблемы сделки (spec.md, «Модель данных»). */
export const OPEN_DEAL_CONFLICT = 'OPEN_DEAL_CONFLICT'
export const UNKNOWN_CURRENCY = 'UNKNOWN_CURRENCY'
export const NO_ROUTE = 'NO_ROUTE'
export const NO_CONTACT = 'NO_CONTACT'

/** Проблемы сделки в проекте: закрываются, когда сделка записана, удалена или слита. */
const DEAL_ISSUE_CODES = [OPEN_DEAL_CONFLICT, UNKNOWN_CURRENCY, NO_CONTACT, PENDING_LINK] as const

/** Сущность Pipedrive в проблемах и `pipedrive_unmapped`. */
const ENTITY = 'deal'

// Сделка Pipedrive v2 (`/api/v2/deals`, `/api/v2/deals/archived`): только нужные поля.
const pipedriveId = z.number().int().positive()
/** id пользователя, персоны, организации: 0 и null у Pipedrive — «нет». */
const optionalId = z.number().int().nonnegative().nullish()
const time = z.string().nullish()

const dealSchema = z.object({
  id: pipedriveId,
  title: z.string().nullish(),
  owner_id: optionalId,
  creator_user_id: optionalId,
  person_id: optionalId,
  org_id: optionalId,
  pipeline_id: pipedriveId,
  stage_id: pipedriveId,
  value: z.number().nullish(),
  currency: z.string().nullish(),
  status: z.enum(['open', 'won', 'lost', 'deleted']),
  is_deleted: z.boolean().nullish(),
  is_archived: z.boolean().nullish(),
  archive_time: time,
  add_time: time,
  update_time: time,
  stage_change_time: time,
  won_time: time,
  lost_time: time,
  close_time: time,
  expected_close_date: z.string().nullish(),
  lost_reason: z.string().nullish(),
})

/** Сделка Pipedrive в виде CRM. */
export interface PdDeal {
  pipedriveId: number
  title: string
  pipelinePipedriveId: number
  stagePipedriveId: number
  status: DealStatus
  /** Удалена в Pipedrive (`is_deleted` или `status = deleted`). */
  deleted: boolean
  /** В архиве Pipedrive — время архивации; null — не в архиве. */
  archivedAt: Date | null
  amount: number
  /** Как в Pipedrive; не из DEAL_CURRENCIES — UNKNOWN_CURRENCY. */
  currency: string | null
  ownerPipedriveId: number | null
  creatorPipedriveId: number | null
  personPipedriveId: number | null
  organizationPipedriveId: number | null
  wonAt: Date | null
  lostAt: Date | null
  /** Текст причины проигрыша Pipedrive (ссылка `lost_reason`, тикет 07). */
  lostReason: string | null
  /** `YYYY-MM-DD`. */
  expectedCloseDate: string | null
  createdAt: Date
  updatedAt: Date
  stageChangedAt: Date
  /** Стандартные поля, которые не легли в CRM: в `pipedrive_unmapped`. */
  unmapped: Record<string, unknown>
}

/** Разбирает сделку Pipedrive; не той формы — ошибка с путём, без данных. */
function parse(raw: unknown) {
  const parsed = dealSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Pipedrive deal: запись не той формы (${parsed.error.issues[0]?.path.join('.')})`,
    )
  }
  return parsed.data
}

const idOrNull = (id: number | null | undefined) => (id ? id : null)

/** Дата `YYYY-MM-DD`, которая существует; иначе null. */
function calendarDate(value: string | null | undefined): string | null {
  const date = (value ?? '').trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null
}

/** Сделка Pipedrive v2 в вид CRM. */
export function toDeal(raw: unknown): PdDeal {
  const pd = parse(raw)
  const unmapped: Record<string, unknown> = {}
  const updatedAt = pdTime(pd.update_time) ?? pdTime(pd.add_time)
  if (!updatedAt) throw new Error(`Pipedrive deal ${pd.id}: нет update_time`)
  const createdAt = pdTime(pd.add_time) ?? updatedAt

  const rawTitle = (pd.title ?? '').trim()
  let title = rawTitle === '' ? `Pipedrive ${pd.id}` : rawTitle
  if (title.length > MAX_TITLE_LENGTH) {
    unmapped.title = pd.title
    title = title.slice(0, MAX_TITLE_LENGTH).trimEnd()
  }

  let amount = Math.round((pd.value ?? 0) * 100) / 100
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_AMOUNT) {
    unmapped.value = pd.value
    amount = 0
  }

  const expectedCloseDate = calendarDate(pd.expected_close_date)
  if (pd.expected_close_date && expectedCloseDate === null) {
    unmapped.expected_close_date = pd.expected_close_date
  }

  const deleted = pd.is_deleted === true || pd.status === 'deleted'
  const status: DealStatus = pd.status === 'deleted' ? 'open' : pd.status
  // Выигрыш и проигрыш без своего времени — время закрытия, затем изменения: у выигранной и
  // проигранной сделки CRM время обязательно (deal_won_at, deal_lost_at).
  const closedAt = pdTime(pd.close_time) ?? updatedAt
  return {
    pipedriveId: pd.id,
    title,
    pipelinePipedriveId: pd.pipeline_id,
    stagePipedriveId: pd.stage_id,
    status,
    deleted,
    archivedAt: pd.is_archived ? (pdTime(pd.archive_time) ?? updatedAt) : null,
    amount,
    currency: pd.currency?.trim() || null,
    ownerPipedriveId: idOrNull(pd.owner_id),
    creatorPipedriveId: idOrNull(pd.creator_user_id),
    personPipedriveId: idOrNull(pd.person_id),
    organizationPipedriveId: idOrNull(pd.org_id),
    wonAt: status === 'won' ? (pdTime(pd.won_time) ?? closedAt) : null,
    lostAt: status === 'lost' ? (pdTime(pd.lost_time) ?? closedAt) : null,
    lostReason: pd.lost_reason ?? null,
    expectedCloseDate,
    createdAt,
    updatedAt,
    stageChangedAt: pdTime(pd.stage_change_time) ?? createdAt,
    unmapped,
  }
}

/**
 * Сделки Pipedrive: `/api/v2/deals` и архивные `/api/v2/deals/archived` по курсору. `query` —
 * отбор обоих списков (например, `updated_since` опроса, тикет 16).
 */
export async function fetchDeals(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  query?: Query,
): Promise<unknown[]> {
  const items: unknown[] = []
  for (const path of ['/api/v2/deals', '/api/v2/deals/archived']) {
    for await (const page of client.getAllCursor(path, query)) items.push(...page)
  }
  return items
}

/** Пользователи и поля, которые нужны записи сделок. */
export interface DealSyncContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сделок (`fetchPdFields`, fields.ts): ключ → поле. */
  fields: ReadonlyMap<string, PdField>
  /** Сделка без контакта (В11); не задано — NO_CONTACT_MODE. */
  noContact?: NoContactMode
}

/**
 * Что стало со сделкой в проекте: `created`, `updated`; `unchanged` — версия не новее;
 * `trashed` — в корзине (удалена в Pipedrive или перенесена в воронку другого проекта);
 * `skipped` — удалена в Pipedrive, копии нет; `unlinked` — удалён перенесённый в копию id
 * (объединение), снята только его ссылка; `blocked` — проблема, сделка не тронута.
 */
export type DealOutcome =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'trashed'
  | 'skipped'
  | 'unlinked'
  | 'blocked'

export interface DealWrite {
  /** Проект; null — проект не определён (NO_ROUTE). */
  projectId: string | null
  /** id сделки CRM; null — сделки нет. */
  id: string | null
  outcome: DealOutcome
}

/**
 * Итог записи в проекте маршрута. `current` — там живая копия этой версии или новее: копии в
 * других проектах можно класть в корзину (перенос), в том числе повтором той же версии.
 */
type RouteWrite = Omit<DealWrite, 'projectId'> & { current: boolean }

/** Проблемы прохода записи: открыть и закрыть после транзакции. */
interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
  unmappedFields: string[]
}

const newIssues = (): PendingIssues => ({ raise: [], resolve: [], unmappedFields: [] })

const dealKey = (projectId: string | null, pipedriveId: number | string, code: string) => ({
  entity: ENTITY,
  pipedriveId,
  projectId,
  code,
})

async function flushIssues(
  db: Kysely<Database>,
  projectId: string,
  issues: PendingIssues,
): Promise<void> {
  for (const key of issues.resolve) await resolveIssue(db, key)
  for (const issue of issues.raise) await raiseIssue(db, issue)
  await raiseUnmappedFields(db, projectId, 'deal', issues.unmappedFields)
}

const isNewer = (pd: Date, stored: Date | string) => pd.getTime() > new Date(stored).getTime()
const sameTime = (pd: Date, stored: Date | string) => pd.getTime() === new Date(stored).getTime()

/** Сделка проекта транзакции по ссылке (запись могла уйти из базы очисткой корзины). */
async function dealRow(trx: Transaction<Database>, pipedriveId: number) {
  const id = await findLinked(trx, 'deal', pipedriveId)
  if (id === null) return null
  const row = await trx
    .selectFrom('deal')
    .select([
      'id',
      'updated_at',
      'deleted_at',
      'archived_at',
      'primary_contact_id',
      'organization_id',
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

type DealRow = NonNullable<Awaited<ReturnType<typeof dealRow>>>

/**
 * id всех проектов по порядку. Копии и проблемы сделки ищутся в каждом: ссылки и проблемы под
 * RLS, поэтому каждый проект читается в своей транзакции.
 */
async function projectIds(db: Kysely<Database>): Promise<string[]> {
  // shortcut: проекты, ссылки и проблемы читаются на каждую сделку (по транзакции на проект),
  // when первичная загрузка (тикет 15) упрётся во время — читать ссылки один раз на проход.
  const rows = await db.selectFrom('project').select('id').orderBy('id').execute()
  return rows.map((r) => r.id)
}

/**
 * Закрывает открытые проблемы сделки (DEAL_ISSUE_CODES) в проекте транзакции; с
 * `onlyNonBlocking` — только не блокирующие.
 */
async function resolveDealIssues(
  trx: Transaction<Database>,
  pipedriveId: number | string,
  onlyNonBlocking = false,
) {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', [...DEAL_ISSUE_CODES])
    .where('resolved_at', 'is', null)
    .$if(onlyNonBlocking, (qb) => qb.where('blocking', '=', false))
    .execute()
}

/** Есть ли открытые проблемы сделки (DEAL_ISSUE_CODES) в проекте транзакции. */
async function hasDealIssues(trx: Transaction<Database>, pipedriveId: number): Promise<boolean> {
  const row = await trx
    .selectFrom('pipedrive_issue')
    .select('id')
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', [...DEAL_ISSUE_CODES])
    .where('resolved_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

/** Сделка — в корзину (без автора: удалила синхронизация). Уже в корзине — без изменений. */
async function trashRow(trx: Transaction<Database>, id: string): Promise<boolean> {
  const result = await trx
    .updateTable('deal')
    .set({ deleted_at: sql`now()`, deleted_by: null })
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return Number(result.numUpdatedRows) > 0
}

/**
 * Удалён id Pipedrive, который не основной у копии (перенесённый: проигравший при объединении),
 * — снимается только его ссылка, копию держит основной id (как unlinkMerged в contacts.ts:
 * основной — тот, чей номер показывает карточка, `pipedriveIds`). Возвращает, снята ли ссылка.
 */
async function unlinkMerged(
  trx: Transaction<Database>,
  id: string,
  pipedriveId: number,
): Promise<boolean> {
  const primary = (await pipedriveIds(trx, 'deal', [id])).get(id)
  if (primary === undefined || primary === pipedriveId) return false
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', 'deal')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', String(pipedriveId))
    .execute()
  return true
}

/**
 * Удалён основной id копии: снимаются ссылки перенесённых в неё id. Иначе после восстановления
 * основного id в Pipedrive сверка удаления проигравшего нашла бы ту же копию по старой ссылке.
 */
async function unlinkAbsorbed(trx: Transaction<Database>, id: string, pipedriveId: number) {
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', 'deal')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', id)
    .where('external_id', '<>', String(pipedriveId))
    .execute()
}

/**
 * Копия сделки уходит из проекта транзакции: удалена в Pipedrive (`deletion`) или перенесена в
 * воронку другого проекта. Не основной id копии — снимается только его ссылка. Копия новее
 * версии `updatedAt` — не трогается. Иначе копия в корзину вместе со своей заглушкой (В11), и
 * её `updated_at` = `updatedAt`: более старая живая версия её из корзины не вернёт. Та же
 * версия кладёт в корзину и копию, которую вернули из корзины мимо синхронизации: повтор
 * переноса доделывает прерванный. При удалении снимаются и ссылки перенесённых в копию id
 * (unlinkAbsorbed); при переносе они остаются. `trashed` — копия ушла в корзину сейчас.
 */
async function retireCopy(
  trx: Transaction<Database>,
  row: DealRow,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<DealOutcome> {
  if (await unlinkMerged(trx, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trashRow(trx, row.id)
  // И когда копию раньше убрал в корзину пользователь CRM: сделки в Pipedrive здесь больше нет.
  await trashStubContact(trx, row.primary_contact_id)
  if (deletion) await unlinkAbsorbed(trx, row.id, pipedriveId)
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'deal', row.id, { updated_at: updatedAt })
  }
  return moved ? 'trashed' : 'unchanged'
}

/**
 * Сделка уходит из проекта `projectId` (retireCopy) — своя транзакция. С `resolve` проблемы
 * сделки там закрываются, и когда копии нет (сделку там так и не записали); не закрываются, если
 * копия новее версии `updatedAt` — сделка там жива, проблемы её. Без `resolve` копия, ушедшая в
 * корзину сейчас (перенос не был доделан), закрывает только не блокирующие проблемы: их оставляет
 * лишь состоявшаяся запись копии, а её версия не новее этой. Блокирующую могла поднять более
 * новая версия, которую не записали.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
  resolve: boolean,
): Promise<Omit<DealWrite, 'projectId'>> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await dealRow(trx, pipedriveId)
    const outcome = row ? await retireCopy(trx, row, pipedriveId, updatedAt, deletion) : 'skipped'
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    if (resolve && !newer) await resolveDealIssues(trx, pipedriveId)
    else if (outcome === 'trashed') await resolveDealIssues(trx, pipedriveId, true)
    return { id: row?.id ?? null, outcome }
  })
}

/**
 * Ответственный сделки — участник проекта сделки (ensureMember: проект её воронки, участие
 * заводить можно). `blocked` — пользователя нельзя сопоставить (UNKNOWN_USER): сделку не
 * писать, прежний ответственный остаётся.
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
  if (member.issue?.code !== 'MEMBER_NOT_DISABLED') {
    issues.resolve.push({ ...key, code: 'MEMBER_NOT_DISABLED' })
  }
  return { ownerId: member.userId, blocked: false }
}

/** Ключ ссылки контакта-заглушки сделки: не число, поэтому не номер Pipedrive в карточке. */
const STUB_KEY_PREFIX = 'no-person:'
export const stubContactKey = (dealPipedriveId: number) => `${STUB_KEY_PREFIX}${dealPipedriveId}`

/** Контакт-заглушка сделки в проекте транзакции (В11): есть — живой, нет — новый. */
async function ensureStubContact(
  trx: Transaction<Database>,
  projectId: string,
  dealPipedriveId: number,
): Promise<string> {
  const key = stubContactKey(dealPipedriveId)
  const linked = await findLinked(trx, 'contact', key)
  if (linked !== null) {
    const restored = await trx
      .updateTable('contact')
      .set({ deleted_at: null, deleted_by: null })
      .where('id', '=', linked)
      .returning('id')
      .executeTakeFirst()
    if (restored) return restored.id
  }
  const inserted = await trx
    .insertInto('contact')
    .values({ project_id: projectId, first_name: NO_CONTACT_STUB_NAME })
    .returning('id')
    .executeTakeFirstOrThrow()
  // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины заглушку — переводится.
  await relink(trx, 'contact', inserted.id, key)
  return inserted.id
}

/**
 * Контакт сделки `contactId` больше ей не нужен (у сделки другой контакт, сделка ушла из
 * проекта): заглушка — в корзину, настоящий контакт не трогается. Заглушка ищется по контакту, а
 * не по id Pipedrive сделки: после объединения копия победителя держит заглушку проигравшей.
 */
async function trashStubContact(trx: Transaction<Database>, contactId: string | null) {
  if (contactId === null) return
  const stub = await trx
    .selectFrom('external_link')
    .select('id')
    .where('entity_type', '=', 'contact')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_id', '=', contactId)
    .where('external_id', 'like', `${STUB_KEY_PREFIX}%`)
    .executeTakeFirst()
  if (!stub) return
  await trx
    .updateTable('contact')
    .set({ deleted_at: sql`now()`, deleted_by: null })
    .where('id', '=', contactId)
    .where('deleted_at', 'is', null)
    .execute()
}

/**
 * Живая запись (контакт или организация) проекта транзакции по ссылке Pipedrive; нет — null.
 * Копия в корзине — тоже null (PENDING_LINK): живая сделка снова показала бы её через охват
 * контактов (contacts/scope.ts), а очистка корзины её бы не стёрла. Вернуть копию из корзины —
 * дело записи контакта или организации (тикет 09).
 */
async function linkedParty(
  trx: Transaction<Database>,
  entity: 'contact' | 'organization',
  pipedriveId: number,
): Promise<string | null> {
  const id = await findLinked(trx, entity, pipedriveId)
  if (id === null) return null
  // Копию могла стереть очистка корзины — ссылка осталась, записи нет.
  const row =
    entity === 'contact'
      ? await trx
          .selectFrom('contact')
          .select('id')
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
      : await trx
          .selectFrom('organization')
          .select('id')
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
  return row?.id ?? null
}

/** Текущий проект транзакции (политика RLS `pipedrive_unmapped` требует того же). */
const currentProject = sql<string>`nullif(current_setting('app.project_id', true), '')::uuid`

/** `pipedrive_unmapped.data[STANDARD_FIELDS_KEY]` сделки: заменяет целиком; пусто — убирает. */
async function writeStandardUnmapped(
  trx: Transaction<Database>,
  pipedriveId: number,
  unmapped: Record<string, unknown>,
): Promise<void> {
  const entityId = String(pipedriveId)
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${STANDARD_FIELDS_KEY}::text`, updated_at: sql`now()` })
      .where('entity_type', '=', ENTITY)
      .where('entity_id', '=', entityId)
      .where(sql<boolean>`data ? ${STANDARD_FIELDS_KEY}::text`)
      .execute()
    return
  }
  await trx
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: currentProject,
      entity_type: ENTITY,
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

/** Есть ли открытая проблема `code` сделки в проекте транзакции. */
async function hasOpenIssue(trx: Transaction<Database>, pipedriveId: number, code: string) {
  const row = await trx
    .selectFrom('pipedrive_issue')
    .select('id')
    .where('entity', '=', ENTITY)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', '=', code)
    .where('resolved_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

/**
 * Сделку в архив CRM убрала синхронизация (OPEN_DEAL_CONFLICT: открыта более поздняя сделка
 * контакта в воронке), а в Pipedrive она открыта и не в архиве. Та же версия Pipedrive такую
 * сделку снова проверяет: соперница могла закрыться.
 */
async function displacedByConflict(trx: Transaction<Database>, row: DealRow, pd: PdDeal) {
  if (row.archived_at === null || row.deleted_at !== null) return false
  if (pd.status !== 'open' || pd.archivedAt !== null || !sameTime(pd.updatedAt, row.updated_at)) {
    return false
  }
  return hasOpenIssue(trx, pd.pipedriveId, OPEN_DEAL_CONFLICT)
}

/**
 * Другая открытая сделка того же контакта в воронке (индекс deal_one_open_per_contact) и её
 * основной id Pipedrive (undefined — сделка не из Pipedrive).
 */
async function openRival(
  trx: Transaction<Database>,
  pipelineId: string,
  contactId: string,
  selfId: string | null,
) {
  let query = trx
    .selectFrom('deal')
    .select(['id', 'updated_at'])
    .where('pipeline_id', '=', pipelineId)
    .where('primary_contact_id', '=', contactId)
    .where('status', '=', 'open')
    .where('archived_at', 'is', null)
    .where('deleted_at', 'is', null)
  if (selfId !== null) query = query.where('id', '<>', selfId)
  const rival = await query.forUpdate().executeTakeFirst()
  if (!rival) return null
  const rivalPipedriveId = (await pipedriveIds(trx, 'deal', [rival.id])).get(rival.id)
  return { ...rival, pipedriveId: rivalPipedriveId }
}

/**
 * Сделка `pd` изменена позже соперницы (В12: в CRM открыта последняя изменённая). Равное время
 * — больший id Pipedrive: порядок прохода итог не меняет. Сделку не из Pipedrive синхронизация
 * не вытесняет.
 */
function laterThan(
  pd: PdDeal,
  rival: { updated_at: Date | string; pipedriveId: number | undefined },
): boolean {
  if (rival.pipedriveId === undefined) return false
  if (sameTime(pd.updatedAt, rival.updated_at)) return pd.pipedriveId > rival.pipedriveId
  return isNewer(pd.updatedAt, rival.updated_at)
}

/** Что запись знает о связях сделки в проекте после проверок. */
interface Resolved {
  pipelineId: string
  stageId: string
  lostReasonId: string | null
  /** id контакта; `stub` — заглушка, заводится при записи. */
  contact: string | 'stub'
  organizationId: string | null
  rival: { id: string; pipedriveId: number } | null
}

/**
 * Проверки сделки в проекте транзакции без изменений в базе: валюта, воронка и этап, причина
 * проигрыша, контакт, организация, вторая открытая сделка. Проблемы — в `issues` (поднимаются
 * не прошедшие, закрываются прошедшие). null — есть блокирующая проблема.
 */
async function check(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdDeal,
  row: DealRow | null,
  noContact: NoContactMode,
  issues: PendingIssues,
): Promise<Resolved | null> {
  const key = (code: string) => dealKey(projectId, pd.pipedriveId, code)
  let blocked = false
  const verdict = (code: string, ok: boolean, blocking = true) => {
    if (ok) issues.resolve.push(key(code))
    else {
      issues.raise.push({ ...key(code), blocking })
      if (blocking) blocked = true
    }
  }

  verdict(UNKNOWN_CURRENCY, (DEAL_CURRENCIES as readonly string[]).includes(pd.currency ?? ''))

  // PENDING_LINK — одна проблема на все связи сделки: блокирующая, если без связи сделку не
  // записать (воронка, этап, причина, контакт), иначе (организация) — нет.
  let pendingBlocking = false
  let pending = false
  const pipelineId = await findLinked(trx, 'pipeline', pd.pipelinePipedriveId)
  const stageLinked = await findLinked(trx, 'stage', pd.stagePipedriveId)
  const stage =
    stageLinked === null
      ? undefined
      : await trx
          .selectFrom('stage')
          .select(['id', 'pipeline_id', 'deleted_at'])
          .where('id', '=', stageLinked)
          .executeTakeFirst()
  // Открытую сделку на удалённый этап база не пустит (deal_stage_live): ждём справочники.
  const stageOk =
    pipelineId !== null &&
    stage !== undefined &&
    stage.pipeline_id === pipelineId &&
    !(stage.deleted_at !== null && pd.status === 'open')
  if (!stageOk) pendingBlocking = true

  let reasonId: string | null = null
  if (pd.status === 'lost') {
    reasonId = await lostReasonId(trx, pd.lostReason)
    if (reasonId === null) pendingBlocking = true
  }

  let contact: string | 'stub' | null = null
  if (pd.personPipedriveId === null) {
    verdict(NO_CONTACT, noContact === 'stub')
    if (noContact === 'stub') contact = 'stub'
  } else {
    issues.resolve.push(key(NO_CONTACT))
    contact = await linkedParty(trx, 'contact', pd.personPipedriveId)
    if (contact === null) pendingBlocking = true
  }

  let organizationId: string | null = null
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

  // Вторая открытая сделка: только у открытой не архивной, когда воронка и контакт известны.
  // У заглушки своя сделка — соперницы нет.
  let rival: Resolved['rival'] = null
  if (pipelineId !== null && contact !== null) {
    const live = pd.status === 'open' && pd.archivedAt === null
    const other =
      live && contact !== 'stub' ? await openRival(trx, pipelineId, contact, row?.id ?? null) : null
    // OPEN_DEAL_CONFLICT закрывает только состоявшаяся запись (writeDeal): закрытая здесь, при
    // блокировке позже вытесненная сделка осталась бы в архиве без проверки (displacedByConflict).
    if (other && !laterThan(pd, other)) {
      verdict(OPEN_DEAL_CONFLICT, false)
    } else if (other?.pipedriveId !== undefined) {
      rival = { id: other.id, pipedriveId: other.pipedriveId }
    }
  }

  if (blocked || pipelineId === null || stage === undefined || contact === null) return null
  return {
    pipelineId,
    stageId: stage.id,
    lostReasonId: reasonId,
    contact,
    organizationId,
    rival,
  }
}

/**
 * Сделка `pd` в проекте её маршрута `projectId` (транзакция `withSyncProject`). Проверки — до
 * первой записи: заблокированная сделка не меняет ни себя, ни других (участие ответственного
 * тоже не заводится).
 */
async function writeDeal(
  trx: Transaction<Database>,
  ctx: DealSyncContext,
  projectId: string,
  pd: PdDeal,
  raw: unknown,
  issues: PendingIssues,
): Promise<RouteWrite> {
  const row = await dealRow(trx, pd.pipedriveId)
  if (row && !isNewer(pd.updatedAt, row.updated_at) && !(await displacedByConflict(trx, row, pd))) {
    const live = row.deleted_at === null
    // Та же версия, но организации в проекте раньше не было (PENDING_LINK) — досвязать. Только
    // живой сделке и только той же версией: в более старой версии организация могла быть другой.
    if (
      live &&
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
        issues.resolve.push(dealKey(projectId, pd.pipedriveId, PENDING_LINK))
      }
    }
    return { id: row.id, outcome: 'unchanged', current: live }
  }

  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  const resolved = await check(trx, projectId, pd, row, ctx.noContact ?? NO_CONTACT_MODE, issues)
  if (resolved === null) return blocked
  const owner = await resolveOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return blocked

  // Сделка изменена позже соперницы: соперница — в архив CRM с блокирующей проблемой (В12).
  if (resolved.rival) {
    await trx
      .updateTable('deal')
      .set({ archived_at: sql`now()` })
      .where('id', '=', resolved.rival.id)
      .execute()
    issues.raise.push({
      ...dealKey(projectId, resolved.rival.pipedriveId, OPEN_DEAL_CONFLICT),
      blocking: true,
    })
  }

  const contactId =
    resolved.contact === 'stub'
      ? await ensureStubContact(trx, projectId, pd.pipedriveId)
      : resolved.contact
  const mapped = await mapCustomValues(trx, 'deal', raw, ctx.fields)
  issues.unmappedFields.push(...mapped.unmappedFields)

  const values = {
    title: pd.title,
    pipeline_id: resolved.pipelineId,
    stage_id: resolved.stageId,
    status: pd.status,
    lost_reason_id: resolved.lostReasonId,
    amount: pd.amount,
    currency: pd.currency ?? '',
    owner_id: owner.ownerId,
    primary_contact_id: contactId,
    organization_id: resolved.organizationId,
    won_at: pd.wonAt,
    lost_at: pd.lostAt,
    expected_close_date: pd.expectedCloseDate,
    custom: JSON.stringify(mapped.custom),
  }

  let id: string
  if (row) {
    id = row.id
    // Этап и время входа в него — одним UPDATE: триггер deal_stage_entry берёт время из строки.
    await trx
      .updateTable('deal')
      .set({
        ...values,
        stage_changed_at: pd.stageChangedAt,
        archived_at: pd.archivedAt,
        lost_reason_text: null,
        lost_comment: null,
        deleted_at: null,
        deleted_by: null,
      })
      .where('id', '=', id)
      .execute()
    if (row.primary_contact_id !== contactId) await trashStubContact(trx, row.primary_contact_id)
  } else {
    // `archived_at` роль приложения при вставке не пишет (0010_deals, DEAL_INSERTABLE).
    // Открытую архивную сделку сразу открытой не вставить: у контакта в воронке может быть
    // живая открытая сделка (deal_one_open_per_contact не считает архивные). Поэтому она
    // вставляется выигранной и в той же транзакции становится открытой архивной.
    const viaWon = pd.status === 'open' && pd.archivedAt !== null
    const inserted = await trx
      .insertInto('deal')
      .values({
        project_id: projectId,
        ...values,
        ...(viaWon ? { status: 'won', won_at: pd.archivedAt } : {}),
        created_by: pd.creatorPipedriveId
          ? (ctx.users.get(pd.creatorPipedriveId)?.userId ?? null)
          : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    if (pd.archivedAt !== null) {
      await trx
        .updateTable('deal')
        .set({ status: pd.status, won_at: pd.wonAt, archived_at: pd.archivedAt })
        .where('id', '=', id)
        .execute()
    }
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины сделку — переводится.
    await relink(trx, 'deal', id, pd.pipedriveId)
  }
  await writeStandardUnmapped(trx, pd.pipedriveId, pd.unmapped)
  // У новой сделки триггер записал вход в этап «сейчас» — функция ставит ему время Pipedrive.
  await applySourceTimes(trx, 'deal', id, {
    created_at: pd.createdAt,
    updated_at: pd.updatedAt,
    stage_changed_at: pd.stageChangedAt,
  })
  issues.resolve.push(dealKey(projectId, pd.pipedriveId, OPEN_DEAL_CONFLICT))
  return { id, outcome: row ? 'updated' : 'created', current: true }
}

/**
 * Пишет сделку Pipedrive `raw` (запись `/api/v2/deals` или `/api/v2/deals/archived`) в проект
 * маршрута её воронки — своя транзакция `withSyncProject`, затем проблемы. Удалённая в Pipedrive
 * — в корзину во всех проектах с копией. Перенесённая в воронку другого проекта — в новом
 * проекте пишется, в остальных, когда в новом живая копия этой версии, — в корзину, и проблемы
 * сделки там закрываются. Контакты и организации пишутся раньше сделок (spec.md, порядок
 * зависимостей).
 */
export async function upsertDeal(ctx: DealSyncContext, raw: unknown): Promise<DealWrite[]> {
  const pd = toDeal(raw)
  if (pd.deleted) return deleteDeal(ctx.db, pd)
  const route = await findRoute(ctx.db, pd.pipelinePipedriveId)
  if (!route) {
    await raiseIssue(ctx.db, { ...dealKey(null, pd.pipedriveId, NO_ROUTE), blocking: true })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  await resolveIssue(ctx.db, dealKey(null, pd.pipedriveId, NO_ROUTE))
  const { projectId } = route

  // Один проход по проектам: копии сделки и её открытые проблемы. Копия в другом проекте новее
  // этой версии — версия устаревшая (сделку с тех пор перенесли): в проекте маршрута не пишется,
  // иначе живых копий было бы две.
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let stale = false
  for (const id of await projectIds(ctx.db)) {
    const seen = await withProject(ctx.db, id, async (trx) => ({
      row: await dealRow(trx, pd.pipedriveId),
      issues: id !== projectId && (await hasDealIssues(trx, pd.pipedriveId)),
    }))
    if (id === projectId) {
      own = seen.row
      continue
    }
    others.push({ projectId: id, copy: seen.row !== null, issues: seen.issues })
    if (seen.row && isNewer(seen.row.updated_at, pd.updatedAt)) stale = true
  }
  if (stale) return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]

  const issues = newIssues()
  const { current, ...write } = await withSyncProject(ctx.db, projectId, (trx) =>
    writeDeal(trx, ctx, projectId, pd, raw, issues),
  )
  await flushIssues(ctx.db, projectId, issues)
  const writes: DealWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте маршрута живая копия этой версии — копии в других проектах в корзину, и при
  // повторе той же версии (прерванный перенос доделывается: копия, убранная в корзину сейчас,
  // закрывает свои не блокирующие проблемы). Остальные проблемы других проектов закрывает
  // только состоявшаяся запись (`written`): повтор версии без записи не закрывает проблемы
  // более новой версии, заблокированной там. Опоздавшая записанная версия
  // их закроет — у проблемы нет версии сделки (долг тикета 16). Проект без копии и без
  // открытых проблем сделки не трогается.
  const written = write.outcome === 'created' || write.outcome === 'updated'
  for (const other of others) {
    if (!other.copy && !(written && other.issues)) continue
    const retired = await retireIn(
      ctx.db,
      other.projectId,
      pd.pipedriveId,
      pd.updatedAt,
      false,
      written,
    )
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
}

/**
 * Сделка удалена в Pipedrive (`is_deleted`, `status = deleted`): во всех проектах — retireIn с
 * удалением (копии в корзину, проблемы сделки закрываются и там, где копии нет). Итог — по
 * проектам с копией; копии нигде нет — `skipped` в проекте маршрута.
 */
async function deleteDeal(db: Kysely<Database>, pd: PdDeal): Promise<DealWrite[]> {
  await resolveIssue(db, dealKey(null, pd.pipedriveId, NO_ROUTE))
  const writes: DealWrite[] = []
  for (const projectId of await projectIds(db)) {
    const retired = await retireIn(db, projectId, pd.pipedriveId, pd.updatedAt, true, true)
    if (retired.id !== null) writes.push({ projectId, ...retired })
  }
  if (writes.length > 0) return writes
  const route = await findRoute(db, pd.pipelinePipedriveId)
  return [{ projectId: route?.projectId ?? null, id: null, outcome: 'skipped' }]
}

/**
 * Удаление в Pipedrive без записи сделки (тикет 16: вебхук или ночная сверка): копии во всех
 * проектах — в корзину, ссылка удалённого id остаётся, ссылки перенесённых в копию id
 * снимаются, проблемы сделки закрываются. Не стирает: окончательно сделку сотрёт очистка
 * корзины через 30 дней. Удалён перенесённый id копии (проигравший при объединении) —
 * снимается только его ссылка. `updatedAt` — время удаления в Pipedrive: копия новее его не
 * трогается, и более старая живая версия копию из корзины не вернёт. Возвращает проекты, где
 * копия ушла в корзину.
 */
export async function trashLinked(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null = null,
): Promise<string[]> {
  const trashed: string[] = []
  for (const projectId of await projectIds(db)) {
    const retired = await retireIn(db, projectId, pipedriveId, updatedAt, true, true)
    if (retired.outcome === 'trashed') trashed.push(projectId)
  }
  return trashed
}

/**
 * Объединение сделок в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте со ссылкой
 * проигравшей `loserPipedriveId` её ссылки (и id, слитые в неё раньше) переводятся на копию
 * победителя `winnerPipedriveId`, проигравшая — в корзину вместе со своей заглушкой (В11).
 * Копии победителя в проекте нет — копия проигравшей становится его копией и остаётся живой.
 * Проблемы проигравшей закрываются.
 */
export async function mergeLinked(
  db: Kysely<Database>,
  loserPipedriveId: number,
  winnerPipedriveId: number,
): Promise<void> {
  if (loserPipedriveId === winnerPipedriveId) return
  for (const projectId of await projectIds(db)) {
    await withSyncProject(db, projectId, async (trx) => {
      // И в проекте без копии проигравшей: там могла остаться проблема её последней версии.
      await resolveDealIssues(trx, loserPipedriveId)
      if ((await findLinked(trx, 'deal', loserPipedriveId)) === null) return
      const loser = await dealRow(trx, loserPipedriveId)
      const winner = await dealRow(trx, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        const absorbed = await trx
          .selectFrom('external_link')
          .select('external_id')
          .where('entity_type', '=', 'deal')
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where('entity_id', '=', loser.id)
          .execute()
        for (const { external_id } of absorbed) await relink(trx, 'deal', winner.id, external_id)
        await trashRow(trx, loser.id)
        await trashStubContact(trx, loser.primary_contact_id)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, 'deal', winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        await relink(trx, 'deal', loser.id, winnerPipedriveId)
        // Основным id копии становится победитель (его номер в карточке, его удаление кладёт
        // копию в корзину): ссылки проигравшей — позже ссылки победителя, как в relink.
        await trx
          .updateTable('external_link')
          .set({ created_at: sql`clock_timestamp()`, updated_at: sql`clock_timestamp()` })
          .where('entity_type', '=', 'deal')
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where('entity_id', '=', loser.id)
          .where('external_id', '<>', String(winnerPipedriveId))
          .execute()
      }
    })
  }
}
