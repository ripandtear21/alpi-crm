import type { FilterGroup } from '@alpi/shared'
import type { RawBuilder, SqlBool } from 'kysely'
import type { Ctx, Outcome } from '../contacts/http.ts'
import type { FilterIdErrorCode } from '../contacts/list.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import type { CatalogField } from './custom.ts'

// Фильтр списка задач (тикет crm-filters/17; .scratch/crm-filters/spec.md, «Фильтры задач»,
// «API»): `GET /v1/tasks?filter=<JSON>&filter_id=<id>`. Условия — FILTER_FIELDS.tasks (поля
// задачи, `deal.*`, `contact.*`, `organization.*`), построитель — compile.ts.
//
// - `filter_id` — сохранённый фильтр задач, видимый тому, кто спрашивает (пользователь или ключ
//   API), иначе 404 FILTER_NOT_FOUND, как несуществующий; фильтр другой сущности — 422
//   FILTER_TYPE_MISMATCH; не UUID — 400. Условия по пользовательским полям, недоступным роли, не
//   применяются, их число — `unavailableConditions` ответа; «я» у ключа — 400.
// - `filter=` и `filter_id` вместе — оба условия через «І»; с прежними параметрами списка
//   (`from`, `to`, `owner`, `type`, …) — тоже через «І».
// - Охват задач роли список применяет всегда (tasks/list.ts): фильтр его не расширяет.

/** Отказы разбора фильтра списка задач (400 — INVALID_TASK с путём `filter…` / `filter_id`). */
export type TaskFilterErrorCode = 'INVALID_TASK' | 'CUSTOM_FIELD_UNKNOWN' | FilterIdErrorCode

/** Фильтр списка задач из `filter=` и `filter_id`, проверенный для того, кто спрашивает. */
export interface TaskListFilter {
  /** Оба фильтра через «І» (parseFilter уже пройден). */
  filter: FilterGroup
  /** Пользовательские поля сделки, контакта и организации, видимые роли (loadConditionCatalog). */
  custom: readonly CatalogField[]
  /** Часовой пояс проекта: в нём считаются относительные даты. */
  timezone: string
  /** Только с `filter_id`: сколько условий сохранённого фильтра не применено. */
  unavailableConditions?: number
}

/** Фильтр из параметров `filter` и `filter_id` запроса; нет ни одного — undefined. */
export async function readTaskListFilter(
  _c: Ctx,
): Promise<Outcome<TaskListFilter | undefined, TaskFilterErrorCode>> {
  throw new Error('не реализовано (тикет crm-filters/17)')
}

/** Кто смотрит список задач: «я» фильтра и охваты построителя (FilterViewer.tasks). */
export interface TaskFilterViewer extends TaskScopeRole {
  /** null — ключ API: «я» у него нет. */
  actorId: string | null
}

/** Условие WHERE фильтра `list` по таблице `task` на момент `now`. */
export function taskFilterWhere(
  _list: TaskListFilter,
  _viewer: TaskFilterViewer,
  _now: Date,
): RawBuilder<SqlBool> {
  throw new Error('не реализовано (тикет crm-filters/17)')
}
