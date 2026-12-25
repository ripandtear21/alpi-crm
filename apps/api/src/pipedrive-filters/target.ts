// Проект CRM, куда идёт перенос (тикет crm-filters/09): справочники, по которым условия Pipedrive
// находят записи CRM, — участники (по email), воронки и этапы, причины проигрыша, товары, типы
// задач, метки сделок (тикет crm-pipedrive-look/44), пользовательские поля с вариантами и ссылки
// синхронизации Pipedrive полей, вариантов и пользователей (тикет crm-pipedrive-sync/10). Читается
// в транзакции проекта (withProject): строки другого проекта row-level security не покажет. Каждый
// запрос ещё и сам ограничен `project_id`: под ролью, которая обходит RLS, справочники другого
// проекта всё равно не попадут в сопоставление.

import type { Database } from '@alpi/db'
import type { FieldType } from '@alpi/shared'
import type { Transaction } from 'kysely'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType } from '../pipedrive-sync/links.ts'
import { emptyCopies } from '../pipedrive-sync/routes.ts'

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
  /** Воронки без архивных и без пустых копий прежних привязок (routes.ts), этапы без удалённых. */
  pipelines: TargetPipeline[]
  lostReasons: Array<{ id: string; name: string }>
  products: Array<{ id: string; name: string }>
  taskTypes: Array<{ id: string; name: string }>
  /** Коды валют проекта, вместе с архивными: по ним ищут старые сделки (тикет crm-build/38). */
  currencies: string[]
  /** Метки сделок (тикет crm-pipedrive-look/44). */
  labels: Array<{ id: string; name: string }>
  /** Поля без архивных и без запрошенного удаления. */
  customFields: TargetCustomField[]
  /**
   * Ссылки синхронизации Pipedrive проекта (`external_link`, тикет crm-pipedrive-sync/08):
   * id Pipedrive → id записи CRM. Сопоставление ищет поле, вариант и пользователя сначала по ним,
   * без ссылки — по таблице codes.ts, названию и email (тикет crm-pipedrive-sync/10).
   */
  links: TargetLinks
}

export interface TargetLinks {
  /** Ключ-хэш поля Pipedrive → id поля CRM. */
  fields: ReadonlyMap<string, string>
  /** `<ключ поля>:<id варианта>` → id варианта CRM. */
  options: ReadonlyMap<string, string>
  /** id пользователя Pipedrive → id пользователя CRM. */
  users: ReadonlyMap<string, string>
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
  const empty = await emptyCopies(trx, project.id)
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
  const currencies = await trx
    .selectFrom('project_currency')
    .select('code')
    .where('project_id', '=', project.id)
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
  // Ссылки — запросом с project_id, а не linkedIds (links.ts): та полагается только на
  // row-level security, а под ролью, которая её обходит, вернула бы и ссылки другого проекта.
  const linkRows = await trx
    .selectFrom('external_link')
    .select(['entity_type', 'external_id', 'entity_id'])
    .where('project_id', '=', project.id)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_type', 'in', LINK_TYPES)
    .execute()
  const linksOf = (type: PipedriveEntityType) =>
    new Map(linkRows.filter((r) => r.entity_type === type).map((r) => [r.external_id, r.entity_id]))
  return {
    projectId: project.id,
    code: project.code,
    timezone: project.timezone,
    members: members.map((m) => ({ userId: m.userId, email: m.email.trim().toLowerCase() })),
    pipelines: pipelines
      .filter((p) => !empty.has(p.id))
      .map((p) => ({
        id: p.id,
        name: p.name,
        stages: stages
          .filter((s) => s.pipeline_id === p.id)
          .map((s) => ({ id: s.id, name: s.name })),
      })),
    lostReasons,
    products,
    taskTypes,
    currencies: currencies.map((currency) => currency.code),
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
    links: {
      fields: linksOf('field'),
      options: linksOf('field_option'),
      users: linksOf('user'),
    },
  }
}

/** Типы ссылок, нужные сопоставлению фильтров. */
const LINK_TYPES: PipedriveEntityType[] = ['field', 'field_option', 'user']
