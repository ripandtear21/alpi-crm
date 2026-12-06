import type { LabelsPlan } from './labels-plan.ts'
import type { Trx } from './store.ts'

// Запись меток сделок плана (labels-plan.ts) служебной ролью — внутри транзакции writeProject
// (store.ts), после сделок; сброс — внутри транзакции resetProjects, после сделок seed.

export interface LabelCounts {
  /** Созданные метки справочника. */
  labels: number
  /** Поставленные на сделки метки. */
  links: number
}

/**
 * Досоздаёт метки плана и ставит их сделкам плана. `dealIds` — id сделок seed по ключу плана,
 * `createdDeals` — ключи сделок, созданных этим запуском.
 */
export async function writeLabels(
  _db: Trx,
  _pid: string,
  _plan: LabelsPlan,
  _adminId: string,
  _dealIds: ReadonlyMap<string, string>,
  _createdDeals: ReadonlySet<string>,
): Promise<LabelCounts> {
  // Интерфейс для ранней проверки тестов: реализация — следующим коммитом.
  return { labels: 0, links: 0 }
}

/** Удаляет метки seed проекта `pid`; возвращает, сколько удалено. */
export async function resetLabels(_db: Trx, _pid: string): Promise<number> {
  // Интерфейс для ранней проверки тестов: реализация — следующим коммитом.
  return 0
}
