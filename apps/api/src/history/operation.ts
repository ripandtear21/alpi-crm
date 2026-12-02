import type { Database } from '@alpi/db'
import type { Transaction } from 'kysely'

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

/**
 * Кладёт описание операции в текущую транзакцию проекта (до первой записи). Второй вызов в той
 * же транзакции заменяет описание.
 */
export async function describeOperation(
  _trx: Transaction<Database>,
  _operation: OperationDescription,
): Promise<void> {
  throw new Error('not implemented')
}

/** id операции, описанной в текущей транзакции; null — описания нет. */
export async function currentOperationId(_trx: Transaction<Database>): Promise<string | null> {
  throw new Error('not implemented')
}

/**
 * id операции массовой операции `bulkJobId`: уже созданной одной из прошлых порций или новый.
 * Порции идут по очереди (строка bulk_job заблокирована на порцию), гонки за id нет.
 */
export async function bulkOperationId(
  _trx: Transaction<Database>,
  _bulkJobId: string,
): Promise<string> {
  throw new Error('not implemented')
}

/**
 * Закрывает операцию, если она создана и ещё открыта: конец — сейчас, откатить можно
 * `UNDO_WINDOW_DAYS` дней. Нет операции (ничего не записано) — ничего не делает.
 */
export async function closeOperation(
  _trx: Transaction<Database>,
  _operation: { id: string } | { bulkJobId: string },
): Promise<void> {
  throw new Error('not implemented')
}
