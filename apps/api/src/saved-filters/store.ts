import type { Database } from '@alpi/db'
import {
  type BuiltinFilterKey,
  type ConditionEntity,
  type CustomFilterField,
  customFieldOf,
  FILTER_FIELDS,
  type FilterNode,
  groupParts,
  hasStandalone,
  isFilterGroup,
  parseAnyCustomRef,
  SAVED_FILTERS_LIST_LIMIT,
  type SavedFilterType,
  type SavedFilterVisibility,
} from '@alpi/shared'
import type { ExpressionBuilder, Kysely } from 'kysely'
import type { RequestActor } from '../api-keys/actor.ts'
import { likePattern, UUID } from '../contacts/http.ts'
import { teamIdsOf } from '../members/member-teams.ts'
import type { MemberAccess } from '../roles/access.ts'

// Сохранённые фильтры: кто видит и кто меняет (тикет crm-filters/04; .scratch/crm-filters/
// spec.md, «API», «Ключ API и видимость»). Одни функции для `/v1/filters`, старого пути
// `/v1/saved-filters` (legacy.ts, до тикета 08) и `filter_id` списков (тикет 05).
//
// Видимость (row-level security уже ограничила проектом):
// - фильтр с видимостью project — видят все участники и ключи проекта (стартовый фильтр без
//   автора всегда project — проверка базы saved_filter_authorless_project);
// - пользователь видит ещё свои фильтры и фильтры своей команды (team);
// - администратор проекта видит фильтры team любой команды проекта, а чужие личные фильтры
//   (пользователей и ключей) — нет (решение владельца 2026-12-05 «в», тикет crm-filters/31);
// - ключ API видит ещё свои фильтры (api_key_id — он); личные и командные фильтры
//   пользователей ключ не видит, фильтры других ключей с видимостью personal — тоже.
// Невидимый фильтр отвечает так же, как несуществующий: 404 FILTER_NOT_FOUND.
//
// Изменение и удаление (canEditFilter): администратор проекта — любой видимый; автор
// (пользователь или ключ) — свой личный всегда, общий (team, project) — пока у него есть право
// «общие фильтры» (shared_filters). Стартовый фильтр без автора (тикет crm-filters/29) —
// пользователь с «общими фильтрами» и ключ с «общими фильтрами» и охватом сделок «все».

/**
 * Кто смотрит фильтры: пользователь (с его командами в проекте и признаком администратора
 * проекта) или ключ API (команды нет; роль ключа-администратора видимость не расширяет).
 */
export type SavedFilterViewer =
  | { type: 'user'; userId: string; teamIds: readonly string[]; isAdmin: boolean }
  | { type: 'api_key'; apiKeyId: string }

/** Строка saved_filter, как её читают маршруты. */
export interface SavedFilterRow {
  id: string
  entity: SavedFilterType
  name: string
  visibility: SavedFilterVisibility
  team_id: string | null
  owner_id: string | null
  api_key_id: string | null
  builtin_key: BuiltinFilterKey | null
  source_pipedrive_id: number | null
  /** Дерево условий, как сохранено (packages/shared/src/filters). */
  filter: Record<string, unknown>
  /** Столбцы списка, сохранённые с фильтром (тикет crm-filters/23); null — без столбцов. */
  columns: string[] | null
  created_at: Date
  updated_at: Date
  updated_by: string | null
  updated_by_api_key_id: string | null
}

export const SAVED_FILTER_COLUMNS = [
  'id',
  'entity',
  'name',
  'visibility',
  'team_id',
  'owner_id',
  'api_key_id',
  'builtin_key',
  'source_pipedrive_id',
  'filter',
  'columns',
  'created_at',
  'updated_at',
  'updated_by',
  'updated_by_api_key_id',
] as const

/**
 * Смотрящий по автору запроса: у пользователя — его команды в текущем проекте и администратор
 * ли его роль.
 */
export async function savedFilterViewer(
  db: Kysely<Database>,
  actor: RequestActor,
): Promise<SavedFilterViewer> {
  if (actor.type === 'api_key') return { type: 'api_key', apiKeyId: actor.apiKeyId }
  // project_member и role под row-level security — участие и роль в текущем проекте.
  const row = await db
    .selectFrom('project_member as m')
    .leftJoin('role as r', (join) =>
      join.onRef('r.id', '=', 'm.role_id').onRef('r.project_id', '=', 'm.project_id'),
    )
    .select(['r.is_admin', teamIdsOf('m').as('team_ids')])
    .where('m.user_id', '=', actor.userId)
    .executeTakeFirst()
  return {
    type: 'user',
    userId: actor.userId,
    teamIds: row?.team_ids ?? [],
    isAdmin: row?.is_admin === true,
  }
}

/** Условие «фильтр виден смотрящему» (проект уже ограничила row-level security). */
function visibleTo(eb: ExpressionBuilder<Database, 'saved_filter'>, viewer: SavedFilterViewer) {
  if (viewer.type === 'api_key') {
    return eb.or([eb('visibility', '=', 'project'), eb('api_key_id', '=', viewer.apiKeyId)])
  }
  // Администратор — team любой команды проекта (проект ограничила row-level security).
  const ofTeam = viewer.isAdmin
    ? [eb('visibility', '=', 'team')]
    : viewer.teamIds.length === 0
      ? []
      : [eb.and([eb('visibility', '=', 'team'), eb('team_id', 'in', viewer.teamIds)])]
  return eb.or([eb('visibility', '=', 'project'), eb('owner_id', '=', viewer.userId), ...ofTeam])
}

/**
 * Фильтр `id` любой сущности, видимый смотрящему (для `filter_id` списков — тикет 05: сущность
 * сверяет вызывающий). null — фильтра нет, он не виден или `id` не UUID. `lock` — строка
 * блокируется до конца транзакции (изменение и удаление).
 */
export async function findVisibleFilter(
  db: Kysely<Database>,
  viewer: SavedFilterViewer,
  id: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<SavedFilterRow | null> {
  if (!UUID.test(id)) return null
  const query = db
    .selectFrom('saved_filter')
    .select(SAVED_FILTER_COLUMNS)
    .where('id', '=', id.toLowerCase())
    .where((eb) => visibleTo(eb, viewer))
  const row = await (lock ? query.forUpdate() : query).executeTakeFirst()
  return (row as SavedFilterRow | undefined) ?? null
}

/** Наибольший `source_pipedrive_id`: столбец — integer, большее значение база не принимает. */
export const SOURCE_PIPEDRIVE_ID_MAX = 2 ** 31 - 1

/**
 * Видимые смотрящему фильтры сущности `entity` по названию (стартовые — наравне со всеми); `q` —
 * поиск по названию без учёта регистра (% и _ — буквально); `pipedriveId` — только перенесённый
 * фильтр с этим id Pipedrive (не больше SOURCE_PIPEDRIVE_ID_MAX); не больше
 * SAVED_FILTERS_LIST_LIMIT.
 */
export async function listVisibleFilters(
  db: Kysely<Database>,
  viewer: SavedFilterViewer,
  entity: ConditionEntity,
  { q, pipedriveId }: { q?: string | undefined; pipedriveId?: number | undefined } = {},
): Promise<SavedFilterRow[]> {
  const text = q?.trim() ?? ''
  let query = db
    .selectFrom('saved_filter')
    .select(SAVED_FILTER_COLUMNS)
    .where('entity', '=', entity)
    .where((eb) => visibleTo(eb, viewer))
  if (text !== '') query = query.where('name', 'ilike', likePattern(text))
  if (pipedriveId !== undefined) query = query.where('source_pipedrive_id', '=', pipedriveId)
  return (await query
    .orderBy('name')
    .orderBy('id')
    .limit(SAVED_FILTERS_LIST_LIMIT)
    .execute()) as SavedFilterRow[]
}

/**
 * Может ли роль сохранять фильтры для чужой команды (и ключ API — с видимостью project, см.
 * setsProjectVisibility): право «общие фильтры» и охват сделок «все» (или администратор).
 */
export function sharesWithProject(access: MemberAccess): boolean {
  return (
    hasStandalone(access.permissions, 'shared_filters') &&
    (access.isAdmin || access.permissions.scopes.deals.read === 'all')
  )
}

/**
 * Может ли смотрящий сделать фильтр видимым всему проекту или убрать у него эту видимость
 * (решение владельца 2026-12-05, тикет crm-filters/41; spec.md, «Видимость фильтра проекта»):
 * пользователь — только администратор проекта с «общими фильтрами»; ключ API — как прежде, по
 * роли ключа (sharesWithProject).
 */
export function setsProjectVisibility(access: MemberAccess, viewer: SavedFilterViewer): boolean {
  return viewer.type === 'user'
    ? access.isAdmin && hasStandalone(access.permissions, 'shared_filters')
    : sharesWithProject(access)
}

/** Автор ли смотрящий: пользователь — по owner_id, ключ — по api_key_id. */
export function isFilterAuthor(
  viewer: SavedFilterViewer,
  row: Pick<SavedFilterRow, 'owner_id' | 'api_key_id'>,
): boolean {
  return viewer.type === 'user'
    ? row.owner_id === viewer.userId
    : row.api_key_id === viewer.apiKeyId
}

/**
 * Фильтр без автора — стартовый, пока его не сделали личным или командным (проверки базы
 * saved_filter_one_owner, saved_filter_authorless_project).
 */
export const isAuthorless = (row: Pick<SavedFilterRow, 'owner_id' | 'api_key_id'>) =>
  row.owner_id === null && row.api_key_id === null

/** Может ли смотрящий с ролью `access` изменить и удалить видимый ему фильтр `row`. */
export function canEditFilter(
  access: MemberAccess,
  viewer: SavedFilterViewer,
  row: Pick<SavedFilterRow, 'owner_id' | 'api_key_id' | 'visibility'>,
): boolean {
  if (access.isAdmin) return true
  if (isAuthorless(row)) {
    // Стартовый фильтр без автора (он всегда project): пользователь — с «общими фильтрами»,
    // ключ — ещё и с охватом сделок «все», как для создания фильтра project (spec.md, «API»).
    return viewer.type === 'user'
      ? hasStandalone(access.permissions, 'shared_filters')
      : sharesWithProject(access)
  }
  if (!isFilterAuthor(viewer, row)) return false
  return row.visibility === 'personal' || hasStandalone(access.permissions, 'shared_filters')
}

/**
 * Путь первого условия со значением «я» у поля-пользователя (системного или пользовательского)
 * в разобранном дереве (parseFilter) — `.and.0.value`; null — «я» нет. У ключа API «я» нет.
 */
export function pathOfMe(
  entity: ConditionEntity,
  node: FilterNode,
  custom: readonly CustomFilterField[],
  path = '',
): string | null {
  if (isFilterGroup(node)) {
    const { op, items } = groupParts(node)
    for (const [index, item] of items.entries()) {
      const found = pathOfMe(entity, item, custom, `${path}.${op}.${index}`)
      if (found !== null) return found
    }
    return null
  }
  const ref = parseAnyCustomRef(node.field)
  const fields: Record<string, { type: string }> = FILTER_FIELDS[entity]
  const type = ref ? customFieldOf(custom, node.field)?.type : fields[node.field]?.type
  if (type !== 'user') return null
  const values: unknown[] = Array.isArray(node.value) ? node.value : [node.value]
  return values.includes('me') ? `${path}.value` : null
}
