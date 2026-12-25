import {
  availableFilterColumns,
  type ConditionEntity,
  can,
  type FilterGroup,
  hasStandalone,
  parseFilter,
  parseFilterColumns,
  type SavedFilterResponse,
  type SavedFiltersErrorCode,
  type SavedFilterType,
  type SavedFilterVisibility,
  withoutUnavailable,
} from '@alpi/shared'
import { sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { type Ctx, type Outcome, ok, refuse } from '../contacts/http.ts'
import { UNKNOWN_FILTER_CURRENCY, unknownFilterCurrency } from '../currencies/store.ts'
import { closedRefs } from '../filters/closed-refs.ts'
import { type CatalogField, loadConditionCatalog } from '../filters/custom.ts'
import { requestAccess } from '../middleware/permissions.ts'
import type { MemberAccess } from '../roles/access.ts'
import {
  canEditFilter,
  findVisibleFilter,
  isAuthorless,
  pathOfMe,
  SAVED_FILTER_COLUMNS,
  type SavedFilterRow,
  type SavedFilterViewer,
  savedFilterViewer,
  setsProjectVisibility,
  sharesWithProject,
} from './store.ts'

// Создание, изменение, удаление и ответ сохранённого фильтра (тикет crm-filters/04;
// .scratch/crm-filters/spec.md, «API»). Одни функции для `/v1/filters` (routes.ts) и старого
// пути `/v1/saved-filters` (legacy.ts). Видимость и права — store.ts.
//
// - Сохранить personal может каждый, кто видит список сущности; team — с правом «общие
//   фильтры» и только для своих команд, для чужой — ещё и с охватом сделок «все»; project — только
//   администратор (тикет crm-filters/41, решение владельца 2026-12-05). Он же один снимает
//   видимость project; руководителю и тимлиду — 403.
// - Ключ API: personal — только для себя, project — с «общими фильтрами» и охватом сделок «все»
//   роли ключа; team — 422 NO_TEAM (команды у ключа нет); значение «я» в условиях — 400 (у ключа
//   «я» нет).
// - Условие по пользовательскому полю, которого смотрящий не видит, — 422 CUSTOM_FIELD_UNKNOWN;
//   в ответе — без условий по недоступным полям и о закрытых роли воронках, этапах и сделках
//   (тикет crm-build/33), их число — `unavailableConditions`.
// - PATCH с видимостью и командой, как сохранены, права на видимость не проверяет (тикет
//   crm-filters/31): название и условия фильтра project меняет и тимлид. Смена видимости — как
//   при создании, а с project на другую — как постановка project.
// - Стартовый фильтр без автора (тикет crm-filters/29) меняют и удаляют по правилу общих
//   фильтров (canEditFilter); новой видимости personal или team автором становится тот, кто
//   меняет.
// - Журнал проекта (audit_log): создание, изменение и удаление общего (team, project) фильтра и
//   фильтра ключа — с автором запроса. Событий нет (spec.md, «API»).
// - Все проверки — до первой записи: ответ 4xx фиксирует транзакцию запроса.

export type Result<T> = Outcome<T, SavedFiltersErrorCode>

/** Автор запроса в проекте: транзакция, роль и смотрящий. */
export interface FilterRequest {
  c: Ctx
  access: MemberAccess
  viewer: SavedFilterViewer
}

export const invalid = (path: string, message?: string) =>
  refuse(400, 'INVALID_FILTER', { path, ...(message ? { message } : {}) })
export const filterNotFound = () => refuse(404, 'FILTER_NOT_FOUND')
const denied = () => refuse(403, 'PERMISSION_DENIED')

/** Роль и смотрящий автора запроса; роли нет (участие пропало) — 403. */
export async function filterRequest(c: Ctx): Promise<Result<FilterRequest>> {
  const access = await requestAccess(c)
  if (!access) return denied()
  return ok({ c, access, viewer: await savedFilterViewer(c.get('db'), c.get('actor')) })
}

/**
 * Право «смотреть» список сущности (сделки, контакты, организации, задачи — тикет
 * crm-filters/17) — нужно для любых её сохранённых фильтров.
 */
export const canViewList = (req: FilterRequest, entity: SavedFilterType) =>
  can(req.access.permissions, entity, 'view')

/**
 * Пользовательские поля фильтра сущности `entity`, видимые роли автора запроса; у задач — поля
 * сделки, контакта и организации задачи (loadConditionCatalog).
 */
const catalogOf = (req: FilterRequest, entity: ConditionEntity) =>
  loadConditionCatalog(req.c.get('db'), req.access.permissions, entity)

/**
 * Видимый фильтр с правом смотреть список его сущности: невидимый — 404, без права — 403.
 * `lock` — для изменения и удаления.
 */
export async function readableFilter(
  req: FilterRequest,
  id: string,
  lock = false,
): Promise<Result<{ row: SavedFilterRow; entity: ConditionEntity }>> {
  const row = await findVisibleFilter(req.c.get('db'), req.viewer, id, { lock })
  if (!row) return filterNotFound()
  if (!canViewList(req, row.entity)) return denied()
  return ok({ row, entity: row.entity })
}

/** Разбор дерева условий: путь ошибки — `conditions…`; у ключа API «я» — 400. */
async function parseConditions(
  req: FilterRequest,
  entity: ConditionEntity,
  input: unknown,
): Promise<Result<FilterGroup>> {
  const custom = await catalogOf(req, entity)
  const parsed = parseFilter(entity, input, custom)
  if (!parsed.ok) {
    const unknown = parsed.error.unknownCustomField
    return unknown === undefined
      ? invalid(`conditions${parsed.error.path}`, parsed.error.message)
      : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: unknown })
  }
  const currency = await unknownFilterCurrency(req.c.get('db'), entity, parsed.filter)
  if (currency !== null) return invalid(`conditions${currency}`, UNKNOWN_FILTER_CURRENCY)
  if (req.viewer.type === 'api_key') {
    const me = pathOfMe(entity, parsed.filter, custom)
    if (me !== null) return invalid(`conditions${me}`, 'значения «я» у ключа API нет')
  }
  return ok(parsed.filter)
}

/**
 * Столбцы фильтра (тикет crm-filters/23): строка JSON для базы или null. Чужой или незнакомый
 * ключ — 400 с путём `columns…`; пользовательское поле не из каталога автора запроса (другой
 * сущности, в архиве, скрыто от роли) — 422 CUSTOM_FIELD_UNKNOWN, как у условий.
 */
async function parseColumns(
  req: FilterRequest,
  entity: SavedFilterType,
  input: unknown,
): Promise<Result<string | null>> {
  const custom = input === null ? [] : await catalogOf(req, entity)
  const parsed = parseFilterColumns(entity, input, custom)
  if (parsed.ok) return ok(parsed.columns === null ? null : JSON.stringify(parsed.columns))
  return parsed.unknownCustomField === undefined
    ? invalid(parsed.path, parsed.message)
    : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: parsed.unknownCustomField })
}

/**
 * Команда фильтра с видимостью team: любая своя — с «общими фильтрами»; не названа — первая из
 * своих, та же, что в `teamId` у `GET /project/access` (тикет crm-build/30); чужая — ещё и
 * с охватом сделок «все», и она должна быть в проекте. У ключа команды нет — 422 NO_TEAM.
 */
async function teamFor(req: FilterRequest, requested: string | undefined): Promise<Result<string>> {
  if (req.viewer.type === 'api_key') return refuse(422, 'NO_TEAM', { path: 'teamId' })
  if (!hasStandalone(req.access.permissions, 'shared_filters')) return denied()
  const own = req.viewer.teamIds
  const chosen = requested === undefined ? own[0] : requested.toLowerCase()
  if (chosen === undefined) return refuse(422, 'NO_TEAM', { path: 'teamId' })
  if (own.includes(chosen)) return ok(chosen)
  if (!sharesWithProject(req.access)) return denied()
  const team = await req.c
    .get('db')
    .selectFrom('team')
    .select('id')
    .where('id', '=', chosen)
    .executeTakeFirst()
  return team ? ok(team.id) : refuse(422, 'TEAM_NOT_FOUND', { path: 'teamId' })
}

/** Видимость и команда, которые автор запроса вправе задать. */
async function placement(
  req: FilterRequest,
  visibility: SavedFilterVisibility,
  teamId: string | undefined,
): Promise<Result<string | null>> {
  if (visibility !== 'team' && teamId !== undefined) return invalid('teamId')
  if (visibility === 'personal') return ok(null)
  if (visibility === 'project') {
    return setsProjectVisibility(req.access, req.viewer) ? ok(null) : denied()
  }
  return teamFor(req, teamId)
}

/** Пишется ли изменение фильтра в журнал: общий (до или после) или фильтр ключа. */
const logged = (row: Pick<SavedFilterRow, 'visibility' | 'api_key_id'>) =>
  row.visibility !== 'personal' || row.api_key_id !== null

const brief = (row: Pick<SavedFilterRow, 'name' | 'entity' | 'visibility' | 'team_id'>) => ({
  name: row.name,
  type: row.entity,
  visibility: row.visibility,
  teamId: row.team_id,
})

const editor = (viewer: SavedFilterViewer) =>
  viewer.type === 'user'
    ? { updated_by: viewer.userId, updated_by_api_key_id: null }
    : { updated_by: null, updated_by_api_key_id: viewer.apiKeyId }

export interface CreateInput {
  type: SavedFilterType
  name: string
  visibility: SavedFilterVisibility
  teamId?: string
  conditions: unknown
  /** Столбцы списка (тикет crm-filters/23): массив ключей или null. */
  columns?: unknown
}

/** Новый фильтр автора запроса (пользователь или ключ). */
export async function createFilter(
  req: FilterRequest,
  input: CreateInput,
): Promise<Result<SavedFilterRow>> {
  const entity = input.type
  if (!canViewList(req, entity)) return denied()
  const conditions = await parseConditions(req, entity, input.conditions)
  if (!conditions.ok) return conditions
  const columns = await parseColumns(req, entity, input.columns ?? null)
  if (!columns.ok) return columns
  const teamId = await placement(req, input.visibility, input.teamId)
  if (!teamId.ok) return teamId
  const row = (await req.c
    .get('db')
    .insertInto('saved_filter')
    .values({
      project_id: req.c.get('projectId'),
      entity,
      name: input.name,
      visibility: input.visibility,
      team_id: teamId.value,
      owner_id: req.viewer.type === 'user' ? req.viewer.userId : null,
      api_key_id: req.viewer.type === 'api_key' ? req.viewer.apiKeyId : null,
      filter: JSON.stringify(conditions.value),
      columns: columns.value,
    })
    .returning(SAVED_FILTER_COLUMNS)
    .executeTakeFirstOrThrow()) as SavedFilterRow
  if (logged(row)) {
    await recordInRequest(req.c, {
      action: 'saved_filter.created',
      entity: { type: 'saved_filter', id: row.id },
      details: { after: brief(row) },
    })
  }
  return ok(row)
}

export interface PatchInput {
  name?: string
  visibility?: SavedFilterVisibility
  teamId?: string
  conditions?: unknown
  /** Новые столбцы; null — снять. */
  columns?: unknown
}

/** Видимый фильтр, который автор запроса вправе менять и удалять. */
async function writableFilter(req: FilterRequest, id: string) {
  const found = await readableFilter(req, id, true)
  if (!found.ok) return found
  if (!canEditFilter(req.access, req.viewer, found.value.row)) return denied()
  return found
}

/** Меняет переданные поля фильтра; без изменений — фильтр как есть, без записи. */
export async function updateFilter(
  req: FilterRequest,
  id: string,
  input: PatchInput,
): Promise<Result<SavedFilterRow>> {
  const found = await writableFilter(req, id)
  if (!found.ok) return found
  const { row, entity } = found.value
  const set: {
    name?: string
    filter?: string
    columns?: string | null
    visibility?: SavedFilterVisibility
    team_id?: string | null
    owner_id?: string
    api_key_id?: string
  } = {}
  if (input.name !== undefined && input.name !== row.name) set.name = input.name
  if (input.conditions !== undefined) {
    const conditions = await parseConditions(req, entity, input.conditions)
    if (!conditions.ok) return conditions
    set.filter = JSON.stringify(conditions.value)
  }
  if (input.columns !== undefined) {
    const columns = await parseColumns(req, entity, input.columns)
    if (!columns.ok) return columns
    if (columns.value !== (row.columns === null ? null : JSON.stringify(row.columns))) {
      set.columns = columns.value
    }
  }
  const visibility = input.visibility ?? row.visibility
  // У фильтра ключа команды нет, кто бы его ни менял (администратор-пользователь тоже):
  // иначе запись упала бы на ограничении базы saved_filter_api_key_visibility (500).
  if (row.api_key_id !== null && visibility === 'team') {
    return refuse(422, 'NO_TEAM', { path: 'visibility' })
  }
  // Видимость и команда, совпадающие с сохранёнными, — не изменение: права на них не
  // проверяются, запрос идёт по canEditFilter (тикет crm-filters/31: форма «Зберегти» шлёт
  // видимость всегда, и тимлид с «общими фильтрами» иначе получал 403 на фильтре project).
  // Команда не названа — остаётся прежней.
  const sameTeam = input.teamId === undefined || input.teamId.toLowerCase() === row.team_id
  const unchanged = visibility === row.visibility && sameTeam
  if (!unchanged && (input.visibility !== undefined || input.teamId !== undefined)) {
    // Снять видимость project — то же право, что поставить её (тикет crm-filters/41).
    const leavesProject = row.visibility === 'project' && visibility !== 'project'
    if (leavesProject && !setsProjectVisibility(req.access, req.viewer)) {
      return denied()
    }
    const teamId = await placement(req, visibility, input.teamId)
    if (!teamId.ok) return teamId
    if (visibility !== row.visibility || teamId.value !== row.team_id) {
      set.visibility = visibility
      set.team_id = teamId.value
    }
    // Стартовому фильтру без автора (тикет crm-filters/29) видимость personal или team нужна с
    // автором: им становится тот, кто меняет. Видимость и команду уже проверил placement().
    if (set.visibility !== undefined && set.visibility !== 'project' && isAuthorless(row)) {
      if (req.viewer.type === 'user') set.owner_id = req.viewer.userId
      else set.api_key_id = req.viewer.apiKeyId
    }
  }
  if (Object.keys(set).length === 0) return ok(row)

  const updated = (await req.c
    .get('db')
    .updateTable('saved_filter')
    .set({ ...set, ...editor(req.viewer), updated_at: sql`now()` })
    .where('id', '=', row.id)
    .returning(SAVED_FILTER_COLUMNS)
    .executeTakeFirstOrThrow()) as SavedFilterRow
  if (logged(row) || logged(updated)) {
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}
    if (set.name !== undefined) {
      before.name = row.name
      after.name = updated.name
    }
    if (set.visibility !== undefined) {
      before.visibility = row.visibility
      after.visibility = updated.visibility
      before.teamId = row.team_id
      after.teamId = updated.team_id
    }
    if (set.owner_id !== undefined || set.api_key_id !== undefined) {
      before.ownerId = row.owner_id
      after.ownerId = updated.owner_id
      before.apiKeyId = row.api_key_id
      after.apiKeyId = updated.api_key_id
    }
    await recordInRequest(req.c, {
      action: 'saved_filter.updated',
      entity: { type: 'saved_filter', id: row.id },
      details: {
        name: updated.name,
        before,
        after,
        ...(set.filter === undefined ? {} : { conditionsChanged: true }),
        ...(set.columns === undefined ? {} : { columnsChanged: true }),
      },
    })
  }
  return ok(updated)
}

/** Удаляет фильтр окончательно; «Обране» и закреплённые уходят каскадом. */
export async function deleteFilter(req: FilterRequest, id: string): Promise<Result<null>> {
  const found = await writableFilter(req, id)
  if (!found.ok) return found
  const { row } = found.value
  await req.c.get('db').deleteFrom('saved_filter').where('id', '=', row.id).execute()
  if (logged(row)) {
    await recordInRequest(req.c, {
      action: 'saved_filter.deleted',
      entity: { type: 'saved_filter', id: row.id },
      details: { before: brief(row) },
    })
  }
  return ok(null)
}

/** Отметки пользователя сессии: в «Обране» и закреплённые; у ключа — null (полей нет). */
async function marksOf(req: FilterRequest, ids: readonly string[]) {
  if (req.viewer.type !== 'user') return null
  const db = req.c.get('db')
  const userId = req.viewer.userId
  if (ids.length === 0) return { favorites: new Set<string>(), pins: new Set<string>() }
  const [favorites, pins] = await Promise.all([
    db
      .selectFrom('filter_favorite')
      .select('saved_filter_id')
      .where('user_id', '=', userId)
      .where('kind', '=', 'filter')
      .where('saved_filter_id', 'in', [...ids])
      .execute(),
    db
      .selectFrom('filter_pin')
      .select('saved_filter_id')
      .where('user_id', '=', userId)
      .where('saved_filter_id', 'in', [...ids])
      .execute(),
  ])
  return {
    favorites: new Set(favorites.map((r) => r.saved_filter_id)),
    pins: new Set(pins.map((r) => r.saved_filter_id)),
  }
}

/** Ответы по строкам — в том же порядке; условия — без полей, недоступных роли. */
export async function filterResponses(
  req: FilterRequest,
  rows: readonly SavedFilterRow[],
): Promise<SavedFilterResponse[]> {
  const marks = await marksOf(
    req,
    rows.map((r) => r.id),
  )
  const closed = await closedRefs(
    req.c,
    rows.map((r) => r.filter as FilterGroup),
  )
  const catalogs = new Map<ConditionEntity, CatalogField[]>()
  const result: SavedFilterResponse[] = []
  for (const row of rows) {
    let custom = catalogs.get(row.entity)
    if (!custom) {
      custom = await catalogOf(req, row.entity)
      catalogs.set(row.entity, custom)
    }
    const { filter: conditions, removed: unavailable } = withoutUnavailable(
      row.filter as FilterGroup,
      custom,
      closed,
    )
    result.push({
      id: row.id,
      type: row.entity,
      name: row.name,
      visibility: row.visibility,
      teamId: row.team_id,
      ownerId: row.owner_id,
      apiKeyId: row.api_key_id,
      conditions,
      unavailableConditions: unavailable,
      columns: availableFilterColumns(row.columns, custom),
      canEdit: canEditFilter(req.access, req.viewer, row),
      ...(marks === null
        ? {}
        : { favorite: marks.favorites.has(row.id), pinned: marks.pins.has(row.id) }),
      sourcePipedriveId: row.source_pipedrive_id,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      updatedBy: row.updated_by,
      updatedByApiKeyId: row.updated_by_api_key_id,
    })
  }
  return result
}

export async function filterResponse(
  req: FilterRequest,
  row: SavedFilterRow,
): Promise<SavedFilterResponse> {
  const [response] = await filterResponses(req, [row])
  if (!response) throw new Error('ответ фильтра не собран')
  return response
}
