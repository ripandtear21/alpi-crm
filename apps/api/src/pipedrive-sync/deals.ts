import { type Database, withProject } from '@alpi/db'
import {
  type CurrencyCode,
  cutText,
  isCalendarDay,
  type ProjectCurrencies,
  STARTER_CURRENCIES,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { keepMovedCurrencies, moneyCurrencies, projectCurrencies } from '../currencies/store.ts'
import { type DealStatus, MAX_AMOUNT, MAX_TITLE_LENGTH } from '../deals/store.ts'
import { hasDealRow } from '../deals/system-requirements.ts'
import type { PipedriveSyncClient, Query } from '../pipedrive-filters/client.ts'
import { OUT_OF_TRASH } from '../trash/mark.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { lostReasonId, lostReasonKey, noLostReasonId } from './dictionaries.ts'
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
  DEAL_REJECTED,
  DEAL_REJECTED_ISSUES,
  newIssues,
  PARTICIPANT_ENTITY,
  PENDING_LABEL,
  PENDING_LINK,
  type PendingIssues,
  PRODUCT_ARCHIVED,
  resolveRejected,
  withIssues,
  withRejectedIssue,
} from './issues.ts'
import { raiseLeft, resolveLeft } from './left-records.ts'
import {
  findLinked,
  notNewerThan,
  type PipedriveIssueKey,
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
import { stubState, trashStub } from './stub-contacts.ts'
import {
  comesBack,
  mergeLinkedCopies,
  projectIds,
  type ReturnContext,
  restoreEdited,
  trashedBySync,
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
//   блокирующая); следующий проход досвязывает. Контакта нет в самом Pipedrive — сделка без контакта
//   (решение владельца 2026-12-24, crm-mvp/spec.md, 13.0.5; тикет 35). Контакт, который удалил
//   пользователь CRM, оставив сделку, ей не возвращается (dealContact).
// - Проигрыш без причины — без причины; причину, которую поставил человек в CRM, пустая причина
//   Pipedrive не снимает (lostByHuman). Заглушку контакта и «Без причини» прежней загрузки снимает и
//   повтор той же версии (clearInvented).
// - Правила CRM (spec.md, «Конфликты») — проблемы: запись не пишется и не меняется частично,
//   прежняя версия в CRM остаётся. Валюты нет в списке проекта — UNKNOWN_CURRENCY (В13; архивная
//   годится), кроме сделки, которая переехала с нею из другого проекта (keepMovedCurrencies). Открытых
//   сделок у контакта в воронке может быть сколько угодно, и все пишутся открытыми (тикет
//   crm-deals/17, отменил В12).
// - Воронка из списка «не переносить» (routes.ts) — сделка не пишется и проблемой не считается.
// - Изменение применяется, только если `update_time` Pipedrive новее `updated_at` сделки.
//   Время (`created_at`, `updated_at`, `stage_changed_at`) — из Pipedrive (applySourceTimes);
//   вход в этап (deal_stage_entry) получает время Pipedrive: при вставке его ставит
//   applySourceTimes, при смене этапа `stage_id` и `stage_changed_at` пишутся одним UPDATE.
// - Сделку перенесли в воронку другого проекта — в новом проекте создаётся (своя ссылка), в
//   старом уходит в корзину, когда новая записана. Версия старше копии в другом проекте ничего
//   не пишет. Отметка «сумму указали» (deal.amount_entered, тикет crm-fields/11) переезжает с копии,
//   которая уходит: сама запись её не ставит и не снимает.
// - Запись идёт мимо HTTP и сервиса сделок: без событий CRM (`webhook_event`), без журнала
//   (`change_log`, историю переносит тикет 19), без требований этапа (stage-requirements.ts) и
//   guardedWrite.
// - Проблемы поднимаются в транзакции записи сделки (withIssues, issues.ts): без названий и
//   имён — только id и код.

/** Проблемы сделки (spec.md, «Модель данных»). */
export const UNKNOWN_CURRENCY = 'UNKNOWN_CURRENCY'
export const NO_ROUTE = 'NO_ROUTE'

/**
 * Проблемы сделки в проекте: закрываются, когда сделка записана, удалена или слита. Проблемы меток
 * (тикет 24) — тоже: запись меток после записи сделки (labels.ts) открывает их снова, если нужно.
 * Отказ базы (этап удалён, причина проигрыша в архиве — тикет 21; остальное — тикет 48) — тоже.
 */
const DEAL_ISSUE_CODES = [
  UNKNOWN_CURRENCY,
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
  /** Как в Pipedrive; нет в списке валют проекта — UNKNOWN_CURRENCY. */
  currency: string | null
  ownerPipedriveId: number | null
  creatorPipedriveId: number | null
  personPipedriveId: number | null
  organizationPipedriveId: number | null
  wonAt: Date | null
  lostAt: Date | null
  /** Текст причины проигрыша Pipedrive (ссылка `lost_reason`, тикет 07); null — причины нет. */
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

/**
 * Сумма сделки или лида Pipedrive, как её хранит CRM: пусто — 0, копейки округляются, меньше 0 или
 * больше MAX_AMOUNT — 0, а `outside` говорит, с какой стороны она вышла. Одно правило у записи
 * (toDeal, toLead), истории, сверки загрузки (load-check.ts) и пробного прогона (probe.ts).
 */
export function crmAmount(value: number | null | undefined): {
  amount: number
  outside: 'below' | 'above' | null
} {
  const amount = Math.round((value ?? 0) * 100) / 100
  if (amount < 0) return { amount: 0, outside: 'below' }
  return amount <= MAX_AMOUNT ? { amount, outside: null } : { amount: 0, outside: 'above' }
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
    title = cutText(title, MAX_TITLE_LENGTH).trimEnd()
  }

  const { amount, outside } = crmAmount(pd.value)
  if (outside) unmapped.value = pd.value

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
    lostReason: lostReasonKey(pd.lost_reason) || null,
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
export async function* dealPages(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  query?: Query,
): AsyncGenerator<unknown[]> {
  for (const path of ['/api/v2/deals', '/api/v2/deals/archived']) {
    yield* client.getAllCursor(path, query)
  }
}

/** Сделки Pipedrive (dealPages) одним списком. */
export async function fetchDeals(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  query?: Query,
): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const page of dealPages(client, query)) items.push(...page)
  return items
}

/**
 * Сделка открыта в Pipedrive (и в его архиве — тоже) и не удалена. Одно правило у сверки загрузки
 * (load-check.ts) и пробного прогона (probe.ts): по его числу решают, что не переносить.
 */
export function isOpenDeal(raw: Record<string, unknown>): boolean {
  return raw.status === 'open' && raw.is_deleted !== true
}

/** Пользователи и поля, которые нужны записи сделок. */
export interface DealSyncContext extends ReturnContext {
  db: Kysely<Database>
  /** Пользователи Pipedrive после `upsertUser` (users.ts): id Pipedrive → учётная запись. */
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сделок (`fetchPdFields`, fields.ts): ключ → поле. */
  fields: ReadonlyMap<string, PdField>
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
      'trashed_contact_id',
      'organization_id',
      'lost_reason_id',
      'amount_entered',
      'currency',
      'custom',
      trashedBySync('deal', 'deal').as('trashed_by_sync'),
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

type DealRow = NonNullable<Awaited<ReturnType<typeof dealRow>>>

/**
 * Закрывает открытые проблемы сделки (DEAL_ISSUE_CODES), её строк товаров (PENDING_LINK, отказ
 * DP001) и участников (PENDING_LINK) в проекте транзакции; с версией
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
        // Проблемы строк товаров (тикет 21) и участников (тикет 36): сделка ушла из проекта (удалена,
        // слита, перенесена) — их здесь больше не пишут, и сверка ушедшую сделку не перечитает.
        eb.and([
          eb('entity', '=', DEAL_PRODUCT_ENTITY),
          eb('code', 'in', [PENDING_LINK, PRODUCT_ARCHIVED]),
        ]),
        eb.and([eb('entity', '=', PARTICIPANT_ENTITY), eb('code', '=', PENDING_LINK)]),
      ]),
    )
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('resolved_at', 'is', null)
    .where(notNewerThan(version))
    .execute()
}

/**
 * Закрывает проблемы сделки без проекта: воронка без маршрута, строки товаров и участники, которым
 * некуда было лечь. Для сделки, которой в Pipedrive больше нет или чью воронку не переносят. `db` —
 * и транзакция: одним запросом, вместе с её записью.
 */
async function resolveAccountIssues(db: Kysely<Database>, pipedriveId: number): Promise<void> {
  await sql`
    select pipedrive_account_issue_resolve(k.entity, ${String(pipedriveId)}, k.code, null)
    from (values (${ENTITY}, ${NO_ROUTE}), (${DEAL_PRODUCT_ENTITY}, ${PENDING_LINK}),
      (${PARTICIPANT_ENTITY}, ${PENDING_LINK})) k(entity, code)
  `.execute(db)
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
 * с нетронутой заглушкой контакта, и её `updated_at` = `updatedAt`: более старая живая версия её из
 * корзины не вернёт. Та же версия кладёт в корзину и копию, которую вернули из корзины мимо
 * синхронизации: повтор переноса доделывает прерванный. При удалении снимаются и ссылки
 * перенесённых в копию id (unlinkAbsorbed); при переносе они остаются. `trashed` — копия ушла в
 * корзину сейчас; при переносе тогда же открывается проблема о созданном в CRM, что осталось у неё
 * (raiseLeft, left-records.ts): повтор переноса закрытую человеком не открывает.
 */
async function retireCopy(
  trx: Transaction<Database>,
  projectId: string,
  row: DealRow,
  pipedriveId: number,
  updatedAt: Date | null,
  deletion: boolean,
): Promise<DealOutcome> {
  if (await unlinkMerged(trx, ENTITY, row.id, pipedriveId)) return 'unlinked'
  if (updatedAt !== null && isNewer(row.updated_at, updatedAt)) return 'unchanged'
  const moved = await trashRow(trx, ENTITY, row.id)
  // И когда копию раньше убрал в корзину пользователь CRM: сделки в Pipedrive здесь больше нет.
  await trashStub(trx, row.primary_contact_id)
  if (deletion) await unlinkAbsorbed(trx, ENTITY, row.id, pipedriveId)
  else if (moved) await raiseLeft(trx, projectId, row.id)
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
 * повтор этой не закрывает. При удалении — и проблемы без проекта.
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
    const outcome = row
      ? await retireCopy(trx, projectId, row, pipedriveId, updatedAt, deletion)
      : 'skipped'
    const newer = row !== null && updatedAt !== null && isNewer(row.updated_at, updatedAt)
    if (!newer) {
      await resolveDealIssues(trx, pipedriveId, updatedAt)
      if (deletion) await resolveAccountIssues(trx, pipedriveId)
    }
    return { id: row?.id ?? null, outcome }
  })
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

/**
 * Живая сделка осталась на контакте в корзине: контакт объединили в Pipedrive до тикета
 * crm-deals/17, когда объединение не переносило сделку, если у контакта-победителя уже была
 * открытая в этой воронке. Та же версия такую сделку пишет заново: контакт — по ссылке персоны
 * (уже победитель), а не остаётся открытой на контакте в корзине (тикет 16, ревью круга 1).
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

/** Контакт сделки по персоне Pipedrive. */
export interface DealContact {
  /** null — сделка без контакта. */
  contactId: string | null
  /** Контакт в корзине, который вернётся сделке вместе с ним (`deal.trashed_contact_id`). */
  trashedContactId: string | null
}

/**
 * Контакт для сделки или лида `row` (null — ещё не записаны). Персоны в Pipedrive нет — без контакта;
 * правленую заглушку сделка сохраняет (stub-contacts.ts). Персона есть — её живая копия; этот контакт
 * удалил пользователь CRM и оставил сделку — она остаётся без него. null — копии персоны нет или она в
 * корзине: PENDING_LINK, а не молча пустой контакт.
 *
 * shortcut: удалённый пользователем контакт помнит `deal.trashed_contact_id`, пока он в корзине. Его
 * стёрли — через 30 дней очисткой или раньше рукой, «удалить окончательно», — памяти нет: загрузка или
 * сверка заводит контакт заново, и следующая новая версия сделки его получит. Понадобится помнить
 * дольше — отдельный столбец.
 */
export async function dealContact(
  trx: Transaction<Database>,
  row: { primary_contact_id: string | null; trashed_contact_id: string | null } | null,
  personPipedriveId: number | null,
): Promise<DealContact | null> {
  if (personPipedriveId === null) {
    const current = row?.primary_contact_id ?? null
    const kept = (await stubState(trx, current)) === 'edited'
    return { contactId: kept ? current : null, trashedContactId: null }
  }
  const removed = row?.trashed_contact_id ?? null
  if (removed !== null && removed === (await findLinked(trx, 'contact', personPipedriveId))) {
    return { contactId: null, trashedContactId: removed }
  }
  const contactId = await linkedParty(trx, 'contact', personPipedriveId)
  return contactId === null ? null : { contactId, trashedContactId: null }
}

type LostField = 'lostReasonId' | 'lostReasonText' | 'lostComment'

/**
 * Что из причины проигрыша поставил человек: значение из журнала CRM ещё стоит у сделки. Строки
 * журнала с `source` — история из Pipedrive (history.ts).
 */
async function lostByHuman(trx: Transaction<Database>, dealId: string): Promise<Set<LostField>> {
  const { rows } = await sql<{ field: LostField }>`
    select distinct l.field from deal d
    join change_log l on l.entity_type = 'deal' and l.entity_id = d.id and l.source is null
    where d.id = ${dealId} and l.after = case l.field
      when 'lostReasonId' then to_jsonb(d.lost_reason_id::text)
      when 'lostReasonText' then to_jsonb(d.lost_reason_text)
      when 'lostComment' then to_jsonb(d.lost_comment)
    end
  `.execute(trx)
  return new Set(rows.map((row) => row.field))
}

/**
 * Снимает с живой сделки то, что придумала прежняя загрузка, а человек не менял: заглушку контакта и
 * «Без причини». Версия записи не важна: таких значений Pipedrive не присылал ни в какой.
 */
async function clearInvented(trx: Transaction<Database>, row: DealRow, pd: PdDeal): Promise<void> {
  const contactId = row.primary_contact_id
  if (
    contactId !== null &&
    pd.personPipedriveId === null &&
    (await stubState(trx, contactId)) === 'untouched'
  ) {
    await trx
      .updateTable('deal')
      .set({ primary_contact_id: null })
      .where('id', '=', row.id)
      .execute()
    await trashRow(trx, 'contact', contactId)
  }
  if (row.lost_reason_id === null || pd.lostReason !== null) return
  if (row.lost_reason_id !== (await noLostReasonId(trx))) return
  if ((await lostByHuman(trx, row.id)).has('lostReasonId')) return
  await trx.updateTable('deal').set({ lost_reason_id: null }).where('id', '=', row.id).execute()
}

/**
 * Сумма и валюта версии `pd`, которую CRM не записала из-за незнакомой валюты, а копия `row` с тех пор
 * стала новее (тикет crm-build/40). `updated_at` двигает и то, что денег не касалось, — заметка, новое
 * название, очистка корзины, — поэтому решает история полей. Валюта уже в списке проекта:
 *
 * - сумму или валюту после этой версии менял автор — человек, ключ API или источник регистраций:
 *   остаются как есть, проблема `key` закрывается;
 * - иначе пишутся только они: остальные правки и время копии не меняются;
 * - валюта другая, а у сделки есть строки товаров: их цены — в прежней, и новая молча сменила бы их
 *   (DEAL_HAS_PRODUCTS). Деньги прежние, проблема остаётся.
 *
 * Нет открытой проблемы — деньги версии CRM уже видела, и трогать их нельзя. Проблему открыла более новая
 * версия — эта пришла из отставшего списка или архива: её деньги старые, и проблема остаётся. Поэтому
 * версия, чьей валюты в списке ещё нет, записывается в проблему и здесь. Сделка и лид — одинаково.
 */
export async function writeWaitingMoney(
  trx: Transaction<Database>,
  row: { id: string; currency: string },
  pd: { amount: number; currency: string; updatedAt: Date },
  key: PipedriveIssueKey,
  issues: PendingIssues,
): Promise<void> {
  const waiting = await trx
    .selectFrom('pipedrive_issue')
    .select('source_time')
    .where('entity', '=', key.entity)
    .where('pipedrive_id', '=', String(key.pipedriveId))
    .where('code', '=', key.code)
    .where('resolved_at', 'is', null)
    .where(notNewerThan(pd.updatedAt))
    .executeTakeFirst()
  if (!waiting) return
  const listed = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  if (!listed.has(pd.currency)) {
    issues.raise.push({ ...key, blocking: true })
    return
  }
  // Проблемы лидов до этого тикета — без версии: старая ли это версия, не узнать. Проблема почти всегда
  // не о начальной валюте (иначе — только если её, ни разу не использованную, удалили из списка), и
  // версия в начальной валюте её не закрывает: проблема ждёт правки лида в Pipedrive.
  if (waiting.source_time === null && isStarter(pd.currency)) return
  if (!(await moneyEdited(trx, row.id, pd.updatedAt))) {
    if (row.currency !== pd.currency && (await hasDealRow(trx, 'deal_product', row.id))) return
    await trx
      .updateTable('deal')
      .set({ amount: pd.amount, currency: pd.currency })
      .where('id', '=', row.id)
      .execute()
  }
  issues.resolve.push(key)
}

const isStarter = (code: CurrencyCode) => STARTER_CURRENCIES.some((known) => known === code)

/** Менял ли автор сумму или валюту сделки `id` после `version`; строка без автора — системная. */
async function moneyEdited(
  trx: Transaction<Database>,
  id: string,
  version: Date,
): Promise<boolean> {
  const { rows } = await sql`
    select 1 from change_log
    where entity_type = 'deal' and entity_id = ${id}::uuid and source is null
      and field in ('amount', 'currency') and occurred_at > ${version}
      and num_nonnulls(actor_id, actor_api_key_id, actor_intake_source_id) > 0
    limit 1
  `.execute(trx)
  return rows.length > 0
}

/** Что запись знает о связях сделки в проекте после проверок. */
interface Resolved {
  pipelineId: string
  stageId: string
  lostReasonId: string | null
  contact: DealContact
  organizationId: string | null
}

/**
 * Проверки сделки в проекте транзакции без изменений в базе: валюта, воронка и этап, причина
 * проигрыша, контакт, организация. Проблемы — в `issues` (поднимаются не прошедшие, закрываются
 * прошедшие). null — есть блокирующая проблема. `currencies` — валюты, которые годятся сумме.
 */
async function check(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdDeal,
  row: DealRow | null,
  issues: PendingIssues,
  currencies: ProjectCurrencies,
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

  verdict(UNKNOWN_CURRENCY, currencies.has(pd.currency ?? ''))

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
  if (pd.status === 'lost' && pd.lostReason !== null) {
    reasonId = await lostReasonId(trx, pd.lostReason)
    if (reasonId === null) pendingBlocking = true
  }

  const contact = await dealContact(trx, row, pd.personPipedriveId)
  if (contact === null) pendingBlocking = true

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

  if (blocked || pipelineId === null || stage === undefined || contact === null) return null
  return {
    pipelineId,
    stageId: stage.id,
    lostReasonId: reasonId,
    contact,
    organizationId,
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
  /** Живая копия другого проекта, из которого сделка переехала; нет её — null. */
  leaving: DealRow | null,
  /** Отметка «сумму указали» этой копии; здесь она уже известна — null. */
  movedMark: boolean | null,
): Promise<RouteWrite> {
  const row = await dealRow(trx, pd.pipedriveId)
  const contactTrashed = row !== null && (await onTrashedContact(trx, row))
  // Одну ночь Pipedrive сделку не отдавал или её удалили и восстановили — копия возвращается.
  const returns = comesBack(ctx, row, pd.pipedriveId, pd.updatedAt)
  if (row && returns && (await restoreEdited(trx, 'deal', row.id, pd.updatedAt))) {
    await resolveLeft(trx, [row.id])
    return { id: row.id, outcome: 'updated', current: true }
  }
  if (
    row &&
    !returns &&
    !isNewer(pd.updatedAt, row.updated_at) &&
    !(contactTrashed && sameTime(pd.updatedAt, row.updated_at))
  ) {
    const live = row.deleted_at === null
    if (live) await clearInvented(trx, row, pd)
    if (!sameTime(pd.updatedAt, row.updated_at)) {
      const money = { ...pd, currency: pd.currency ?? '' }
      const key = dealKey(projectId, pd.pipedriveId, UNKNOWN_CURRENCY)
      await writeWaitingMoney(trx, row, money, key, issues)
    }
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
      // Все связи на месте — ждать больше нечего: иначе сверка перечитывала бы сделку каждую ночь.
      if (row.organization_id !== null || pd.organizationPipedriveId === null) {
        issues.resolve.push(dealKey(projectId, pd.pipedriveId, PENDING_LINK))
      }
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
  // Сделка, которая переехала, может нести валюту, которой здесь нет: сумма — только свою прежнюю. Другая
  // валюта, сменённая вместе с переездом, проверяется по списку, как у новой сделки.
  const listed = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  const withMoved = (codes: readonly string[]): ProjectCurrencies =>
    new Map([...listed, ...codes.map((code) => [code, { archived: false }] as const)])
  const forAmount = withMoved(leaving ? [leaving.currency] : [])
  const resolved = await check(trx, projectId, pd, row, issues, forAmount)
  if (resolved === null) return blocked
  const owner = await ensureOwner(trx, projectId, pd.ownerPipedriveId, ctx.users, issues)
  if (owner.blocked) return blocked

  const { contactId, trashedContactId } = resolved.contact
  // Деньгам своих полей — их прежние и валюта суммы: она уже принята и встанет в список, и повтор той же
  // версии (fillCustomValues) иначе дописал бы значение, которое переезд отбросил.
  const mapped = await mapCustomValues(trx, 'deal', raw, ctx.fields, {
    currencies: withMoved([pd.currency ?? '', ...moneyCurrencies(leaving?.custom)]),
  })
  // Переезд не меняет ни суммы, ни валюты и не отказывает: чужая валюта встаёт в список архивной.
  await keepMovedCurrencies(
    trx,
    [pd.currency ?? '', ...moneyCurrencies(mapped.custom)].filter((code) => !listed.has(code)),
  )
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
    // Причины в Pipedrive нет — поставленное человеком остаётся (undefined Kysely не пишет).
    const unexplained = pd.status === 'lost' && pd.lostReason === null
    const human = unexplained ? await lostByHuman(trx, id) : new Set<LostField>()
    await trx
      .updateTable('deal')
      .set({
        ...values,
        amount_entered: movedMark ?? undefined,
        trashed_contact_id: trashedContactId,
        stage_changed_at: pd.stageChangedAt,
        archived_at: pd.archivedAt,
        lost_reason_id: human.has('lostReasonId') ? undefined : resolved.lostReasonId,
        lost_reason_text: human.has('lostReasonText') ? undefined : null,
        lost_comment: human.has('lostComment') ? undefined : null,
        ...OUT_OF_TRASH,
      })
      .where('id', '=', id)
      .execute()
    if (row.primary_contact_id !== contactId) await trashStub(trx, row.primary_contact_id)
    if (row.deleted_at !== null) await resolveLeft(trx, [id])
  } else {
    // `archived_at` роль приложения при вставке не пишет (0010_deals, DEAL_INSERTABLE).
    const inserted = await trx
      .insertInto('deal')
      .values({
        project_id: projectId,
        ...values,
        amount_entered: movedMark ?? false,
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
        .set({ archived_at: pd.archivedAt })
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
      await resolveAccountIssues(ctx.db, pd.pipedriveId)
      for (const projectId of await projectIds(ctx.db, ctx.projects)) {
        await withSyncProject(ctx.db, projectId, (trx) =>
          resolveDealIssues(trx, pd.pipedriveId, pd.updatedAt),
        )
      }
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
  // иначе живых копий было бы две. Кроме копии, которую убрала синхронизация, когда сделку прочитали
  // по id: её восстановили в Pipedrive с прежним временем (comesBack).
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let leaving: DealRow | null = null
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
    if (seen.row?.deleted_at === null) leaving = seen.row
    const newer = seen.row !== null && isNewer(seen.row.updated_at, pd.updatedAt)
    if (newer && !comesBack(ctx, seen.row, pd.pipedriveId, pd.updatedAt)) stale = true
  }
  if (stale) return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]

  // Живая копия проекта маршрута отметку уже знает: переезд оборвался, а сделку могли править здесь.
  const movedMark = own?.deleted_at === null ? null : (leaving?.amount_entered ?? null)

  // Проблемы прохода — с версией этой записи (тикет 16): старая версия не закроет проблему более
  // новой, заблокированной здесь или в другом проекте.
  const issues = newIssues(pd.updatedAt)
  // Отказ базы (этап удалён, причина проигрыша в архиве — тикет 21; остальное — DEAL_REJECTED) —
  // проблема в проекте маршрута; записанная копия её закрывает (resolveRejected в writeDeal).
  const rejectedKey = {
    entity: ENTITY,
    pipedriveId: pd.pipedriveId,
    projectId,
    version: pd.updatedAt,
  }
  const { current, ...write } = await withRejectedIssue(
    ctx.db,
    rejectedKey,
    () =>
      withSyncProject(ctx.db, projectId, (trx) =>
        withIssues(trx, issues, () =>
          writeDeal(trx, ctx, projectId, pd, raw, issues, leaving, movedMark),
        ),
      ),
    DEAL_REJECTED,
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
 * тикет 16, ревью круга 1), проигравшая — в корзину вместе с нетронутой заглушкой. Заметки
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
      beforeLinkCheck: async (trx, loser) => {
        await resolveDealIssues(trx, loser)
        await resolveAccountIssues(trx, loser)
      },
      beforeTrash: async (trx, loser, winner) => {
        await trx
          .updateTable('task')
          .set({ deal_id: winner.id })
          .where('deal_id', '=', loser.id)
          .execute()
      },
      afterTrash: (trx, loser) => trashStub(trx, loser.primary_contact_id),
    },
    loserPipedriveId,
    winnerPipedriveId,
    projects,
  )
}
