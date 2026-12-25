import type { Database } from '@alpi/db'
import type { FieldEntity } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { CUSTOM_HISTORY_PREFIX } from '../../fields/access.ts'
import {
  alwaysRequired,
  clearedRequired,
  requiredFieldsOutcome,
} from '../../fields/requirements.ts'
import {
  type CustomValues,
  changesCustom,
  checkCustom,
  customUpdate,
  customValue,
  finishCustom,
  loadCustomRules,
} from '../../fields/values.ts'
import { refused } from '../undo/records.ts'
import {
  type UndoFieldState,
  type UndoFieldValue,
  type UndoHandlerPart,
  UndoRefusal,
} from '../undo/registry.ts'

// Свои поля сделки, контакта и организации, которые возвращает отмена изменений ключа API (тикет
// crm-history/16): поле истории `custom.<код>`.
//
// - Прежнее значение проходит те же проверки, что при правке записи (fields/values.ts,
//   fields/requirements.ts), правами того, кто отменяет. Отказ — на одно поле, остальные
//   возвращаются:
//   CUSTOM_FIELD_UNKNOWN — поле удалено, в архиве или скрыто ролью (один код на все случаи: отказ не
//   говорит, что скрытое поле есть); CUSTOM_FIELD_READ_ONLY — роль его только читает;
//   CUSTOM_FIELD_INVALID — значение больше не подходит (варианта списка нет, тип другой, участник
//   отключён; деньги в архивной валюте возвращаются); CUSTOM_FIELD_CONVERTING — идёт смена типа; REQUIRED_FIELDS_MISSING — поле стало
//   обязательным, а до ключа было пустым.
// - Код и значения скрытого поля не отдаются ни предпросмотром, ни отчётом (history/hidden-fields.ts).

/**
 * Воронка, в которую массовая отмена возвращает перенесённую сделку (тикет crm-deals/29): значения,
 * заполненные переносом, проверяются на обязательность в ней, а не в нынешней.
 */
async function returningPipelines(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await sql<{ entity_id: string; pipeline_id: string }>`
    select c.entity_id, c.before #>> '{}' as pipeline_id from change_log c
    join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
      and o.kind = 'bulk'
    where c.entity_type = 'deal' and c.field = 'pipelineId'
      and c.entity_id = any(${[...ids]}::uuid[])
      and c.operation_id = any(${[...operationIds]}::uuid[])
  `.execute(trx)
  return new Map(rows.map((row) => [row.entity_id, row.pipeline_id]))
}

/** Значения `custom` записей и, у сделки, её воронка: от неё зависит обязательность. */
async function customRows(
  trx: Transaction<Database>,
  entity: FieldEntity,
  ids: readonly string[],
): Promise<Map<string, { custom: CustomValues; pipelineId: string | null }>> {
  const pipeline = entity === 'deal' ? sql`pipeline_id` : sql`null::uuid`
  const { rows } = await sql<{ id: string; custom: CustomValues; pipeline_id: string | null }>`
    select id, custom, ${pipeline} as pipeline_id
    from ${sql.table(entity)} where id = any(${[...ids]}::uuid[])
  `.execute(trx)
  return new Map(rows.map((row) => [row.id, { custom: row.custom, pipelineId: row.pipeline_id }]))
}

const codeOf = (field: string) => field.slice(CUSTOM_HISTORY_PREFIX.length)

const inputOf = (values: readonly UndoFieldValue[]): CustomValues =>
  Object.fromEntries(values.map(({ field, value }) => [codeOf(field), value]))

function customFieldsPart(entity: FieldEntity): UndoHandlerPart {
  return {
    entityType: entity,
    prefix: CUSTOM_HISTORY_PREFIX,
    async inspect(trx, records, ctx, operationIds, { lock }) {
      const viewer = { db: trx, permissions: ctx.access.permissions }
      const ids = records.map((r) => r.id)
      const rows = await customRows(trx, entity, ids)
      const returning =
        entity === 'deal'
          ? await returningPipelines(trx, ids, operationIds)
          : new Map<string, string>()
      const rules = await loadCustomRules(
        viewer,
        entity,
        records.map((r) => inputOf(r.values)),
        { lock, archivedCurrencies: true },
      )
      const states = new Map<string, Map<string, UndoFieldState>>()
      /** Воронка → поля, которые откат очистит. */
      const cleared = new Map<string | null, { id: string; field: string }[]>()
      for (const { id, values } of records) {
        const row = rows.get(id)
        if (!row) continue
        const own = new Map<string, UndoFieldState>()
        for (const { field, value } of values) {
          const code = codeOf(field)
          const checked = checkCustom(rules, row.custom, { [code]: value })
          own.set(field, {
            current: customValue(row.custom, code),
            ...(checked.ok ? {} : { refusal: checked.code }),
            ...(!checked.ok && checked.code === 'CUSTOM_FIELD_UNKNOWN'
              ? { unavailable: true }
              : {}),
          })
          if (checked.ok && checked.value.removed.length > 0) {
            const pipelineId = returning.get(id) ?? row.pipelineId
            cleared.set(pipelineId, [...(cleared.get(pipelineId) ?? []), { id, field }])
          }
        }
        states.set(id, own)
      }
      for (const [pipelineId, fields] of cleared) {
        const codes = [...new Set(fields.map(({ field }) => codeOf(field)))]
        const required = new Set(
          (await alwaysRequired(trx, entity, pipelineId, codes)).map((f) => f.code),
        )
        for (const { id, field } of fields) {
          const state = states.get(id)?.get(field)
          if (state && required.has(codeOf(field))) state.refusal = 'REQUIRED_FIELDS_MISSING'
        }
      }
      return states
    },
    async revert(trx, id, values, ctx) {
      const viewer = { db: trx, permissions: ctx.access.permissions }
      const row = (await customRows(trx, entity, [id])).get(id)
      if (!row) throw new UndoRefusal('RECORD_NOT_FOUND')
      const input = inputOf(values)
      const rules = await loadCustomRules(viewer, entity, [input], { archivedCurrencies: true })
      const prepared = checkCustom(rules, row.custom, input)
      if (!prepared.ok) return refused(prepared)
      const write = prepared.value
      refused(requiredFieldsOutcome(await clearedRequired(viewer, entity, row.pipelineId, write)))
      if (!changesCustom(write)) return
      await sql`
        update ${sql.table(entity)} set custom = ${customUpdate(write)}, updated_at = now()
        where id = ${id}
      `.execute(trx)
      await finishCustom(
        { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
        { type: entity, id },
        write,
        { history: true },
      )
    },
  }
}

export const CUSTOM_FIELDS_UNDO_PARTS: readonly UndoHandlerPart[] = [
  customFieldsPart('deal'),
  customFieldsPart('contact'),
  customFieldsPart('organization'),
]
