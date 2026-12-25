import { type Action, can, type Resource } from '@alpi/shared'
import { type Ctx, type Outcome, ok, refuse } from '../contacts/http.ts'
import { taskInScope } from '../tasks/scope.ts'
import { findTask, taskContext } from '../tasks/store.ts'
import {
  ENTITY_COLUMN,
  ENTITY_GENITIVE,
  ENTITY_PATH,
  ENTITY_RESOURCE,
  ENTITY_TAG,
  ENTITY_TYPES,
  type EntityErrorCode,
  type EntityRef,
  entityFor,
  targetValues,
} from '../timeline/entity.ts'

// Запись, к которой прикреплён файл: сделка, контакт, организация (timeline/entity.ts) — и задача
// (тикет crm-pipedrive-sync/46). Заметок и ленты у задачи нет, поэтому она есть только здесь. Права на
// файл задачи — права на саму задачу (tasks/scope.ts): читать — «задачи: смотреть» и охват чтения;
// добавлять и убирать — ещё охват записи. Вне охвата чтения и в корзине — 404.

export const FILE_RECORD_TYPES = [...ENTITY_TYPES, 'task'] as const
export type FileRecordType = (typeof FILE_RECORD_TYPES)[number]

/** Часть системы, права на которую — права на файлы записи. */
export const FILE_RECORD_RESOURCE = {
  ...ENTITY_RESOURCE,
  task: 'tasks',
} as const satisfies Record<FileRecordType, Resource>

/** Путь раздела в `/v1/...`. */
export const FILE_RECORD_PATH = {
  ...ENTITY_PATH,
  task: 'tasks',
} as const satisfies Record<FileRecordType, string>

/** Столбец ссылки на запись в file. */
export const FILE_RECORD_COLUMN = {
  ...ENTITY_COLUMN,
  task: 'task_id',
} as const satisfies Record<FileRecordType, string>

/** Раздел записи в описании API и её название в родительном падеже. */
export const FILE_RECORD_TAG = {
  ...ENTITY_TAG,
  task: 'Задачи',
} as const satisfies Record<FileRecordType, string>
export const FILE_RECORD_GENITIVE = {
  ...ENTITY_GENITIVE,
  task: 'задачи',
} as const satisfies Record<FileRecordType, string>

export type FileRecordErrorCode = EntityErrorCode | 'TASK_NOT_FOUND'

/** Запись файла. */
export interface FileRecordRef {
  type: FileRecordType
  id: string
}

/** Значения ссылок файла на запись `record`: одна заполнена, остальные null. */
export function fileTargetValues({ type, id }: FileRecordRef) {
  return type === 'task'
    ? { deal_id: null, contact_id: null, organization_id: null, task_id: id }
    : { ...targetValues({ type, id } satisfies EntityRef), task_id: null }
}

/** Роль разрешает действие `action` с частью системы записей вида `type`. */
export function fileRecordCan(c: Ctx, type: FileRecordType, action: Action): boolean {
  return can(c.get('access').permissions, FILE_RECORD_RESOURCE[type], action)
}

/**
 * Запись `id` вида `type` для чтения или изменения — как entityFor (timeline/entity.ts). Задача для
 * изменения блокируется FOR UPDATE, как при её правке (tasks/store.ts): пока файл пишется, задачу не
 * уберут в корзину и не передадут.
 */
export async function fileRecordFor(
  c: Ctx,
  type: FileRecordType,
  id: string,
  need: 'read' | 'write',
  options: { lock?: boolean } = {},
): Promise<Outcome<FileRecordRef, FileRecordErrorCode>> {
  if (type !== 'task') return entityFor(c, type, id, need, options)
  const ctx = await taskContext(c)
  const row = await findTask(ctx, id, { lock: options.lock ?? need === 'write' })
  if (!row || row.deleted_at !== null || !taskInScope(ctx, row, 'read')) {
    return refuse(404, 'TASK_NOT_FOUND')
  }
  if (need === 'write' && !taskInScope(ctx, row, 'write')) return refuse(403, 'PERMISSION_DENIED')
  return ok({ type, id: row.id })
}
