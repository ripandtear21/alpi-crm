import {
  DEFAULT_KANBAN_SORT,
  type KanbanSort,
  parseKanbanSort,
  SAVED_FILTER_TYPES,
  type SavedFilterType,
} from '@alpi/shared'
import { Hono } from 'hono'
import { sql } from 'kysely'
import { type Ctx, fail, type Outcome, ok, readBody, refuse, UUID } from '../contacts/http.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'

// Настройки вида пользователя в проекте (тикеты crm-filters/24, crm-pipedrive-look/13):
// `/v1/view-settings` (снаружи — /api/v1/view-settings). Хранятся на сервере за пользователем в
// проекте (таблица view_setting, migrations/0045_view_settings.ts и 0056_view_setting_kanban_view.ts),
// а не в браузере: на другом компьютере открывается свой канбан.
//
// - GET / — свои настройки: `{ dealKanbanSort, kanbanPipelineId, kanbanSelection }`. Строки нет —
//   сортировка по умолчанию «Створено», новые сверху (DEFAULT_KANBAN_SORT, @alpi/shared), воронка
//   и выбор — null. Воронка, которой больше нет среди действующих (в архиве), — null.
// - PUT / — записать изменённые настройки; что не пришло, не меняется:
//   - `dealKanbanSort: { column, direction }` — «Сортувати за» канбана сделок: поле из
//     KANBAN_SORT_COLUMNS, направление asc | desc;
//   - `kanbanPipelineId` — id действующей воронки проекта или null;
//   - `kanbanSelection` — выбор канбана в параметрах его адреса (KANBAN_SELECTION_KEYS, строки,
//     `closed` — только '1') или null.
//   Неверная часть — 400 INVALID_VIEW_SETTING с `details.path` (тело не объект или без единой
//   настройки — путь ''), и ничего не записывается. Ответ — все настройки после записи.
// - GET /columns/:list — колонки списка (`deals`, `contacts`, `organizations`, `tasks`; тикет
//   crm-pipedrive-look/14): `{ columns }` — упорядоченные ключи или null (не выбирались, колонки
//   по умолчанию). Колонка пользовательского поля, которого роль больше не видит (удалено, в
//   архиве, группа скрыта), пропускается; не осталось ни одной — null.
// - PUT /columns/:list — `{ columns }`: от 1 до MAX_LIST_COLUMNS ключей без повторов (системные —
//   filterColumnKeys списка, у сделок, контактов и организаций ещё `custom.<id|код>` поля из
//   каталога списка; в ответе — `custom.<id>`) или null — сбросить к колонкам по умолчанию.
//   Неизвестный ключ — 400 INVALID_VIEW_SETTING с `details.path` `columns.<номер>`, неверная форма —
//   `columns` (тело не объект — ''). Колонки других списков и настройки канбана не меняются.
//   Ответ — колонки после записи.
// - Каждый запрос — с условием `user_id = текущий` (кроме RLS проекта): другой участник того же
//   проекта чужой выбор не видит и не меняет.
// - Только по сессии: маршрутов с отметкой apiKeyRoute здесь нет, ключ API получает 403
//   API_KEY_NOT_ALLOWED (middleware/api-key.ts).

/** Коды отказов API настроек вида. */
export type ViewSettingsErrorCode =
  /** Тело запроса не той формы: `details.path` — какое поле. */
  'INVALID_VIEW_SETTING'

/** Параметры выбора канбана — те же, что в адресе канбана (apps/web, KanbanMenuSearch). */
export const KANBAN_SELECTION_KEYS = [
  'filter_id',
  'owner',
  'team',
  'q',
  'filter',
  'closed',
] as const

type SelectionKey = (typeof KANBAN_SELECTION_KEYS)[number]

/** Выбор меню «Фільтр» канбана, быстрые условия, незбережений фильтр и «закриті»: строки адреса. */
export type KanbanSelection = Partial<Record<SelectionKey, string>>

/**
 * Наибольшая длина выбора в JSON: незбережений фильтр — дерево условий в строке адреса; предел
 * держит строку таблицы небольшой.
 */
export const MAX_KANBAN_SELECTION_LENGTH = 64_000

/** Настройки вида пользователя в проекте. */
export interface ViewSettings {
  /** «Сортувати за» канбана сделок. */
  dealKanbanSort: KanbanSort
  /** Воронка канбана; null — не выбиралась, неизвестна или в архиве. */
  kanbanPipelineId: string | null
  /** Выбор канбана; null — не выбирался. */
  kanbanSelection: KanbanSelection | null
}

/** Списки, чьи колонки сервер помнит за пользователем: те же, что `type` сохранённого фильтра. */
export const COLUMN_LISTS = SAVED_FILTER_TYPES
export type ColumnList = SavedFilterType

/** Наибольшее число колонок в наборе списка. */
export const MAX_LIST_COLUMNS = 100

/** Колонки списка пользователя: упорядоченные ключи; null — по умолчанию. */
export interface ListColumnsSetting {
  columns: string[] | null
}

type Result<T> = Outcome<T, ViewSettingsErrorCode>

const invalid = (path: string) => refuse(400, 'INVALID_VIEW_SETTING', { path })

/** Пользователь сессии: ключ API сюда не доходит (маршруты без apiKeyRoute). */
function userOf(c: Ctx): string {
  const actor = c.get('actor')
  if (actor.type !== 'user') throw new Error('настройки вида — только по сессии пользователя')
  return actor.userId
}

const isSelectionKey = (key: string): key is SelectionKey =>
  (KANBAN_SELECTION_KEYS as readonly string[]).includes(key)

/** Выбор канбана из тела или базы; не та форма — null. */
function parseSelection(raw: unknown): KanbanSelection | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const selection: KanbanSelection = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isSelectionKey(key) || typeof value !== 'string') return null
    if (key === 'closed' && value !== '1') return null
    selection[key] = value
  }
  return JSON.stringify(selection).length <= MAX_KANBAN_SELECTION_LENGTH ? selection : null
}

interface SettingsRow {
  deal_kanban_sort_column: string
  deal_kanban_sort_direction: string
  /** Воронка, если она действующая; архивная или неизвестная — null. */
  pipeline_id: string | null
  deal_kanban_selection: Record<string, unknown> | null
}

/** Строка базы → настройки; значение, которое API больше не знает, — как строки нет. */
function settingsOf(row: SettingsRow | undefined): ViewSettings {
  if (row === undefined) {
    return { dealKanbanSort: DEFAULT_KANBAN_SORT, kanbanPipelineId: null, kanbanSelection: null }
  }
  const sort = parseKanbanSort({
    column: row.deal_kanban_sort_column,
    direction: row.deal_kanban_sort_direction,
  })
  return {
    dealKanbanSort: sort ?? DEFAULT_KANBAN_SORT,
    kanbanPipelineId: row.pipeline_id,
    kanbanSelection: parseSelection(row.deal_kanban_selection),
  }
}

async function readSettings(c: Ctx): Promise<ViewSettings> {
  const row = await c
    .get('db')
    .selectFrom('view_setting as v')
    // Только действующая воронка проекта: архивная читается как отсутствие значения.
    .leftJoin('pipeline as p', (join) =>
      join
        .onRef('p.project_id', '=', 'v.project_id')
        .onRef('p.id', '=', 'v.deal_kanban_pipeline_id')
        .on('p.archived_at', 'is', null),
    )
    .select([
      'v.deal_kanban_sort_column',
      'v.deal_kanban_sort_direction',
      'p.id as pipeline_id',
      'v.deal_kanban_selection',
    ])
    .where('v.project_id', '=', c.get('projectId'))
    .where('v.user_id', '=', userOf(c))
    .executeTakeFirst()
  return settingsOf(row)
}

/** Что записать: только пришедшие настройки. */
interface Change {
  sort?: KanbanSort
  pipelineId?: string | null
  selection?: KanbanSelection | null
}

/** Тело PUT → изменение; неверная часть — отказ с её путём. */
function parseChange(body: Record<string, unknown> | null): Result<Change> {
  if (body === null) return invalid('')
  const change: Change = {}
  if ('dealKanbanSort' in body) {
    const sort = parseKanbanSort(body.dealKanbanSort)
    if (!sort) return invalid('dealKanbanSort')
    change.sort = sort
  }
  if ('kanbanPipelineId' in body) {
    const id = body.kanbanPipelineId
    if (id !== null && (typeof id !== 'string' || !UUID.test(id))) {
      return invalid('kanbanPipelineId')
    }
    change.pipelineId = id === null ? null : id.toLowerCase()
  }
  if ('kanbanSelection' in body) {
    const raw = body.kanbanSelection
    const selection = raw === null ? null : parseSelection(raw)
    if (raw !== null && selection === null) return invalid('kanbanSelection')
    change.selection = selection
  }
  return Object.keys(change).length === 0 ? invalid('') : ok(change)
}

/** Воронка проекта и не в архиве (RLS и условие проекта: чужую не видно). */
async function activePipeline(c: Ctx, id: string): Promise<boolean> {
  const row = await c
    .get('db')
    .selectFrom('pipeline')
    .select('id')
    .where('project_id', '=', c.get('projectId'))
    .where('id', '=', id)
    .where('archived_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

async function saveSettings(c: Ctx): Promise<Result<ViewSettings>> {
  const parsed = parseChange(await readBody(c))
  if (!parsed.ok) return parsed
  const change = parsed.value
  if (typeof change.pipelineId === 'string' && !(await activePipeline(c, change.pipelineId))) {
    return invalid('kanbanPipelineId')
  }
  const selection =
    change.selection === undefined
      ? undefined
      : change.selection === null
        ? null
        : JSON.stringify(change.selection)
  // Новая строка без сортировки получает сортировку по умолчанию — то же, что строки нет.
  const sort = change.sort ?? DEFAULT_KANBAN_SORT
  await c
    .get('db')
    .insertInto('view_setting')
    .values({
      project_id: c.get('projectId'),
      user_id: userOf(c),
      deal_kanban_sort_column: sort.column,
      deal_kanban_sort_direction: sort.direction,
      ...(change.pipelineId !== undefined ? { deal_kanban_pipeline_id: change.pipelineId } : {}),
      ...(selection !== undefined ? { deal_kanban_selection: selection } : {}),
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet((eb) => ({
        ...(change.sort
          ? {
              deal_kanban_sort_column: eb.ref('excluded.deal_kanban_sort_column'),
              deal_kanban_sort_direction: eb.ref('excluded.deal_kanban_sort_direction'),
            }
          : {}),
        ...(change.pipelineId !== undefined
          ? { deal_kanban_pipeline_id: eb.ref('excluded.deal_kanban_pipeline_id') }
          : {}),
        ...(selection !== undefined
          ? { deal_kanban_selection: eb.ref('excluded.deal_kanban_selection') }
          : {}),
        updated_at: sql`now()`,
      })),
    )
    .execute()
  return ok(await readSettings(c))
}

const respond = <T>(c: Ctx, outcome: Result<T>) =>
  outcome.ok ? c.json(outcome.value as object) : fail(c, outcome)

async function readColumns(_c: Ctx, _list: ColumnList): Promise<ListColumnsSetting> {
  throw new Error('not implemented')
}

async function saveColumns(_c: Ctx, _list: ColumnList): Promise<Result<ListColumnsSetting>> {
  throw new Error('not implemented')
}

/** Путь колонок: список из COLUMN_LISTS, другой — 404 приложения. */
const COLUMNS_PATH = `/columns/:list{${COLUMN_LISTS.join('|')}}`

const listOf = (c: Ctx) => c.req.param('list') as ColumnList

/** Маршруты настроек вида: `/v1/view-settings`, только по сессии. */
export function viewSettingsRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', async (c) => c.json(await readSettings(c)))
    .put('/', async (c) => respond(c, await saveSettings(c)))
    .get(COLUMNS_PATH, async (c) => c.json(await readColumns(c, listOf(c))))
    .put(COLUMNS_PATH, async (c) => respond(c, await saveColumns(c, listOf(c))))
}
