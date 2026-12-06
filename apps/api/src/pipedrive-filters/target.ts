// Проект CRM, куда идёт перенос (тикет crm-filters/09): справочники, по которым условия Pipedrive
// находят записи CRM, — участники (по email), воронки и этапы, причины проигрыша, товары, типы
// задач, метки сделок (тикет crm-pipedrive-look/44), пользовательские поля с вариантами. Читается
// в транзакции проекта (withProject): строки другого проекта row-level security не покажет. Каждый
// запрос ещё и сам ограничен `project_id`: под ролью, которая обходит RLS, справочники другого
// проекта всё равно не попадут в сопоставление.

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
  /** Метки сделок (тикет crm-pipedrive-look/44). */
  labels: Array<{ id: string; name: string }>
  /** Поля без архивных и без запрошенного удаления. */
  customFields: TargetCustomField[]
}

/** Справочники проекта `project.id` в его транзакции; каждый запрос — с условием на project_id. */
export async function loadTarget(
  trx: Transaction<Database>,
  project: { id: string; code: string; timezone: string },
): Promise<TargetCatalog> {
  const members = await trx
    .selectFrom('project_member')
    .innerJoin('user', 'user.id', 'project_member.user_id')
    .select(['user.id as userId', 'user.email'])
    .where('project_member.project_id', '=', project.id)
    .where('project_member.disabled_at', 'is', null)
    .orderBy('project_member.created_at')
    .execute()
  const pipelines = await trx
    .selectFrom('pipeline')
    .select(['id', 'name'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .orderBy('position')
    .execute()
  const stages = await trx
    .selectFrom('stage')
    .select(['id', 'name', 'pipeline_id'])
    .where('project_id', '=', project.id)
    .where('deleted_at', 'is', null)
    .orderBy('position')
    .execute()
  const lostReasons = await trx
    .selectFrom('lost_reason')
    .select(['id', 'name'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .execute()
  const products = await trx
    .selectFrom('product')
    .select(['id', 'name'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .execute()
  const taskTypes = await trx
    .selectFrom('task_type')
    .select(['id', 'name'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .execute()
  const labels = await trx
    .selectFrom('deal_label')
    .select(['id', 'name'])
    .where('project_id', '=', project.id)
    .orderBy('position')
    .execute()
  const fields = await trx
    .selectFrom('field_definition')
    .select(['id', 'code', 'entity', 'type'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .where('purge_requested_at', 'is', null)
    .execute()
  const options = await trx
    .selectFrom('field_option')
    .select(['id', 'field_id', 'name_uk', 'name_ru'])
    .where('project_id', '=', project.id)
    .where('archived_at', 'is', null)
    .orderBy('position')
    .execute()
  return {
    projectId: project.id,
    code: project.code,
    timezone: project.timezone,
    members: members.map((m) => ({ userId: m.userId, email: m.email.trim().toLowerCase() })),
    pipelines: pipelines.map((p) => ({
      id: p.id,
      name: p.name,
      stages: stages.filter((s) => s.pipeline_id === p.id).map((s) => ({ id: s.id, name: s.name })),
    })),
    lostReasons,
    products,
    taskTypes,
    labels,
    customFields: fields.map((f) => ({
      id: f.id,
      code: f.code,
      entity: f.entity as TargetCustomField['entity'],
      type: f.type as FieldType,
      options: options
        .filter((o) => o.field_id === f.id)
        .map((o) => ({ id: o.id, nameUk: o.name_uk, nameRu: o.name_ru })),
    })),
  }
}
