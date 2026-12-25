import type { FilterGroup } from '@alpi/shared'
import type { RawBuilder, SqlBool } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { type Ctx, type Outcome, ok, refuse } from '../contacts/http.ts'
import {
  bothFilters,
  type FilterIdErrorCode,
  readFilterId,
  savedListFilter,
} from '../contacts/list.ts'
import { withKnownCurrencies } from '../currencies/store.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import type { TimeZones } from '../time-zone/zones.ts'
import { compileFilter, readFilterParam } from './compile.ts'
import { type CatalogField, loadConditionCatalog, mentionsCustom } from './custom.ts'

// Фильтр списка задач (тикет crm-filters/17; .scratch/crm-filters/spec.md, «Фильтры задач»,
// «API»): `GET /v1/tasks?filter=<JSON>&filter_id=<id>`. Условия — FILTER_FIELDS.tasks (поля
// задачи, `deal.*`, `contact.*`, `organization.*`), построитель — compile.ts.
//
// - `filter_id` — сохранённый фильтр задач, видимый тому, кто спрашивает (пользователь или ключ
//   API), иначе 404 FILTER_NOT_FOUND, как несуществующий; фильтр другой сущности — 422
//   FILTER_TYPE_MISMATCH; не UUID — 400 (contacts/list.ts, readFilterId — общий разбор списков).
//   Условия по пользовательским полям, недоступным роли, не применяются, их число —
//   `unavailableConditions` ответа; «я» у ключа — 400.
// - `filter=` и `filter_id` вместе — оба условия через «І»; с прежними параметрами списка
//   (`from`, `to`, `owner`, `type`, …) — тоже через «І».
// - Охват задач роли список применяет всегда (tasks/list.ts): фильтр его не расширяет. Охваты
//   сделок и контактов для условий `deal.*` и `contact.*` построитель берёт из TaskFilterViewer.

/** Отказы разбора фильтра списка задач (400 — INVALID_TASK с путём `filter…` / `filter_id`). */
export type TaskFilterErrorCode = 'INVALID_TASK' | 'CUSTOM_FIELD_UNKNOWN' | FilterIdErrorCode

/** Фильтр списка задач из `filter=` и `filter_id`, проверенный для того, кто спрашивает. */
export interface TaskListFilter {
  /** Оба фильтра через «І» (parseFilter уже пройден). */
  filter: FilterGroup
  /** Пользовательские поля сделки, контакта и организации, видимые роли (loadConditionCatalog). */
  custom: readonly CatalogField[]
  /** Только с `filter_id`: сколько условий сохранённого фильтра не применено. */
  unavailableConditions?: number
}

const invalid = (path: string, message?: string) =>
  refuse(400, 'INVALID_TASK', { path, ...(message ? { message } : {}) })

/** Фильтр из параметров `filter` и `filter_id` запроса; нет ни одного — undefined. */
export async function readTaskListFilter(
  c: Ctx,
): Promise<Outcome<TaskListFilter | undefined, TaskFilterErrorCode>> {
  const raw = c.req.query('filter')
  const saved = await readFilterId(c, 'tasks', invalid)
  if (!saved.ok) return saved
  if (raw === undefined && saved.value === undefined) return ok(undefined)
  const db = c.get('db')
  const custom = mentionsCustom(raw, saved.value && JSON.stringify(saved.value.filter))
    ? await loadConditionCatalog(db, c.get('access').permissions, 'tasks')
    : []
  // У ключа API «я» нет — ни в filter=, ни в сохранённом фильтре.
  const me = requestAuthor(c.get('actor')).actorId !== null
  const param = await withKnownCurrencies(
    db,
    'tasks',
    readFilterParam('tasks', raw, custom, { me }),
  )
  if (!param.ok) {
    return param.unknownCustomField === undefined
      ? invalid(param.path, param.message)
      : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: param.unknownCustomField })
  }
  const applied = saved.value && savedListFilter('tasks', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const filter = bothFilters(param.filter, applied?.value.filter)
  if (!filter) return ok(undefined)
  return ok({
    filter,
    custom,
    ...(applied ? { unavailableConditions: applied.value.unavailableConditions } : {}),
  })
}

/** Кто смотрит список задач: «я» фильтра и охваты построителя (FilterViewer.tasks). */
export interface TaskFilterViewer extends TaskScopeRole {
  /** null — ключ API: «я» у него нет. */
  actorId: string | null
}

/** Условие WHERE фильтра `list` по таблице `task` на момент `now`. */
export function taskFilterWhere(
  list: TaskListFilter,
  viewer: TaskFilterViewer,
  now: Date,
  zones: TimeZones,
): RawBuilder<SqlBool> {
  return compileFilter('tasks', list.filter, {
    actorId: viewer.actorId,
    custom: list.custom,
    zones,
    now,
    tasks: { permissions: viewer.permissions, viewer: viewer.viewer },
  })
}
