import { type Database, withProject } from '@alpi/db'
import { isCalendarDay } from '@alpi/shared'
import { type Expression, type Kysely, type RawBuilder, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { DEAL_CURRENCIES, type DealStatus, MAX_AMOUNT, MAX_TITLE_LENGTH } from '../deals/store.ts'
import type { PipedriveSyncClient, Query } from '../pipedrive-filters/client.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { lostReasonId } from './dictionaries.ts'
import {
  fillCustomValues,
  mapCustomValues,
  type PdField,
  STANDARD_FIELDS_KEY,
  unmappedFieldIssues,
  writeUnmappedSection,
} from './fields.ts'
import {
  DEAL_LABEL_LIMIT,
  DEAL_PRODUCT_ENTITY,
  DEAL_REJECTED_ISSUES,
  newIssues,
  PENDING_LABEL,
  PENDING_LINK,
  type PendingIssues,
  PRODUCT_ARCHIVED,
  resolveRejected,
  withIssues,
  withRejectedIssue,
} from './issues.ts'
import {
  findLinked,
  notNewerThan,
  PIPEDRIVE_SOURCE,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import {
  isNewer,
  optionalIdSchema,
  parse,
  pdTime,
  pdTimes,
  pipedriveIdSchema,
  sameTime,
  timeSchema,
} from './pd-schema.ts'
import { findRoute } from './routes.ts'
import {
  mergeLinkedCopies,
  projectIds,
  trashRow,
  unlinkAbsorbed,
  unlinkMerged,
} from './trash-links.ts'
import { ensureOwner, type SyncedUser } from './users.ts'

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
//   Первичная загрузка решает это до записи, по всему архиву (`laterOpen`, open-deals.ts): какая
//   сделка в списке раньше и на какой оборвалась загрузка, на итог не влияет. Что делать с
//   остальными — одно место, SECOND_OPEN_DEAL_MODE.
// - Воронка из списка «не переносить» (routes.ts) — сделка не пишется и проблемой не считается.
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
// - Проблемы поднимаются в транзакции записи сделки (withIssues, issues.ts): без названий и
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

/**
 * Открытая сделка контакта, у которого в воронке есть открытая сделка, изменённая позже (В12):
 * `issue` — не пишется, блокирующая OPEN_DEAL_CONFLICT; сделка, которая уже была в CRM, уходит в
 * архив CRM, когда более поздняя записана. `archive` — пишется всегда, сразу в архив CRM с той же
 * проблемой.
 */
export type SecondOpenDealMode = 'issue' | 'archive'

/** В12, решение владельца. Переключение — только здесь: остальное решают запись и сверка. */
export const SECOND_OPEN_DEAL_MODE: SecondOpenDealMode = 'issue'

/** Имя контакта-заглушки (В11). */
export const NO_CONTACT_STUB_NAME = 'з Pipedrive без контакту'

/** Проблемы сделки (spec.md, «Модель данных»). */
export const OPEN_DEAL_CONFLICT = 'OPEN_DEAL_CONFLICT'
export const UNKNOWN_CURRENCY = 'UNKNOWN_CURRENCY'
export const NO_ROUTE = 'NO_ROUTE'
export const NO_CONTACT = 'NO_CONTACT'

/**
 * Проблемы сделки в проекте: закрываются, когда сделка записана, удалена или слита. Проблемы меток
 * (тикет 24) — тоже: запись меток после записи сделки (labels.ts) открывает их снова, если нужно.
 * Отказ триггера (этап удалён, причина проигрыша в архиве — тикет 21) — тоже.
 */
const DEAL_ISSUE_CODES = [
  OPEN_DEAL_CONFLICT,
  UNKNOWN_CURRENCY,
  NO_CONTACT,
  PENDING_LINK,
  DEAL_LABEL_LIMIT,
  PENDING_LABEL,
  ...DEAL_REJECTED_ISSUES,
] as const

/** Сущность Pipedrive в проблемах и `pipedrive_unmapped`. */
const ENTITY = 'deal'

// Сделка Pipedrive v2 (`/api/v2/deals`, `/api/v2/deals/archived`): только нужные поля (схемы id
// и времени — pd-schema.ts; id пользователя, персоны, организации 0 и null у Pipedrive — «нет»).
const dealSchema = z.object({
  id: pipedriveIdSchema,
  title: z.string().nullish(),
  owner_id: optionalIdSchema,
  creator_user_id: optionalIdSchema,
  person_id: optionalIdSchema,
  org_id: optionalIdSchema,
  pipeline_id: pipedriveIdSchema,
  stage_id: pipedriveIdSchema,
  value: z.number().nullish(),
  currency: z.string().nullish(),
  status: z.enum(['open', 'won', 'lost', 'deleted']),
  is_deleted: z.boolean().nullish(),
  is_archived: z.boolean().nullish(),
  archive_time: timeSchema,
  add_time: timeSchema,
  update_time: timeSchema,
  stage_change_time: timeSchema,
  won_time: timeSchema,
  lost_time: timeSchema,
  close_time: timeSchema,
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

/** Дата `YYYY-MM-DD`, которая существует; иначе null. */
export function calendarDate(value: string | null | undefined): string | null {
  const date = (value ?? '').trim().slice(0, 10)
  return isCalendarDay(date) ? date : null
}

/** Сделка Pipedrive v2 в вид CRM. */
export function toDeal(raw: unknown): PdDeal {
  const pd = parse(dealSchema, ENTITY, raw)
  const unmapped: Record<string, unknown> = {}
  const { createdAt, updatedAt } = pdTimes(ENTITY, pd.id, pd.add_time, pd.update_time)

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
    ownerPipedriveId: pd.owner_id,
    creatorPipedriveId: pd.creator_user_id,
    personPipedriveId: pd.person_id,
    organizationPipedriveId: pd.org_id,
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
  /** Вторая открытая сделка контакта (В12); не задано — SECOND_OPEN_DEAL_MODE. */
  secondOpenDeal?: SecondOpenDealMode
  /** Открытые сделки архива, уступающие место более поздней (openDealsOf); опрос их не знает. */
  laterOpen?: ReadonlySet<number>
  /** Воронки, которые владелец решил не переносить (routes.ts). */
  skippedPipelines?: ReadonlySet<number>
  /** Проекты синхронизации (зеркала): корзина и перенос копий — только в них; не задано — все. */
  projects?: ReadonlySet<string>
}

/**
 * Что стало со сделкой в проекте: `created`, `updated`; `unchanged` — версия не новее;
 * `trashed` — в корзине (удалена в Pipedrive или перенесена в воронку другого проекта);
 * `skipped` — удалена в Pipedrive, копии нет, или воронку не переносят; `unlinked` — удалён перенесённый в копию id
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

const dealKey = (projectId: string | null, pipedriveId: number | string, code: string) => ({
  entity: ENTITY,
  pipedriveId,
  projectId,
  code,
})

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
 * Закрывает открытые проблемы сделки (DEAL_ISSUE_CODES) и отказ DP001 её строк товаров
 * (PRODUCT_ARCHIVED) в проекте транзакции; с версией
 * `version` — только проблемы без версии или не новее её (тикет 16): проблему, которую подняла
 * более новая версия, старая не закрывает.
 */
async function resolveDealIssues(
  trx: Transaction<Database>,
  pipedriveId: number | string,
  version: Date | null = null,
) {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where((eb) =>
      eb.or([
        eb.and([eb('entity', '=', ENTITY), eb('code', 'in', [...DEAL_ISSUE_CODES])]),
        // Отказ DP001 строк товаров (тикет 21): сделка ушла из проекта (удалена, слита,
        // перенесена) — её строки здесь больше не пишутся, и сверка ушедшую сделку не перечитает.
        eb.and([eb('entity', '=', DEAL_PRODUCT_ENTITY), eb('code', '=', PRODUCT_ARCHIVED)]),
      ]),
    )
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .where(notNewerThan(version))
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

/**
 * Копия сделки уходит из проекта транзакции: удалена в Pipedrive (`deletion`) или перенесена в
 * воронку другого проекта. Не основной id копии — снимается только его ссылка (unlinkMerged,
 * trash-links.ts). Копия новее версии `updatedAt` — не трогается. Иначе копия в корзину вместе
 * со своей заглушкой (В11), и её `updated_at` = `updatedAt`: более старая живая версия её из
 * корзины не вернёт. Та же версия кладёт в корзину и копию, которую вернули из корзины мимо
 * синхронизации: повтор переноса доделывает прерванный. При удалении снимаются и ссылки
 * перенесённых в копию id (unlinkAbsorbed); при переносе они остаются. `trashed` — копия ушла в
 * корзину сейчас.
 */
async function retireCopy(
  trx: Transaction<Database>,
  row: DealRow,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<DealOutcome> {
  if (await unlinkMerged(trx, ENTITY, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trashRow(trx, ENTITY, row.id)
  // И когда копию раньше убрал в корзину пользователь CRM: сделки в Pipedrive здесь больше нет.
  await trashStubContact(trx, row.primary_contact_id)
  if (deletion) await unlinkAbsorbed(trx, ENTITY, row.id, pipedriveId)
  if (updatedAt !== null && isNewer(updatedAt, row.updated_at)) {
    await applySourceTimes(trx, 'deal', row.id, { updated_at: updatedAt })
  }
  return moved ? 'trashed' : 'unchanged'
}

/**
 * Сделка уходит из проекта `projectId` (retireCopy) — своя транзакция. Проблемы сделки там
 * закрываются, и когда копии нет (сделку там так и не записали); не закрываются, если копия
 * новее версии `updatedAt` — сделка там жива, проблемы её. Закрываются только проблемы не новее
 * `updatedAt` (версия у проблемы — тикет 16): проблему более новой версии, которую не записали,
 * повтор этой не закрывает.
 */
async function retireIn(
  db: Kysely<Database>,
  projectId: string,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<Omit<DealWrite, 'projectId'>> {
  return withSyncProject(db, projectId, async (trx) => {
    const row = await dealRow(trx, pipedriveId)
    const outcome = row ? await retireCopy(trx, row, pipedriveId, updatedAt, deletion) : 'skipped'
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    if (!newer) await resolveDealIssues(trx, pipedriveId, updatedAt)
    return { id: row?.id ?? null, outcome }
  })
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
  await trashRow(trx, 'contact', contactId)
}

/**
 * Живая запись (контакт или организация) проекта транзакции по ссылке Pipedrive; нет — null.
 * Копия в корзине — тоже null (PENDING_LINK): живая сделка снова показала бы её через охват
 * контактов (contacts/scope.ts), а очистка корзины её бы не стёрла. Вернуть копию из корзины —
 * дело записи контакта или организации (тикет 09).
 */
export async function linkedParty(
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
 * Живая сделка осталась на контакте в корзине: контакт объединили в Pipedrive, а
 * перенести сделку на контакт-победителя объединение не смогло — у победителя уже открытая
 * сделка в этой воронке (deal_one_open_per_contact, contacts.ts moveContactRefs). Та же версия
 * такую сделку пишет заново: контакт — по ссылке персоны (уже победитель); соперница победителя
 * не позже её — сделка вытесняется (в архив CRM с OPEN_DEAL_CONFLICT, displacedByConflict её
 * потом откроет), а не остаётся открытой на контакте в корзине (тикет 16, ревью круга 1).
 */
async function onTrashedContact(trx: Transaction<Database>, row: DealRow): Promise<boolean> {
  if (row.deleted_at !== null) return false
  const contact = await trx
    .selectFrom('contact')
    .select('id')
    .where('id', '=', row.primary_contact_id)
    .where('deleted_at', 'is not', null)
    .executeTakeFirst()
  return contact !== undefined
}

/**
 * Сделка `alias` открыта, не в архиве и не в корзине — условие индекса deal_one_open_per_contact:
 * таких у контакта в воронке не больше одной.
 */
export function openLiveDeal(alias: string): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref(`${alias}.status`)} = 'open' and ${sql.ref(`${alias}.archived_at`)} is null and ${sql.ref(`${alias}.deleted_at`)} is null)`
}

/**
 * У контакта `contact` в воронке и проекте сделки `alias` есть другая открытая сделка
 * (openLiveDeal) — соперница по индексу deal_one_open_per_contact.
 */
export function hasOpenRival(alias: string, contact: Expression<unknown>): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from deal r
    where r.project_id = ${sql.ref(`${alias}.project_id`)}
      and r.pipeline_id = ${sql.ref(`${alias}.pipeline_id`)}
      and r.primary_contact_id = ${contact} and r.id <> ${sql.ref(`${alias}.id`)}
      and ${openLiveDeal('r')}
  )`
}

/**
 * Другая открытая сделка того же контакта в воронке (openLiveDeal, индекс
 * deal_one_open_per_contact) и её основной id Pipedrive (undefined — сделка не из Pipedrive).
 */
export async function openRival(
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
    .where(openLiveDeal('deal'))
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
  /** Сделка вытеснена соперницей (`displace` в check): пишется в архив CRM. */
  displaced: boolean
}

/**
 * Проверки сделки в проекте транзакции без изменений в базе: валюта, воронка и этап, причина
 * проигрыша, контакт, организация, вторая открытая сделка. Проблемы — в `issues` (поднимаются
 * не прошедшие, закрываются прошедшие). null — есть блокирующая проблема. `yields` — место у более
 * поздней сделки архива, есть она уже в CRM или нет. `displace` — уступающая место сделка не
 * блокируется, а пишется в архив CRM (`displaced`).
 */
async function check(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdDeal,
  row: DealRow | null,
  noContact: NoContactMode,
  issues: PendingIssues,
  { yields, displace }: { yields: boolean; displace: boolean },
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

  if (yields) {
    if (displace) issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
    else verdict(OPEN_DEAL_CONFLICT, false)
  }

  // Вторая открытая сделка: только у открытой не архивной, когда воронка и контакт известны.
  // У заглушки своя сделка — соперницы нет.
  let rival: Resolved['rival'] = null
  let displaced = yields && displace
  if (pipelineId !== null && contact !== null) {
    const live = pd.status === 'open' && pd.archivedAt === null
    const other =
      live && contact !== 'stub' ? await openRival(trx, pipelineId, contact, row?.id ?? null) : null
    // OPEN_DEAL_CONFLICT закрывает только состоявшаяся запись (writeDeal): закрытая здесь, при
    // блокировке позже вытесненная сделка осталась бы в архиве без проверки (displacedByConflict).
    if (other && !laterThan(pd, other) && !yields) {
      // Соперница позже: сделка блокируется, а с `displace` — вытесняется в архив.
      if (displace) issues.raise.push({ ...key(OPEN_DEAL_CONFLICT), blocking: true })
      else verdict(OPEN_DEAL_CONFLICT, false)
      displaced = displace
    } else if (other?.pipedriveId !== undefined && !yields) {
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
    displaced,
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
  const contactTrashed = row !== null && (await onTrashedContact(trx, row))
  const held = row !== null && (await displacedByConflict(trx, row, pd))
  if (
    row &&
    !isNewer(pd.updatedAt, row.updated_at) &&
    !held &&
    !(contactTrashed && sameTime(pd.updatedAt, row.updated_at))
  ) {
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
    if (live && sameTime(pd.updatedAt, row.updated_at)) {
      await fillCustomValues(
        trx,
        { projectId, id: row.id, entity: 'deal' },
        raw,
        ctx.fields,
        issues,
      )
    }
    return { id: row.id, outcome: 'unchanged', current: live }
  }

  const blocked = { id: row?.id ?? null, outcome: 'blocked', current: false } as const
  const toArchive = (ctx.secondOpenDeal ?? SECOND_OPEN_DEAL_MODE) === 'archive'
  const later = ctx.laterOpen?.has(pd.pipedriveId) === true
  const resolved = await check(trx, projectId, pd, row, ctx.noContact ?? NO_CONTACT_MODE, issues, {
    yields: later && (row === null || toArchive),
    // Новая версия сделки, которая в CRM уже есть, пишется и без места: кто записан раньше, она
    // или соперница, итог не меняет. Ту же версию, уже убранную в архив, писать незачем.
    displace: contactTrashed || (!held && (toArchive || (later && row !== null))),
  })
  if (resolved === null) return blocked
  const owner = await ensureOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return blocked

  // Сделка изменена позже соперницы: соперница — в архив CRM с блокирующей проблемой (В12).
  if (resolved.rival) {
    await trx
      .updateTable('deal')
      .set({ archived_at: sql`now()` })
      .where('id', '=', resolved.rival.id)
      .execute()
    // Без версии: это проблема соперницы, и закрыть её должна любая её запись, а не версия не
    // старее этой сделки.
    issues.raise.push({
      ...dealKey(projectId, resolved.rival.pipedriveId, OPEN_DEAL_CONFLICT),
      blocking: true,
      version: null,
    })
  }

  const contactId =
    resolved.contact === 'stub'
      ? await ensureStubContact(trx, projectId, pd.pipedriveId)
      : resolved.contact
  const mapped = await mapCustomValues(trx, 'deal', raw, ctx.fields)
  issues.raise.push(...unmappedFieldIssues(projectId, ENTITY, mapped.unmappedFields))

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
        // Вытесненная (контакт в корзине, у победителя открытая не позже её) — в архив CRM.
        archived_at: resolved.displaced ? sql`now()` : pd.archivedAt,
        lost_reason_text: null,
        lost_comment: null,
        deleted_at: null,
        deleted_by: null,
      })
      .where('id', '=', id)
      .execute()
    if (row.primary_contact_id !== contactId) await trashStubContact(trx, row.primary_contact_id)
  } else {
    const archivedAt = resolved.displaced ? new Date() : pd.archivedAt
    // `archived_at` роль приложения при вставке не пишет (0010_deals, DEAL_INSERTABLE).
    // Открытую архивную сделку сразу открытой не вставить: у контакта в воронке может быть
    // живая открытая сделка (deal_one_open_per_contact не считает архивные). Поэтому она
    // вставляется выигранной и в той же транзакции становится открытой архивной.
    const viaWon = pd.status === 'open' && archivedAt !== null
    const inserted = await trx
      .insertInto('deal')
      .values({
        project_id: projectId,
        ...values,
        ...(viaWon ? { status: 'won', won_at: archivedAt } : {}),
        created_by: pd.creatorPipedriveId
          ? (ctx.users.get(pd.creatorPipedriveId)?.userId ?? null)
          : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    id = inserted.id
    if (archivedAt !== null) {
      await trx
        .updateTable('deal')
        .set({ status: pd.status, won_at: pd.wonAt, archived_at: archivedAt })
        .where('id', '=', id)
        .execute()
    }
    // Ссылки нет — создаётся; ведёт на стёртую очисткой корзины сделку — переводится.
    await relink(trx, 'deal', id, pd.pipedriveId)
  }
  await writeUnmappedSection(trx, ENTITY, String(pd.pipedriveId), STANDARD_FIELDS_KEY, pd.unmapped)
  // У новой сделки триггер записал вход в этап «сейчас» — функция ставит ему время Pipedrive.
  await applySourceTimes(trx, 'deal', id, {
    created_at: pd.createdAt,
    updated_at: pd.updatedAt,
    stage_changed_at: pd.stageChangedAt,
  })
  if (!resolved.displaced)
    issues.resolve.push(dealKey(projectId, pd.pipedriveId, OPEN_DEAL_CONFLICT))
  await resolveRejected(trx, projectId, ENTITY, pd.pipedriveId, pd.updatedAt)
  return { id, outcome: row ? 'updated' : 'created', current: true }
}

/** Есть ли живая копия сделки в проектах записи. */
async function hasLiveCopy(ctx: DealSyncContext, pipedriveId: number): Promise<boolean> {
  for (const projectId of await projectIds(ctx.db, ctx.projects)) {
    const row = await withProject(ctx.db, projectId, (trx) => dealRow(trx, pipedriveId))
    if (row !== null && row.deleted_at === null) return true
  }
  return false
}

/**
 * Пишет сделку Pipedrive `raw` (запись `/api/v2/deals` или `/api/v2/deals/archived`) в проект
 * маршрута её воронки — своя транзакция `withSyncProject` вместе с проблемами. Удалённая в
 * Pipedrive — в корзину во всех проектах с копией. Перенесённая в воронку другого проекта — в новом
 * проекте пишется, в остальных, когда в новом живая копия этой версии, — в корзину, и проблемы
 * сделки там закрываются. Контакты и организации пишутся раньше сделок (spec.md, порядок
 * зависимостей). Проекты — `ctx.projects` (зеркала; не задано — все).
 */
export async function upsertDeal(ctx: DealSyncContext, raw: unknown): Promise<DealWrite[]> {
  const pd = toDeal(raw)
  if (pd.deleted) return deleteDeal(ctx.db, pd, ctx.projects)
  const route = await findRoute(ctx.db, pd.pipelinePipedriveId)
  if (!route) {
    // Копия в CRM есть (сделку перенесли в такую воронку позже) — о ней решает администратор.
    if (
      ctx.skippedPipelines?.has(pd.pipelinePipedriveId) &&
      !(await hasLiveCopy(ctx, pd.pipedriveId))
    ) {
      await resolveIssue(ctx.db, dealKey(null, pd.pipedriveId, NO_ROUTE))
      return [{ projectId: null, id: null, outcome: 'skipped' }]
    }
    await raiseIssue(ctx.db, {
      ...dealKey(null, pd.pipedriveId, NO_ROUTE),
      blocking: true,
      version: pd.updatedAt,
    })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  await resolveIssue(ctx.db, { ...dealKey(null, pd.pipedriveId, NO_ROUTE), version: pd.updatedAt })
  const { projectId } = route

  // Один проход по проектам: копии сделки и её открытые проблемы. Копия в другом проекте новее
  // этой версии — версия устаревшая (сделку с тех пор перенесли): в проекте маршрута не пишется,
  // иначе живых копий было бы две.
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let stale = false
  for (const id of await projectIds(ctx.db, ctx.projects)) {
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

  // Проблемы прохода — с версией этой записи (тикет 16): старая версия не закроет проблему более
  // новой, заблокированной здесь или в другом проекте.
  const issues = newIssues(pd.updatedAt)
  // Отказ триггера (этап удалён, причина проигрыша в архиве) — проблема в проекте маршрута
  // (тикет 21); записанная копия её закрывает (resolveRejected в writeDeal).
  const rejectedKey = {
    entity: ENTITY,
    pipedriveId: pd.pipedriveId,
    projectId,
    version: pd.updatedAt,
  }
  const { current, ...write } = await withRejectedIssue(ctx.db, rejectedKey, () =>
    withSyncProject(ctx.db, projectId, (trx) =>
      withIssues(trx, issues, () => writeDeal(trx, ctx, projectId, pd, raw, issues)),
    ),
  )
  const writes: DealWrite[] = [{ projectId, ...write }]
  if (!current) return writes

  // В проекте маршрута живая копия этой версии — копии в других проектах в корзину, и при
  // повторе той же версии (прерванный перенос доделывается). Проблемы других проектов
  // закрываются и повтором версии без записи (`unchanged`, в том числе там, где копии нет), но
  // только не новее этой версии: проблему более новой версии, заблокированной там, не закрывает
  // ни повтор, ни опоздавшая записанная версия (долги (а), (б), (г) тикета 11). Проект без копии
  // и без открытых проблем сделки не трогается.
  for (const other of others) {
    if (!other.copy && !other.issues) continue
    const retired = await retireIn(ctx.db, other.projectId, pd.pipedriveId, pd.updatedAt, false)
    if (retired.id !== null) writes.push({ projectId: other.projectId, ...retired })
  }
  return writes
}

/**
 * Сделка удалена в Pipedrive (`is_deleted`, `status = deleted`): во всех проектах (`projects` —
 * только в них) — retireIn с удалением (копии в корзину, проблемы сделки закрываются и там, где
 * копии нет). Итог — по проектам с копией; копии нигде нет — `skipped` в проекте маршрута.
 */
async function deleteDeal(
  db: Kysely<Database>,
  pd: PdDeal,
  projects?: ReadonlySet<string>,
): Promise<DealWrite[]> {
  await resolveIssue(db, dealKey(null, pd.pipedriveId, NO_ROUTE))
  const writes: DealWrite[] = []
  for (const projectId of await projectIds(db, projects)) {
    const retired = await retireIn(db, projectId, pd.pipedriveId, pd.updatedAt, true)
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
 * копия ушла в корзину. `projects` — только эти проекты (опрос и сверка — проекты зеркала).
 */
export async function trashLinked(
  db: Kysely<Database>,
  pipedriveId: number,
  updatedAt: Date | null = null,
  projects?: ReadonlySet<string>,
): Promise<string[]> {
  const trashed: string[] = []
  for (const projectId of await projectIds(db, projects)) {
    const retired = await retireIn(db, projectId, pipedriveId, updatedAt, true)
    if (retired.outcome === 'trashed') trashed.push(projectId)
  }
  return trashed
}

/**
 * Объединение сделок в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте со ссылкой
 * проигравшей `loserPipedriveId` её ссылки (и id, слитые в неё раньше) переводятся на копию
 * победителя `winnerPipedriveId`, её задачи — на сделку-победителя (Pipedrive переносит их сам,
 * но версия задачи при этом может не меняться, и запись задачи той же версии её не перенесла бы;
 * тикет 16, ревью круга 1), проигравшая — в корзину вместе со своей заглушкой (В11). Заметки
 * так не переводятся (у роли приложения нет права менять `note.deal_id`): заметку на сделке в
 * корзине ночная сверка перечитывает, и запись заметки той же версии переносит её. Копии
 * победителя в проекте нет — копия проигравшей становится его копией и остаётся живой.
 * Проблемы проигравшей закрываются. `projects` — только эти проекты (опрос и сверка — проекты
 * зеркала).
 */
export async function mergeLinked(
  db: Kysely<Database>,
  loserPipedriveId: number,
  winnerPipedriveId: number,
  projects?: ReadonlySet<string>,
): Promise<void> {
  await mergeLinkedCopies(
    db,
    {
      entity: ENTITY,
      row: dealRow,
      // И в проекте без копии проигравшей: там могла остаться проблема её последней версии.
      beforeLinkCheck: (trx, loser) => resolveDealIssues(trx, loser),
      beforeTrash: async (trx, loser, winner) => {
        await trx
          .updateTable('task')
          .set({ deal_id: winner.id })
          .where('deal_id', '=', loser.id)
          .execute()
      },
      afterTrash: (trx, loser) => trashStubContact(trx, loser.primary_contact_id),
    },
    loserPipedriveId,
    winnerPipedriveId,
    projects,
  )
}
