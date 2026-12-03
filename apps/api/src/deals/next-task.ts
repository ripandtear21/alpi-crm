import type { Database } from '@alpi/db'
import type { NextTaskState, SortDirection } from '@alpi/shared'
import type { Kysely, RawBuilder } from 'kysely'
import type { SortKey } from '../filters/page.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import type { DealStatus } from './store.ts'

// Метка следующей задачи сделки (тикет crm-tasks/07; .scratch/crm-tasks/spec.md, «Термины»).
//
// Следующая задача — невыполненная задача сделки не в корзине с самым ранним началом. Начало
// задачи на день — конец её дня: так задача на день сегодня — «сегодня», пока не кончился день,
// а задача на время, которая уже прошла, — «просрочена», даже если на тот же день есть задача
// на день. Метка вычисляется при чтении, не хранится: подзапрос по индексу task_deal_open_idx
// (migrations/0036_tasks.ts, `(project_id, deal_id) where done_at is null and deleted_at is
// null`). «Сейчас» — момент запроса в часовом поясе проекта (`project.timezone`).
//
// Состояние метки считается по всем задачам сделки, а не только по видимым пользователю: это
// свойство сделки. Подробности ближайшей задачи (id, тип, дата и время) — только если задача в
// охвате чтения задач того, кто смотрит (tasks/scope.ts); иначе — `hidden: true` без них.
// У выигранной и проигранной сделки метки нет — null.

/** Метка следующей задачи в ответе выдачи сделок. */
export interface NextTask {
  state: NextTaskState
  /** Ближайшая задача — только если она в охвате чтения задач пользователя. */
  taskId?: string
  /** YYYY-MM-DD в часовом поясе проекта. */
  startDate?: string
  /** HH:MM; null — задача на день. */
  startTime?: string | null
  typeId?: string
  /** Ближайшая задача вне охвата задач пользователя: подробностей нет. */
  hidden?: true
}

/** Что нужно метке: транзакция проекта и охват задач того, кто смотрит. */
export interface NextTaskContext extends TaskScopeRole {
  db: Kysely<Database>
}

/**
 * Состояние метки сделки строки `deal` на момент `now` выражением SQL: 'none' | 'future' |
 * 'today' | 'overdue'; у не открытой сделки — null. Для фильтра «Наступна задача».
 */
export function nextTaskStateSql(_now: Date): RawBuilder<NextTaskState | null> {
  throw new Error('не реализовано: nextTaskStateSql')
}

/**
 * Ключ сортировки «Наступна задача»: начало ближайшей задачи; сделки без задач (и не открытые)
 * — в конце при обоих направлениях: пустое значение заменено бесконечностью в сторону конца.
 */
export function nextTaskSortKey(_direction: SortDirection): SortKey {
  throw new Error('не реализовано: nextTaskSortKey')
}

/** Метки сделок страницы по id: открытая — метка, не открытая — null. */
export async function loadNextTasks(
  _ctx: NextTaskContext,
  _deals: readonly { id: string; status: DealStatus }[],
  _now: Date,
): Promise<Map<string, NextTask | null>> {
  throw new Error('не реализовано: loadNextTasks')
}
