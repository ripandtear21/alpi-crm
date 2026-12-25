import type { Database } from '@alpi/db'
import type { RecordFieldRule } from '@alpi/shared'
import type { Kysely } from 'kysely'

// Чтение правил «поле обязательно с этапа» (system_field_required_stage, тикеты crm-fields/11 и 12) —
// одно на настройку воронки (required-fields.ts) и на проверку этапа (deals/system-requirements.ts).

/** Своё поле контакта или организации, на котором стоит правило. */
export interface OwnRequiredField extends Omit<RecordFieldRule, 'stageId'> {
  groupId: string
  /** Не в архиве и не удаляется: на прочих правило не действует. */
  live: boolean
}

/** Правила воронки с описаниями своих полей, поля — по записям, группам и порядку; условия добавляет вызывающий. */
export const requiredRules = (db: Kysely<Database>, pipelineId: string) =>
  db
    .selectFrom('system_field_required_stage as r')
    .leftJoin('field_definition as f', 'f.id', 'r.field_id')
    .leftJoin('field_group as g', 'g.id', 'f.group_id')
    .select([
      'r.field',
      'r.stage_id',
      'f.id',
      'f.entity',
      'f.code',
      'f.name_uk',
      'f.name_ru',
      'f.group_id',
      'f.archived_at',
      'f.purge_requested_at',
    ])
    .where('r.pipeline_id', '=', pipelineId)
    .orderBy('f.entity')
    .orderBy('g.position')
    .orderBy('g.created_at')
    .orderBy('f.position')
    .orderBy('f.created_at')
    .orderBy('f.id')

type RuleRow = Awaited<ReturnType<ReturnType<typeof requiredRules>['execute']>>[number]

/** Своё поле строки правила; null — правило на системном. */
export function ownFieldOf(row: RuleRow): OwnRequiredField | null {
  const { id, entity, code, name_uk, group_id } = row
  if (!id || !code || !name_uk || !group_id) return null
  if (entity !== 'contact' && entity !== 'organization') return null
  return {
    fieldId: id,
    entity,
    code,
    nameUk: name_uk,
    nameRu: row.name_ru,
    groupId: group_id,
    live: row.archived_at === null && row.purge_requested_at === null,
  }
}
