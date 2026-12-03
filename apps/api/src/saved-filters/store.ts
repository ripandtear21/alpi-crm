import type { Database } from '@alpi/db'
import type {
  BuiltinFilterKey,
  FilterEntity,
  SavedFilterType,
  SavedFilterVisibility,
} from '@alpi/shared'
import type { Kysely } from 'kysely'
import type { RequestActor } from '../api-keys/actor.ts'
import type { MemberAccess } from '../roles/access.ts'

// Сохранённые фильтры: кто видит и кто меняет (тикет crm-filters/04; .scratch/crm-filters/
// spec.md, «API», «Ключ API и видимость»). Одни функции для `/v1/filters`, старого пути
// `/v1/saved-filters` (legacy.ts, до тикета 08) и `filter_id` списков (тикет 05).
//
// Видимость (row-level security уже ограничила проектом):
// - встроенный и фильтр с видимостью project — видят все участники и ключи проекта;
// - пользователь видит ещё свои фильтры и фильтры своей команды (team);
// - ключ API видит ещё свои фильтры (api_key_id — он); личные и командные фильтры
//   пользователей ключ не видит, фильтры других ключей с видимостью personal — тоже.
// Невидимый фильтр отвечает так же, как несуществующий: 404 FILTER_NOT_FOUND.
//
// Изменение и удаление (canEditFilter): встроенный — никогда; администратор проекта — любой
// видимый; автор (пользователь или ключ) — свой личный всегда, общий (team, project) — пока у
// него есть право «общие фильтры» (shared_filters).

/** Кто смотрит фильтры: пользователь (с его командой в проекте) или ключ API (команды нет). */
export type SavedFilterViewer =
  | { type: 'user'; userId: string; teamId: string | null }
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
  created_at: Date
  updated_at: Date
  updated_by: string | null
  updated_by_api_key_id: string | null
}

/** Смотрящий по автору запроса: у пользователя — его команда в текущем проекте. */
export async function savedFilterViewer(
  _db: Kysely<Database>,
  _actor: RequestActor,
): Promise<SavedFilterViewer> {
  throw new Error('not implemented')
}

/**
 * Фильтр `id` любой сущности, видимый смотрящему (для `filter_id` списков — тикет 05: сущность
 * сверяет вызывающий). null — фильтра нет, он не виден или `id` не UUID. `lock` — строка
 * блокируется до конца транзакции (изменение и удаление).
 */
export async function findVisibleFilter(
  _db: Kysely<Database>,
  _viewer: SavedFilterViewer,
  _id: string,
  _options: { lock?: boolean } = {},
): Promise<SavedFilterRow | null> {
  throw new Error('not implemented')
}

/**
 * Видимые смотрящему фильтры сущности `entity`: встроенные первыми, затем по названию; `q` —
 * поиск по названию без учёта регистра; не больше SAVED_FILTERS_LIST_LIMIT.
 */
export async function listVisibleFilters(
  _db: Kysely<Database>,
  _viewer: SavedFilterViewer,
  _entity: FilterEntity,
  _q?: string,
): Promise<SavedFilterRow[]> {
  throw new Error('not implemented')
}

/**
 * Может ли роль сохранять фильтры с видимостью project и для чужой команды: право «общие
 * фильтры» и охват сделок «все» (или администратор).
 */
export function sharesWithProject(_access: MemberAccess): boolean {
  throw new Error('not implemented')
}

/** Может ли смотрящий с ролью `access` изменить и удалить видимый ему фильтр `row`. */
export function canEditFilter(
  _access: MemberAccess,
  _viewer: SavedFilterViewer,
  _row: Pick<SavedFilterRow, 'owner_id' | 'api_key_id' | 'builtin_key' | 'visibility'>,
): boolean {
  throw new Error('not implemented')
}
