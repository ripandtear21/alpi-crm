import type { Database } from '@alpi/db'
import {
  can,
  type PipelineAccess,
  pipelineAllowed,
  type RolePermissions,
  type Scope,
} from '@alpi/shared'
import { type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import { teamScopeIds, type Viewer } from '../roles/scope.ts'

// Охват сделок (spec.md, раздел 4; ответ владельца, пункт 33). Сделка видна (или доступна для
// изменения), если её ответственный — в охвате пользователя (roles/scope.ts: свои / команда /
// все) или у неё нет ответственного: общую очередь видит и может взять каждый с правом на
// сделки, независимо от охвата. Сделку очереди меняет так же каждый с правом «сделки:
// изменять» (решено без владельца — подтвердить): иначе тимлид не раздал бы очередь команде.
//
// Воронки роли (тикет crm-build/33): сделка в воронке, закрытой роли, вне любого охвата — и «все», и
// общей очереди. Правило одно и живёт здесь: функции берут сделку вместе с её воронкой, а
// воронки роли — из Viewer; оба поля обязательны, поэтому забытое место не собирается. Роли «все
// воронки» условие в запрос не добавляется.

/** Ответственный `owner` в охвате `scope` (без общей очереди и без воронок). */
export function ownerInScope(owner: RawBuilder<unknown>, scope: Scope, viewer: Viewer) {
  switch (scope) {
    case 'all':
      return sql<SqlBool>`true`
    // У ключа API (viewer.userId null) своих сделок и команды нет: только общая очередь.
    case 'own':
      return viewer.userId === null
        ? sql<SqlBool>`false`
        : sql<SqlBool>`${owner} = ${viewer.userId}`
    case 'team': {
      const ids = teamScopeIds(viewer)
      return ids.length === 0 ? sql<SqlBool>`false` : sql<SqlBool>`${owner} in (${sql.join(ids)})`
    }
  }
}

/** Условие «воронка `pipeline` открыта роли»; пустой список (роли нет) не открывает ни одной. */
export function pipelineInAccess(
  pipeline: RawBuilder<unknown>,
  access: PipelineAccess,
): RawBuilder<SqlBool> {
  if (access === 'all') return sql<SqlBool>`true`
  if (access.length === 0) return sql<SqlBool>`false`
  return sql<SqlBool>`${pipeline} in (${sql.join(access)})`
}

/**
 * Условие «сделка с id `dealId` стоит в воронке, закрытой роли» — для строк, которые ссылаются на
 * сделку (задача, уведомление, журнал): саму строку видно, а сделку называть нельзя. Стёртой сделки
 * и ссылки null условие не касается.
 */
export function dealInClosedPipeline(
  dealId: RawBuilder<unknown>,
  access: PipelineAccess,
): RawBuilder<SqlBool> {
  if (access === 'all') return sql<SqlBool>`false`
  return sql<SqlBool>`exists (select 1 from deal closed where closed.id = ${dealId}
    and not ${pipelineInAccess(sql.ref('closed.pipeline_id'), access)})`
}

/** Поля истории сделки, значение которых — id другой сделки: копия, допродажа, слияние. */
const DEAL_LINKS = ['copiedFromDealId', 'upsellOfDealId', 'mergedDealId', 'mergedIntoId']

/**
 * Условие «строка истории сделки `l` (change_log) не ссылается на сделку в воронке, закрытой роли» —
 * для ленты и истории сделки. Такой строки в ответе нет целиком: и пустая ссылка сказала бы, что
 * закрытая сделка есть.
 */
export function historyLinksOpenDeal(access: PipelineAccess): RawBuilder<SqlBool> {
  if (access === 'all') return sql<SqlBool>`true`
  // CASE: к uuid приводятся значения только этих полей.
  return sql<SqlBool>`case when l.field = any(${DEAL_LINKS}::text[])
    then not ${dealInClosedPipeline(sql`coalesce(l.after #>> '{}', l.before #>> '{}')::uuid`, access)}
    else true end`
}

/** Какие из сделок `ids` стоят в воронках, закрытых роли; роли «все воронки» — без запроса. */
export async function closedDealIds(
  db: Kysely<Database>,
  access: PipelineAccess,
  ids: readonly (string | null)[],
): Promise<ReadonlySet<string>> {
  const asked = [...new Set(ids.filter((id) => id !== null))]
  if (access === 'all' || asked.length === 0) return new Set()
  const rows = await db
    .selectFrom('deal')
    .select('id')
    // Массивом: параметров в запросе не больше 65 535, а у массовой операции сделок бывает больше.
    .where(sql<SqlBool>`id = any(${asked}::uuid[])`)
    .where(sql<SqlBool>`not ${pipelineInAccess(sql.ref('pipeline_id'), access)}`)
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Столбцы сделки, от которых зависит охват. */
export interface DealColumns {
  owner: RawBuilder<unknown>
  pipeline: RawBuilder<unknown>
}

/** Столбцы таблицы `deal` под именем `alias`. */
export function dealColumns(alias: 'deal' | 'd' = 'deal'): DealColumns {
  return { owner: sql.ref(`${alias}.owner_id`), pipeline: sql.ref(`${alias}.pipeline_id`) }
}

/**
 * Условие охвата сделок по столбцам `deal` (dealColumns): ответственный в охвате или сделка в общей
 * очереди, а её воронка открыта роли.
 */
export function dealInScope(deal: DealColumns, scope: Scope, viewer: Viewer): RawBuilder<SqlBool> {
  const owner =
    scope === 'all'
      ? undefined
      : sql<SqlBool>`(${deal.owner} is null or ${ownerInScope(deal.owner, scope, viewer)})`
  if (viewer.pipelines === 'all') return owner ?? sql<SqlBool>`true`
  const pipeline = pipelineInAccess(deal.pipeline, viewer.pipelines)
  return owner === undefined ? pipeline : sql<SqlBool>`(${owner} and ${pipeline})`
}

/**
 * Условие «сделка видна» по столбцам `deal`: dealInScope охвата чтения, а без права
 * «сделки: смотреть» — ни одной. Корзину и слитые сделки условие не трогает.
 */
export function dealReadPredicate(
  { permissions, viewer }: { permissions: RolePermissions; viewer: Viewer },
  deal: DealColumns = dealColumns(),
): RawBuilder<SqlBool> {
  if (!can(permissions, 'deals', 'view')) return sql<SqlBool>`false`
  return dealInScope(deal, permissions.scopes.deals.read, viewer)
}

/** Тот же охват в коде — для сделки, уже прочитанной из базы. */
export function dealAllowed(
  deal: { owner_id: string | null; pipeline_id: string },
  scope: Scope,
  viewer: Viewer,
): boolean {
  return (
    pipelineAllowed(viewer.pipelines, deal.pipeline_id) &&
    personInScope(deal.owner_id, scope, viewer)
  )
}

/**
 * Человек `userId` в охвате `scope` (null — общая очередь): кому отдают сделку и чьи сделки
 * передают. О самой сделке не отвечает — для неё dealAllowed: у неё есть ещё и воронка.
 */
export function personInScope(userId: string | null, scope: Scope, viewer: Viewer): boolean {
  if (scope === 'all' || userId === null) return true
  if (scope === 'own') return userId === viewer.userId
  return userId === viewer.userId || viewer.teamUserIds.includes(userId)
}
