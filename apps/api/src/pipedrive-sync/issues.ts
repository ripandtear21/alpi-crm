import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { sqlState } from '../roles/roles.ts'
import {
  notNewerThan,
  type PipedriveIssue,
  type PipedriveIssueKey,
  raiseIssue,
  resolveIssue,
} from './links.ts'

// Проблемы прохода записи копии (тикет crm-pipedrive-sync/29): запись копии в транзакции
// проекта собирает, какие проблемы открыть и какие закрыть, и они открываются и закрываются в
// конце той же транзакции (withIssues; тикет 31): процесс, прерванный между записью и проблемой,
// оставил бы запись без следа о том, чего ей не хватает, — повтор той же версии её уже не пишет.
// Отказ, который откатил запись, поднимает проблему своей транзакцией (withRejectedIssue). Общее у
// всех сущностей записи (организации и контакты — тикет 09, сделки — 11).

/** Проблема: связанной записи (организации контакта; контакта, этапа… сделки) ещё нет в проекте. */
export const PENDING_LINK = 'PENDING_LINK'

/**
 * Список сделок или персон Pipedrive (LIST_ENTITY) пришёл неполным: удалять по нему нельзя, а новая запись
 * без видимых сделок ждёт (projectTargets, contacts.ts). Снимает полный список или сверка, в которой человек
 * подтвердил удаление (CONFIRM_DELETIONS, reconcile.ts).
 */
export const INCOMPLETE_LIST = 'INCOMPLETE_LIST'
export const LIST_ENTITY = 'list'

/**
 * Ночной сверке не хватило места на диске сервера для временных файлов (reconcile-files.ts). Снимает её
 * следующая сверка, которой места хватило.
 */
export const NO_DISK_SPACE = 'NO_DISK_SPACE'
export const DISK_ENTITY = 'disk'

/**
 * Проблемы меток сделки (тикет 24, labels.ts): у сделки в Pipedrive больше 100 меток; метки нет в
 * справочнике проекта (она же у контакта — contacts.ts, тикет 36). Здесь, а не в labels.ts: сделка (deals.ts) закрывает их вместе со своими,
 * когда копия ушла в корзину, слита или записана.
 */
export const DEAL_LABEL_LIMIT = 'DEAL_LABEL_LIMIT'
export const PENDING_LABEL = 'PENDING_LABEL'

/**
 * Проблемы прохода записи: открыть и закрыть вместе с ней. Проблемы о несопоставленных
 * полях (UNMAPPED_FIELD) вызывающий кладёт в `raise` сам (`unmappedFieldIssues`, fields.ts).
 */
export interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
  /**
   * Версия записи Pipedrive прохода (`update_time`; тикет 16): проблемы без своей `version`
   * открываются и закрываются с ней — старая версия не закрывает проблему более новой.
   */
  version?: Date | null
}

export const newIssues = (version: Date | null = null): PendingIssues => ({
  raise: [],
  resolve: [],
  version,
})

/** Проблемы прохода: сначала закрываются, потом открываются. `db` — и транзакция (raiseIssue). */
export async function flushIssues(db: Kysely<Database>, issues: PendingIssues): Promise<void> {
  const version = issues.version ?? null
  for (const key of issues.resolve) await resolveIssue(db, { version, ...key })
  for (const issue of issues.raise) await raiseIssue(db, { version, ...issue })
}

/** Запись копии `fn` и её проблемы `issues` — одной транзакцией `trx`. */
export async function withIssues<T>(
  trx: Transaction<Database>,
  issues: PendingIssues,
  fn: () => Promise<T>,
): Promise<T> {
  const result = await fn()
  await flushIssues(trx, issues)
  return result
}

/**
 * Свои SQLSTATE триггеров базы об одной записи и проблема, которой отказ виден администратору
 * (тикет 21): открытая сделка на удалённом этапе (DL001) и причина проигрыша в архиве (DL002) —
 * 0010_deals; товар в архиве (DP001) — 0011_products. Запись с таким отказом не пишется
 * (ошибка одной записи, `failed` итога — entities.ts) и поднимает блокирующую проблему в проекте,
 * куда писалась; удачная запись той же копии проблему закрывает (`resolveRejected`).
 */
export const REJECTED_ISSUES = {
  DL001: 'STAGE_DELETED',
  DL002: 'LOST_REASON_ARCHIVED',
  DP001: 'PRODUCT_ARCHIVED',
} as const

type RejectedState = keyof typeof REJECTED_ISSUES

/**
 * База не приняла новую версию сделки целиком — например, значение поля нарушает ограничение (тикет 48).
 * В проблеме только номер сделки, код ошибки — в журнале.
 */
export const DEAL_REJECTED = 'DEAL_REJECTED'
/** Проблемы отказа базы у сделки: триггера (DL001, DL002) и любого другого. */
export const DEAL_REJECTED_ISSUES = [
  REJECTED_ISSUES.DL001,
  REJECTED_ISSUES.DL002,
  DEAL_REJECTED,
] as const
/** Проблема отказа триггера у строк товаров сделки (DP001). */
export const PRODUCT_ARCHIVED = REJECTED_ISSUES.DP001
/** Сущность проблем строк товаров сделки: `pipedrive_id` у неё — id сделки (deal-products.ts). */
export const DEAL_PRODUCT_ENTITY = 'deal_product'
/**
 * Сущность проблем участников сделки: `pipedrive_id` — тоже id сделки; она же — тип ссылки строки
 * участника (deal-participants.ts).
 */
export const PARTICIPANT_ENTITY = 'deal_participant'

/** Код проблемы отказа триггера (REJECTED_ISSUES) по ошибке записи; другая ошибка — null. */
export function rejectedIssueCode(error: unknown): string | null {
  const state = sqlState(error)
  return typeof state === 'string' && Object.hasOwn(REJECTED_ISSUES, state)
    ? REJECTED_ISSUES[state as RejectedState]
    : null
}

/**
 * Ошибка одной записи, а не загрузки: данные не той формы (разбор pd-schema.ts), отказ
 * ограничения базы (SQLSTATE классов 22 и 23) или триггера о данных записи
 * (REJECTED_ISSUES). Общий P0001 (`raise exception` без кода — права, инварианты проекта) сюда не
 * входит: он не о данных записи и повторился бы на каждой. Её код — для итога; текста ошибки в итоге
 * нет: в DETAIL базы бывают значения записи.
 */
export function recordErrorCode(error: unknown): string | null {
  const code = sqlState(error)
  if (typeof code === 'string') {
    if (/^(22|23)[0-9A-Z]{3}$/.test(code) || rejectedIssueCode(error) !== null) return code
  }
  if (
    error instanceof Error &&
    /^Pipedrive .*(запись не той формы|нет update_time)/.test(error.message)
  ) {
    return 'FORMAT'
  }
  return null
}

/**
 * Запись копии `fn` (транзакция `withSyncProject`) с проблемой отказа триггера: отказ
 * (REJECTED_ISSUES) — блокирующая проблема `key` в проекте записи своей транзакцией (запись уже
 * откатилась), и ошибка идёт дальше — в `failed` итога, как раньше. Другая ошибка записи
 * (recordErrorCode) поднимает проблему `other`, если она задана. Остальное — как есть.
 */
export async function withRejectedIssue<T>(
  db: Kysely<Database>,
  key: Omit<PipedriveIssueKey, 'code'>,
  fn: () => Promise<T>,
  other: string | null = null,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const code = rejectedIssueCode(error) ?? (recordErrorCode(error) === null ? null : other)
    if (code !== null) await raiseIssue(db, { ...key, code, blocking: true })
    throw error
  }
}

/**
 * Закрывает проблемы отказа базы (REJECTED_ISSUES, DEAL_REJECTED) копии `pipedriveId` сущности `entity` в
 * проекте транзакции записи `trx` — после удачной записи, одним запросом в той же транзакции
 * (откатится запись — останется и проблема). С версией — только проблемы не новее её.
 */
export async function resolveRejected(
  trx: Transaction<Database>,
  projectId: string,
  entity: string,
  pipedriveId: number | string,
  version: Date | null = null,
): Promise<void> {
  await trx
    .updateTable('pipedrive_issue')
    .set({ resolved_at: sql`now()` })
    .where('project_id', '=', projectId)
    .where('entity', '=', entity)
    .where('pipedrive_id', '=', String(pipedriveId))
    .where('code', 'in', [...Object.values(REJECTED_ISSUES), DEAL_REJECTED])
    .where('resolved_at', 'is', null)
    .where(notNewerThan(version))
    .execute()
}
