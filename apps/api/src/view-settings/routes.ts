import { DEFAULT_KANBAN_SORT, type KanbanSort, parseKanbanSort } from '@alpi/shared'
import { Hono } from 'hono'
import { sql } from 'kysely'
import { type Ctx, fail, type Outcome, ok, readBody, refuse } from '../contacts/http.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'

// Настройки вида пользователя в проекте (тикет crm-filters/24): `/v1/view-settings` (снаружи —
// /api/v1/view-settings). Хранятся на сервере за пользователем в проекте (таблица view_setting,
// migrations/0045_view_settings.ts), а не в браузере.
//
// - GET / — свои настройки: `{ dealKanbanSort: { column, direction } }`; строки нет — по
//   умолчанию «Створено», новые сверху (DEFAULT_KANBAN_SORT, @alpi/shared).
// - PUT / { dealKanbanSort: { column, direction } } — сохранить «Сортувати за» канбана сделок:
//   поле из KANBAN_SORT_COLUMNS, направление asc | desc; иначе 400 INVALID_VIEW_SETTING с
//   `details.path`. Ответ — сохранённые настройки.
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

/** Выбор меню «Фільтр» канбана, быстрые условия, незбережений фильтр и «закриті»: строки адреса. */
export type KanbanSelection = Partial<Record<(typeof KANBAN_SELECTION_KEYS)[number], string>>

/** Настройки вида пользователя в проекте. */
export interface ViewSettings {
  /** «Сортувати за» канбана сделок. */
  dealKanbanSort: KanbanSort
  /** Воронка канбана; null — не выбиралась, неизвестна или в архиве. */
  kanbanPipelineId: string | null
  /** Выбор канбана; null — не выбирался. */
  kanbanSelection: KanbanSelection | null
}

type Result<T> = Outcome<T, ViewSettingsErrorCode>

const invalid = (path: string) => refuse(400, 'INVALID_VIEW_SETTING', { path })

/** Пользователь сессии: ключ API сюда не доходит (маршруты без apiKeyRoute). */
function userOf(c: Ctx): string {
  const actor = c.get('actor')
  if (actor.type !== 'user') throw new Error('настройки вида — только по сессии пользователя')
  return actor.userId
}

/** Строка базы → настройки; значение, которое API больше не знает, — как строки нет. */
function settingsOf(
  row: { deal_kanban_sort_column: string; deal_kanban_sort_direction: string } | undefined,
): ViewSettings {
  const sort =
    row === undefined
      ? null
      : parseKanbanSort({
          column: row.deal_kanban_sort_column,
          direction: row.deal_kanban_sort_direction,
        })
  return {
    dealKanbanSort: sort ?? DEFAULT_KANBAN_SORT,
    kanbanPipelineId: null,
    kanbanSelection: null,
  }
}

async function readSettings(c: Ctx): Promise<ViewSettings> {
  const row = await c
    .get('db')
    .selectFrom('view_setting')
    .select(['deal_kanban_sort_column', 'deal_kanban_sort_direction'])
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', userOf(c))
    .executeTakeFirst()
  return settingsOf(row)
}

async function saveSettings(c: Ctx): Promise<Result<ViewSettings>> {
  const sort = parseKanbanSort((await readBody(c))?.dealKanbanSort)
  if (!sort) return invalid('dealKanbanSort')
  const row = await c
    .get('db')
    .insertInto('view_setting')
    .values({
      project_id: c.get('projectId'),
      user_id: userOf(c),
      deal_kanban_sort_column: sort.column,
      deal_kanban_sort_direction: sort.direction,
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet((eb) => ({
        deal_kanban_sort_column: eb.ref('excluded.deal_kanban_sort_column'),
        deal_kanban_sort_direction: eb.ref('excluded.deal_kanban_sort_direction'),
        updated_at: sql`now()`,
      })),
    )
    .returning(['deal_kanban_sort_column', 'deal_kanban_sort_direction'])
    .executeTakeFirstOrThrow()
  return ok(settingsOf(row))
}

const respond = <T>(c: Ctx, outcome: Result<T>) =>
  outcome.ok ? c.json(outcome.value as object) : fail(c, outcome)

/** Маршруты настроек вида: `/v1/view-settings`, только по сессии. */
export function viewSettingsRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', async (c) => c.json(await readSettings(c)))
    .put('/', async (c) => respond(c, await saveSettings(c)))
}
