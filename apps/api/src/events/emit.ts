import { randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import {
  EVENT_CATALOG,
  EVENT_ID_PREFIX,
  type EventActor,
  type EventBody,
  type EventFacts,
  type EventReason,
  type EventType,
  eventBodyProblem,
  eventEntityFact,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import type { ChangeAuthor } from '../change-log/record.ts'
import { enqueueFanout } from './queue.ts'

// Функция записи события (тикет crm-api/05; шаблон transactional outbox) — одна для всех эпиков.
//
// - Пишет строку webhook_event и ставит задачу `webhook-fanout` с `{ projectId, eventId }` той же
//   транзакцией проекта (`author.db`), что и само изменение: откатилось изменение — нет ни
//   события, ни задачи; зафиксировалось — есть ровно по одной.
// - Тело — тонкое событие из каталога (packages/shared/src/events): тип, время, id события и
//   проекта, факты изменения, автор (тип и id). Тело не прошло схему своего типа или больше
//   20 КБ — ошибка, и изменение откатывается вместе с ним.
// - Событие, записанное транзакцией отката (операция вида `undo`, тикет crm-history/06), получает
//   в `data` поле `reason` — откатываемая операция и откат; у остальных поля нет.
// - Только сообщает (ADR 0003): ни одно событие внутри CRM ничего не меняет.
//
// Зовут функции изменения сразу после записи изменения — после проверок и отказов, чтобы
// отказ (4xx фиксирует транзакцию запроса, middleware/project-context.ts) не оставил события.

/**
 * Автор события из автора изменения: ключ API, источник регистраций, иначе пользователь. Без
 * автора событие не пишется — у каждого изменения в CRM есть тот, кто его сделал (для фоновой
 * задачи — её инициатор).
 */
export function eventActor(author: ChangeAuthor): EventActor {
  if (author.actorApiKeyId) return { type: 'api_key', id: author.actorApiKeyId }
  if (author.actorIntakeSourceId) return { type: 'intake_source', id: author.actorIntakeSourceId }
  if (author.actorId) return { type: 'user', id: author.actorId }
  throw new Error('событие без автора: нет ни пользователя, ни ключа API, ни источника')
}

/**
 * Причина изменения по операции истории текущей транзакции `db` (тикет crm-history/06):
 * операция вида `undo` — `{ type: 'undo', operation_id, undo_id }`, иначе null (поля `reason` в
 * событии нет).
 */
export async function undoReason(db: Kysely<Database>): Promise<EventReason | null> {
  // Описание операции — локальная настройка транзакции `app.history_operation`
  // (history/operation.ts, describeOperation): у отката `id` — сам откат, `undo_of_id` —
  // откатываемая операция (нет — откат ключа за период). Вне транзакции — пустая строка.
  const { rows } = await sql<{ kind: string | null; id: string | null; of: string | null }>`
    select o ->> 'kind' as kind, o ->> 'id' as id, o ->> 'undo_of_id' as of
    from (select nullif(current_setting('app.history_operation', true), '')::jsonb as o) s
  `.execute(db)
  const operation = rows[0]
  if (operation?.kind !== 'undo' || !operation.id) return null
  return { type: 'undo', operation_id: operation.of ?? null, undo_id: operation.id }
}

/**
 * Пишет событие `type` с фактами `facts` транзакцией `author.db` проекта `author.projectId` и
 * ставит его рассылку в очередь. Событие, записанное откатом, получает в `data` поле `reason`
 * (undoReason). Возвращает id события.
 */
export async function emitEvent<T extends EventType>(
  author: ChangeAuthor,
  type: T,
  facts: EventFacts<T>,
): Promise<string> {
  const id = `${EVENT_ID_PREFIX}${randomUUID()}`
  const occurredAt = new Date()
  const actor = eventActor(author)
  const reason = await undoReason(author.db)
  const body = {
    type,
    timestamp: occurredAt.toISOString(),
    data: {
      event_id: id,
      project_id: author.projectId,
      ...facts,
      actor,
      ...(reason ? { reason } : {}),
    },
  } as EventBody<T>
  const problem = eventBodyProblem(body)
  if (problem !== null) throw new Error(`событие ${type}: ${problem}`)
  const entity = EVENT_CATALOG[type].entity
  const entityFact: string = eventEntityFact(type)
  const entityId = (facts as Record<string, unknown>)[entityFact]
  if (typeof entityId !== 'string') throw new Error(`событие ${type}: нет ${entityFact}`)
  await author.db
    .insertInto('webhook_event')
    .values({
      id,
      project_id: author.projectId,
      type,
      occurred_at: occurredAt,
      entity_type: entity,
      entity_id: entityId,
      body: JSON.stringify(body),
      actor_type: actor.type,
      actor_id: actor.id,
    })
    .execute()
  await enqueueFanout(author.db, { projectId: author.projectId, eventId: id })
  return id
}
