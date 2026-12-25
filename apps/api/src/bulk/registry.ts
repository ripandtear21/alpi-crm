import type { Database } from '@alpi/db'
import {
  type Action,
  type BulkRecordCode,
  can,
  hasStandalone,
  type Resource,
  type RolePermissions,
  type StandalonePermission,
} from '@alpi/shared'
import type { Kysely, Transaction } from 'kysely'
import type { OperationDescription } from '../history/operation.ts'
import type { MemberAccess } from '../roles/access.ts'
import type { Viewer } from '../roles/scope.ts'
import type { TimeZones } from '../time-zone/zones.ts'

// Реестр массовых действий (тикет crm-deals/04). Каркас (runner.ts) разворачивает выбор, режет
// записи на порции, на каждой порции заново читает роль инициатора и проверяет права; действие
// отвечает только за свои записи: какие попадают под фильтр, какие в охвате, что сделать с
// одной записью. Конкретные действия (архив, передача, смена этапа, удаление) регистрируют
// тикеты 09 и 12 эпика crm-deals. Право запуска и продолжения — bulkAllowed ниже: его
// проверяют и маршрут запуска, и каждая порция.

/** С чем действие работает: инициатор и его права на момент текущей порции. */
export interface BulkContext {
  bulkJobId: string
  projectId: string
  initiatorId: string
  access: MemberAccess
  viewer: Viewer
  /** Параметры действия из запроса запуска (новый ответственный, этап…). */
  params: Record<string, unknown>
  /**
   * Пояс проекта и личный пояс инициатора на момент запуска (`bulk_job.time_zone`, тикет
   * crm-build/34), прочитанные один раз на порцию; null — своего дня у него нет, действует пояс
   * проекта. Его настройка при выполнении не читается.
   */
  zones: TimeZones | null
}

/** Ошибка действия по одной записи: запись не меняется, код и текст идут в журнал операции. */
export class BulkRecordError extends Error {
  /** Код с текстом на экране (@alpi/shared, BULK_RECORD_CODES). */
  readonly code: BulkRecordCode

  constructor(code: BulkRecordCode, message?: string) {
    super(message ?? code)
    this.name = 'BulkRecordError'
    this.code = code
  }
}

/**
 * Фильтр выбора больше не годится правам инициатора на момент старта: например, поле условия
 * с запуска ушло в архив или стало скрытым (тикет crm-fields/07). Каркас останавливает операцию
 * целиком (`FILTER_UNAVAILABLE`) и не трогает ни одной записи: повтор задачи этого не исправит,
 * а выбор без условия был бы шире заказанного.
 */
export class BulkSelectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BulkSelectionError'
  }
}

/** SQLSTATE «мешает одновременная транзакция»: взаимная блокировка и ошибка сериализации. */
const CONCURRENCY_FAILURES: readonly unknown[] = ['40P01', '40001']

/**
 * Записи помешала одновременная транзакция (тикет crm-build/25): сама запись ни в чём не виновата,
 * и это не её отказ. Каркас и откат пробрасывают такую ошибку, порция откатывается целиком, и её
 * повторяет очередь. Годится и ошибка базы, и её копия в результате задачи pg-boss.
 */
export function isConcurrencyFailure(error: unknown): boolean {
  return CONCURRENCY_FAILURES.includes((error as { code?: unknown } | null | undefined)?.code)
}

/**
 * Отказ в запуске: текст для `detail` ответа или ещё и код причины (`details.code`), если экран
 * объясняет её сам (тикет crm-deals/29).
 */
export type BulkProblem = string | { code: BulkRecordCode; detail: string }

/** Массовое действие. Все методы получают транзакцию проекта: RLS показывает только его строки. */
export interface BulkAction {
  /**
   * Право части системы, без которого действие не запускается и не продолжается. Нет его и нет
   * `authorize` — действие не разрешено никому.
   */
  requires?: { resource: Resource; action: Action }
  /**
   * Своя проверка права на запуск и продолжение вместо `requires`, `standalone` и `alsoRequires`:
   * откат (тикет crm-history/03) откатывает записи разных видов, право на каждую проверяет сам.
   */
  authorize?(permissions: RolePermissions): boolean
  /**
   * Только внутреннее: запускает свой модуль (откат — движок отката), общий маршрут
   * `POST /v1/bulk-jobs` такого действия «не знает» (UNKNOWN_ACTION).
   */
  internal?: true
  /**
   * Отдельное право вместо «массовых операций» (`bulk_operations`) — при запуске и на каждой
   * порции. Передаче сделок участника хватает «передачи сделок» (тикет 09): у тимлида нет
   * массовых операций, а передавать сделки своей команды он может. Решено без владельца —
   * подтвердить.
   */
  standalone?: StandalonePermission
  /**
   * Отдельное право сверх «массовых операций» (или `standalone`): массовая передача сделок из
   * списка (тикет 12) требует и «массовые операции», и «передачу сделок».
   */
  alsoRequires?: StandalonePermission
  /**
   * Проверка параметров и фильтра при запуске: отказ — 400, null — годится. `db` —
   * транзакция проекта запроса, `permissions` — роль инициатора: по ним фильтр проверяется
   * с каталогом пользовательских полей, которые инициатор видит.
   */
  validate?(input: {
    params: Record<string, unknown>
    filter?: Record<string, unknown>
    db: Kysely<Database>
    projectId: string
    permissions: RolePermissions
  }): BulkProblem | null | Promise<BulkProblem | null>
  /** id записей по фильтру, в порядке обработки. */
  select(
    trx: Transaction<Database>,
    filter: Record<string, unknown>,
    ctx: BulkContext,
  ): Promise<string[]>
  /**
   * Какие из `ids` инициатор может менять: охват изменений его текущей роли. Здесь же действие
   * блокирует записи порции — все сразу, по порядку id, до первой записи (тикет crm-build/25):
   * `apply` идёт в порядке выбора, и блокировки по одной сцеплялись бы с тем, кто идёт по id.
   */
  inScope(
    trx: Transaction<Database>,
    ids: readonly string[],
    ctx: BulkContext,
  ): Promise<ReadonlySet<string>>
  /**
   * Изменить одну запись. Исключение откатывает только эту запись, остальные идут дальше; кроме
   * взаимной блокировки и ошибки сериализации (isConcurrencyFailure) — они откатывают порцию.
   */
  apply(trx: Transaction<Database>, id: string, ctx: BulkContext): Promise<void>
  /**
   * Описание операции истории для порции (тикет crm-history/03): откат описывает себя операцией
   * `undo`. Нет метода — операция `bulk` с одним id на всю массовую операцию.
   */
  operation?(trx: Transaction<Database>, job: BulkJobInfo): Promise<OperationDescription>
  /** После последней порции (`done`), в её транзакции: итог действия (откат — журнал). */
  finish?(trx: Transaction<Database>, job: BulkJobInfo): Promise<void>
  /**
   * Записи порции, которые каркас не дал менять (`PERMISSION_DENIED` — у инициатора нет права на
   * действие или участия, `OUT_OF_SCOPE` — вне `inScope`): действие записывает их само (откат —
   * в свой отчёт с NO_PERMISSION), и в журнал ошибок операции они не идут. Нет метода — журнал.
   */
  denied?(
    trx: Transaction<Database>,
    ids: readonly string[],
    code: 'PERMISSION_DENIED' | 'OUT_OF_SCOPE',
    job: BulkJobInfo,
  ): Promise<void>
}

/** Начало кодов массовых действий с задачами (tasks/bulk.ts); записи остальных действий — сделки. */
export const TASK_ACTION_PREFIX = 'tasks.'

export const isTaskAction = (action: string): boolean => action.startsWith(TASK_ACTION_PREFIX)

/** Массовая операция для `operation` и `finish`. */
export interface BulkJobInfo {
  bulkJobId: string
  projectId: string
  initiatorId: string
  params: Record<string, unknown>
}

/** Разрешено ли действие правами `permissions`: отдельное право, право части системы, ещё одно. */
export function bulkAllowed(permissions: RolePermissions, action: BulkAction): boolean {
  if (action.authorize) return action.authorize(permissions)
  return (
    action.requires !== undefined &&
    hasStandalone(permissions, action.standalone ?? 'bulk_operations') &&
    (action.alsoRequires === undefined || hasStandalone(permissions, action.alsoRequires)) &&
    can(permissions, action.requires.resource, action.requires.action)
  )
}

/** Код действия («раздел.действие») → действие. */
export type BulkActionRegistry = ReadonlyMap<string, BulkAction>

/**
 * Пустой реестр — для приложения без очереди (NO_BULK). Действия API собирает index.ts:
 * передача сделок (тикет 09), остальные добавляет тикет 12 эпика crm-deals.
 */
export const NO_BULK_ACTIONS: BulkActionRegistry = new Map()
