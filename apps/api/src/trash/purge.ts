import { type Database, withProject } from '@alpi/db'
import type { Kysely, Transaction } from 'kysely'

// Корзина (тикет crm-deals/04; spec.md, раздел 3.2): удалённые записи лежат в корзине
// (`deleted_at`) 30 дней, потом ежедневная задача (apps/api/src/jobs/jobs.ts) удаляет их
// окончательно. Как удалять запись окончательно, знает её тип: сделка уносит слитые с ней, контакт
// убирается из своих сделок (тикет crm-deals/20) и т. п. Поэтому реестр «тип сущности → функция окончательного
// удаления»; контакты, организации и сделки добавляет тикет 12 эпика crm-deals.
// Задача трогает только корзину и никогда не меняет живые сделки (ADR 0003).
//
// Корзина проекта — одна транзакция, но контакты, сделки и организации стираются каждая в своей точке
// сохранения, а заметки, файлы и задачи — одной на вид (тикет crm-deals/27, purgers.ts): отказ
// откатывает только её. Ошибка пишется в журнал процесса, а запуск после обхода завершается отказом —
// pg-boss хранит его в задаче и повторяет её.

/** Сколько дней запись лежит в корзине до окончательного удаления. */
export const TRASH_RETENTION_DAYS = 30

/** Запись (или объект хранилища) `id` не стёрта; остальные очистка продолжает стирать. */
export type PurgeFailed = (id: string, error: unknown) => void

export interface TrashPurger {
  /**
   * Окончательно удаляет записи своего типа, удалённые раньше `cutoff`; возвращает их число.
   * `trx` — транзакция проекта: RLS показывает только его строки. Об ошибке одной записи говорит
   * `failed`; не передан — ошибка пробрасывается. Брошенная ошибка откатывает корзину проекта.
   */
  purgeExpired(trx: Transaction<Database>, cutoff: Date, failed?: PurgeFailed): Promise<number>
  /** Уборка вне базы, с тем же сроком, — после фиксации транзакции проекта. Отказы — в `failed`. */
  sweep?(db: Kysely<Database>, projectId: string, cutoff: Date, failed: PurgeFailed): Promise<void>
}

/** Корзина проекта стёрта не вся; каждый отказ (`errors`) уже в журнале процесса. */
class PartialPurgeError extends AggregateError {}

/** Тип сущности → функция окончательного удаления. */
export type TrashRegistry = ReadonlyMap<string, TrashPurger>

/** Типов в корзине пока нет: их добавляет тикет 12 эпика crm-deals. */
export const NO_TRASH_PURGERS: TrashRegistry = new Map()

function cutoffOf(now: Date): Date {
  return new Date(now.getTime() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000)
}

/**
 * Корзина одного проекта, одной транзакцией, потом уборка вне базы; результат — сколько удалено
 * по типам. Что-то не стёрлось — PartialPurgeError с перечнем: остальное уже стёрто и
 * зафиксировано. Другая ошибка — транзакция сорвалась, и не стёрто ничего.
 */
export async function purgeProjectTrash(
  db: Kysely<Database>,
  projectId: string,
  registry: TrashRegistry,
  now: Date = new Date(),
): Promise<Record<string, number>> {
  const cutoff = cutoffOf(now)
  const failures: Error[] = []
  const failedOf =
    (entityType: string): PurgeFailed =>
    (id, error) => {
      const message = `корзина проекта ${projectId}: не стёрто: ${entityType} ${id}`
      // Сразу, а не в конце: сорвётся вся транзакция — ранние отказы останутся в журнале.
      console.error(message, error)
      failures.push(new Error(message, { cause: error }))
    }
  const deleted = await withProject(db, projectId, async (trx) => {
    const counts: Record<string, number> = {}
    for (const [entityType, purger] of registry) {
      counts[entityType] = await purger.purgeExpired(trx, cutoff, failedOf(entityType))
    }
    return counts
  })
  for (const [entityType, purger] of registry) {
    await purger.sweep?.(db, projectId, cutoff, failedOf(entityType))
  }
  if (failures.length > 0) {
    throw new PartialPurgeError(
      failures,
      `корзина проекта ${projectId}: не стёрто ${failures.length}`,
    )
  }
  return deleted
}

/**
 * Корзины всех проектов, по одному проекту в своём withProject. Сбой одного проекта не
 * останавливает остальные; после обхода он пробрасывается, и задача повторится.
 */
export async function purgeTrash(
  db: Kysely<Database>,
  registry: TrashRegistry,
  now: Date = new Date(),
): Promise<void> {
  if (registry.size === 0) return
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  for (const { id } of projects) {
    try {
      await purgeProjectTrash(db, id, registry, now)
    } catch (error) {
      if (!(error instanceof PartialPurgeError)) {
        console.error(`корзина проекта ${id} не очищена`, error)
      }
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `корзина очищена не полностью или не очищена в ${failures.length} проектах`,
    )
  }
}
