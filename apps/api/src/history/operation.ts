import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'

// Операция истории изменений (тикет crm-history/01; .scratch/crm-history/spec.md, «Модель
// данных»; таблицы — packages/db/migrations/0031_history_operation.ts).
//
// Кто начинает операцию — изменяющий запрос ключа API (middleware/project-context.ts), порция
// массовой операции (bulk/runner.ts), откат (тикет 03), — кладёт в транзакцию проекта только её
// описание: локальную настройку `app.history_operation`, как `app.project_id`. Строку
// history_operation создаёт база при первой записи истории (change_log) или созданного (сделка,
// контакт, организация, заметка, файл, строка товаров) в этой транзакции; триггеры ставят
// change_log.operation_id и пишут созданное и затронутое. Транзакция, которая ничего не
// записала, операции не оставляет. Модули сделок, контактов, заметок и файлов об операции не
// знают.

/** Сколько дней после конца операцию можно откатить (`undo_until`; пункт 9 решений владельца). */
export const UNDO_WINDOW_DAYS = 30

/** Что откатывает откат: одну операцию или все операции ключа за период. */
export type UndoTarget = { operationId: string } | { apiKeyId: string; from: Date; to: Date }

/** Описание операции; `id` выбран заранее и одинаков для всех транзакций одной операции. */
export type OperationDescription =
  | {
      kind: 'bulk'
      id: string
      bulkJobId: string
      /** Инициатор массовой операции (`bulk_job.initiator_id`). */
      actorId: string
    }
  | { kind: 'api_key_request'; id: string; apiKeyId: string }
  | {
      kind: 'undo'
      id: string
      /** Кто откатывает. */
      actorId: string
      /** Фоновая задача отката, если он идёт исполнителем массовых операций. */
      bulkJobId: string | null
      target: UndoTarget
    }

/** Локальная настройка транзакции с описанием операции (читает её migrations/0031). */
const SETTING = 'app.history_operation'

/** Описание в настройке: ключи — столбцы history_operation. */
function setting(operation: OperationDescription): Record<string, string | null> {
  switch (operation.kind) {
    case 'bulk':
      return {
        id: operation.id,
        kind: operation.kind,
        bulk_job_id: operation.bulkJobId,
        actor_id: operation.actorId,
      }
    case 'api_key_request':
      return { id: operation.id, kind: operation.kind, api_key_id: operation.apiKeyId }
    case 'undo': {
      const target = operation.target
      return {
        id: operation.id,
        kind: operation.kind,
        bulk_job_id: operation.bulkJobId,
        actor_id: operation.actorId,
        ...('operationId' in target
          ? { undo_of_id: target.operationId }
          : {
              undo_api_key_id: target.apiKeyId,
              undo_from: target.from.toISOString(),
              undo_to: target.to.toISOString(),
            }),
      }
    }
  }
}

/**
 * Кладёт описание операции в текущую транзакцию проекта (до первой записи). Второй вызов в той
 * же транзакции заменяет описание.
 */
export async function describeOperation(
  trx: Transaction<Database>,
  operation: OperationDescription,
): Promise<void> {
  await sql`select set_config(${SETTING}, ${JSON.stringify(setting(operation))}, true)`.execute(trx)
}

/** id операции, описанной в текущей транзакции; null — описания нет. */
export async function currentOperationId(trx: Transaction<Database>): Promise<string | null> {
  // После конца транзакции локальная настройка — пустая строка, а не NULL.
  const { rows } = await sql<{ id: string | null }>`
    select nullif(current_setting(${SETTING}, true), '')::jsonb ->> 'id' as id
  `.execute(trx)
  return rows[0]?.id ?? null
}

/**
 * id операции массовой операции `bulkJobId`: уже созданной одной из прошлых порций или новый.
 * Порции идут по очереди (строка bulk_job заблокирована на порцию), гонки за id нет.
 */
export async function bulkOperationId(
  trx: Transaction<Database>,
  bulkJobId: string,
): Promise<string> {
  const row = await trx
    .selectFrom('history_operation')
    .select('id')
    .where('bulk_job_id', '=', bulkJobId)
    .executeTakeFirst()
  return row?.id ?? randomUUID()
}

/**
 * Закрывает операцию, если она создана и ещё открыта: конец — сейчас, откатить можно
 * `UNDO_WINDOW_DAYS` суток (часами: так же считает проверка в migrations/0031). Нет операции
 * (ничего не записано) — ничего не делает.
 */
export async function closeOperation(
  trx: Transaction<Database>,
  operation: { id: string } | { bulkJobId: string },
): Promise<void> {
  await trx
    .updateTable('history_operation')
    .set({
      finished_at: sql`now()`,
      undo_until: sql`now() + make_interval(hours => ${UNDO_WINDOW_DAYS * 24})`,
    })
    .where(
      'id' in operation
        ? (eb) => eb('id', '=', operation.id)
        : (eb) => eb('bulk_job_id', '=', operation.bulkJobId),
    )
    .where('finished_at', 'is', null)
    .execute()
}
