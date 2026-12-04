import type { KanbanSort } from '@alpi/shared'
import { Hono } from 'hono'
import type { Ctx, Outcome } from '../contacts/http.ts'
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

/** Настройки вида пользователя в проекте. */
export interface ViewSettings {
  /** «Сортувати за» канбана сделок. */
  dealKanbanSort: KanbanSort
}

type Result<T> = Outcome<T, ViewSettingsErrorCode>

async function readSettings(_c: Ctx): Promise<ViewSettings> {
  throw new Error('not implemented')
}

async function saveSettings(_c: Ctx): Promise<Result<ViewSettings>> {
  throw new Error('not implemented')
}

/** Маршруты настроек вида: `/v1/view-settings`, только по сессии. */
export function viewSettingsRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', async (c) => c.json(await readSettings(c)))
    .put('/', async (c) => {
      const outcome = await saveSettings(c)
      return outcome.ok ? c.json(outcome.value) : c.json({}, 500)
    })
}
