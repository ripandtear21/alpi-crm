// Проект CRM, куда идёт перенос (тикет crm-filters/09): справочники, по которым условия Pipedrive
// находят записи CRM, — участники (по email), воронки и этапы, причины проигрыша, товары, типы
// задач, пользовательские поля с вариантами. Читается в транзакции проекта (withProject): строки
// другого проекта row-level security не покажет.

import type { Database } from '@alpi/db'
import type { FieldType } from '@alpi/shared'
import type { Transaction } from 'kysely'

export interface TargetMember {
  userId: string
  /** В нижнем регистре. */
  email: string
}

export interface TargetPipeline {
  id: string
  name: string
  stages: Array<{ id: string; name: string }>
}

export interface TargetCustomField {
  id: string
  code: string
  entity: 'deal' | 'contact' | 'organization'
  type: FieldType
  /** Действующие варианты списка: id и название uk (и ru, если есть). */
  options: Array<{ id: string; nameUk: string; nameRu: string | null }>
}

export interface TargetCatalog {
  projectId: string
  code: string
  /** Часовой пояс проекта: точная дата Pipedrive — полночь этого пояса. */
  timezone: string
  /** Действующие участники проекта. */
  members: TargetMember[]
  /** Воронки без архивных, этапы без удалённых. */
  pipelines: TargetPipeline[]
  lostReasons: Array<{ id: string; name: string }>
  products: Array<{ id: string; name: string }>
  taskTypes: Array<{ id: string; name: string }>
  /** Поля без архивных и без запрошенного удаления. */
  customFields: TargetCustomField[]
}

/** Справочники проекта `projectId` в его транзакции. */
export async function loadTarget(
  _trx: Transaction<Database>,
  _project: { id: string; code: string; timezone: string },
): Promise<TargetCatalog> {
  throw new Error('not implemented')
}
