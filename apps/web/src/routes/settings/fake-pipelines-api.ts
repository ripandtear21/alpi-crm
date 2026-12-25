import {
  type FieldDefinitionSummary,
  KANBAN_CARD_FIELDS_LIMIT,
  type LostReasonGroupSummary,
  type LostReasonSummary,
  type ProjectAccess,
  type RecordFieldRule,
  type RequiredRecord,
  type SystemFieldRule,
} from '@alpi/shared'
import { accessOf } from './fake-access.ts'
import type { PipelinesApi, SettingsPipeline, SettingsStage } from './pipelines-api.ts'
import { RolesApiError } from './roles-api.ts'

// Подставной клиент воронок и причин проигрыша для тестов: данные в памяти, как их отдаёт API
// (порядок, архив, удалённые этапы не видны). `deny` — ответ 403, как без права «сделки:
// смотреть»; `failNextWith` — следующее изменение отклоняется с этим кодом (409).

export interface FakePipelinesApi extends PipelinesApi {
  pipelines: SettingsPipeline[]
  groups: LostReasonGroupSummary[]
  /** Настройка проекта «Вимагати причину програшу» (тикет crm-deals/25). */
  reasonRequired: boolean
  failNextWith: string | null
  /** Пользовательские поля сделки и поля карточки канбана по воронкам (тикет crm-fields/07). */
  dealFieldList: FieldDefinitionSummary[]
  cardFieldIds: Record<string, string[]>
  /** Обязательные системные поля сделки по воронкам (тикет crm-fields/11). */
  requiredFieldRules: Record<string, SystemFieldRule[]>
  /** Свои поля контакта и организации и правила на них (тикет crm-fields/12). */
  recordFieldList: Record<RequiredRecord, FieldDefinitionSummary[]>
  recordRules: Record<string, RecordFieldRule[]>
  /** Этапы правил на полях, закрытых для роли. */
  hiddenStages: Record<string, (string | null)[]>
  /** Список своих полей не читается. */
  failRecordFields: boolean
}

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9000-${String(counter).padStart(12, '0')}`
}

function renumber<T extends { position: number }>(items: T[]): T[] {
  items.forEach((item, index) => {
    item.position = index + 1
  })
  return items
}

function arrange<T extends { id: string; position: number }>(items: T[], ids: string[]): T[] {
  if (ids.length !== items.length) throw new RolesApiError(400, 'INVALID_ORDER')
  const byId = new Map(items.map((item) => [item.id, item]))
  const ordered = ids.map((id) => {
    const item = byId.get(id)
    if (!item) throw new RolesApiError(400, 'INVALID_ORDER')
    return item
  })
  return renumber(ordered)
}

function stage(pipelineId: string, name: string, position: number): SettingsStage {
  return { id: fakeId(), pipelineId, name, position, rottingDays: null }
}

/** Проект с воронкой «ALPI» из трёх этапов и группой причин «Якість ліда». */
export function fakePipelinesApi({
  deny = false,
  access = accessOf('admin'),
}: {
  deny?: boolean
  access?: ProjectAccess
} = {}): FakePipelinesApi {
  const alpiId = fakeId()
  const groupId = fakeId()
  const reason = (name: string, position: number): LostReasonSummary => ({
    id: fakeId(),
    groupId,
    name,
    position,
    archivedAt: null,
  })

  function failIfAsked() {
    const code = api.failNextWith
    if (code) {
      api.failNextWith = null
      throw new RolesApiError(409, code)
    }
  }

  function pipeline(id: string): SettingsPipeline {
    const found = api.pipelines.find((p) => p.id === id)
    if (!found) throw new RolesApiError(404, 'NOT_FOUND')
    return found
  }

  function group(id: string): LostReasonGroupSummary {
    const found = api.groups.find((g) => g.id === id)
    if (!found) throw new RolesApiError(404, 'NOT_FOUND')
    return found
  }

  const api: FakePipelinesApi = {
    access: async () => structuredClone(access),
    reasonRequired: false,
    async lostReasonRequired() {
      return api.reasonRequired
    },
    async setLostReasonRequired(_projectId, required) {
      failIfAsked()
      api.reasonRequired = required
      return required
    },
    dealFieldList: [],
    cardFieldIds: {},
    requiredFieldRules: {},
    recordFieldList: { contact: [], organization: [] },
    recordRules: {},
    hiddenStages: {},
    failRecordFields: false,
    async recordFields(_projectId, entity) {
      if (api.failRecordFields) throw new RolesApiError(500, '')
      return structuredClone(api.recordFieldList[entity])
    },
    pipelines: [
      {
        id: alpiId,
        code: 'alpi',
        name: 'ALPI',
        position: 1,
        isUpsell: false,
        archivedAt: null,
        stages: [
          stage(alpiId, 'Новий лід', 1),
          stage(alpiId, 'Передано в роботу', 2),
          stage(alpiId, 'Був на вебінарі', 3),
        ],
      },
    ],
    groups: [
      {
        id: groupId,
        name: 'Якість ліда',
        position: 1,
        archivedAt: null,
        reasons: [reason('Не дозвон', 1), reason('Не актуально', 2)],
      },
    ],
    failNextWith: null,
    async list() {
      if (deny) throw new RolesApiError(403, 'PERMISSION_DENIED')
      return structuredClone(api.pipelines)
    },
    async dealFields() {
      return api.dealFieldList.filter((f) => f.archivedAt === null)
    },
    async cardFields(_projectId, pipelineId) {
      return { fieldIds: api.cardFieldIds[pipelineId] ?? [] }
    },
    async setCardFields(_projectId, pipelineId, fieldIds) {
      if (fieldIds.length > KANBAN_CARD_FIELDS_LIMIT) {
        throw new RolesApiError(422, 'TOO_MANY_CARD_FIELDS')
      }
      if (fieldIds.some((id) => !api.dealFieldList.some((f) => f.id === id))) {
        throw new RolesApiError(422, 'CUSTOM_FIELD_UNKNOWN')
      }
      api.cardFieldIds[pipelineId] = [...fieldIds]
      return { fieldIds: [...fieldIds] }
    },
    async requiredFields(_projectId, pipelineId) {
      return structuredClone({
        rules: api.requiredFieldRules[pipelineId] ?? [],
        custom: api.recordRules[pipelineId] ?? [],
        hiddenStages: api.hiddenStages[pipelineId] ?? [],
      })
    },
    async setRequiredFields(projectId, pipelineId, rules, custom) {
      failIfAsked()
      api.requiredFieldRules[pipelineId] = structuredClone(rules)
      if (custom) {
        api.recordRules[pipelineId] = custom.map(({ fieldId, stageId }) => {
          for (const entity of ['contact', 'organization'] as const) {
            const field = api.recordFieldList[entity].find((item) => item.id === fieldId)
            if (field) {
              const { code, nameUk, nameRu } = field
              return { fieldId, entity, code, nameUk, nameRu, stageId }
            }
          }
          throw new RolesApiError(400, 'INVALID_INPUT')
        })
      }
      return api.requiredFields(projectId, pipelineId)
    },
    async create(_projectId, input) {
      failIfAsked()
      if (api.pipelines.some((p) => p.code === input.code)) {
        throw new RolesApiError(409, 'PIPELINE_CODE_TAKEN')
      }
      const id = fakeId()
      const created: SettingsPipeline = {
        id,
        code: input.code,
        name: input.name,
        position: api.pipelines.length + 1,
        isUpsell: input.isUpsell === true,
        archivedAt: null,
        stages: [],
      }
      api.pipelines.push(created)
      return structuredClone(created)
    },
    async update(_projectId, pipelineId, change) {
      failIfAsked()
      const found = pipeline(pipelineId)
      if (change.name !== undefined) found.name = change.name
      if (change.code !== undefined) found.code = change.code
      if (change.isUpsell !== undefined) found.isUpsell = change.isUpsell
      if (change.archived !== undefined) {
        found.archivedAt = change.archived ? '2026-11-04T12:00:00.000Z' : null
      }
      return structuredClone(found)
    },
    async reorder(_projectId, ids) {
      failIfAsked()
      api.pipelines = arrange(api.pipelines, ids)
      return structuredClone(api.pipelines)
    },
    async createStage(_projectId, pipelineId, name) {
      failIfAsked()
      const found = pipeline(pipelineId)
      const created = stage(pipelineId, name, found.stages.length + 1)
      found.stages.push(created)
      return structuredClone(created)
    },
    async renameStage(_projectId, pipelineId, stageId, name) {
      failIfAsked()
      const found = pipeline(pipelineId).stages.find((s) => s.id === stageId)
      if (!found) throw new RolesApiError(404, 'NOT_FOUND')
      found.name = name
      return structuredClone(found)
    },
    async setStageRotting(_projectId, pipelineId, stageId, rottingDays) {
      failIfAsked()
      const found = pipeline(pipelineId).stages.find((s) => s.id === stageId)
      if (!found) throw new RolesApiError(404, 'NOT_FOUND')
      found.rottingDays = rottingDays
      return structuredClone(found)
    },
    async reorderStages(_projectId, pipelineId, ids) {
      failIfAsked()
      const found = pipeline(pipelineId)
      found.stages = arrange(found.stages, ids)
      return structuredClone(found.stages)
    },
    async removeStage(_projectId, pipelineId, stageId) {
      failIfAsked()
      const found = pipeline(pipelineId)
      found.stages = renumber(found.stages.filter((s) => s.id !== stageId))
    },
    async listLostReasons() {
      if (deny) throw new RolesApiError(403, 'PERMISSION_DENIED')
      return structuredClone(api.groups)
    },
    async createGroup(_projectId, name) {
      failIfAsked()
      const created: LostReasonGroupSummary = {
        id: fakeId(),
        name,
        position: api.groups.length + 1,
        archivedAt: null,
        reasons: [],
      }
      api.groups.push(created)
      return structuredClone(created)
    },
    async updateGroup(_projectId, id, change) {
      failIfAsked()
      const found = group(id)
      if (change.name !== undefined) found.name = change.name
      if (change.archived !== undefined) {
        found.archivedAt = change.archived ? '2026-11-04T12:00:00.000Z' : null
      }
      return structuredClone(found)
    },
    async reorderGroups(_projectId, ids) {
      failIfAsked()
      api.groups = arrange(api.groups, ids)
      return structuredClone(api.groups)
    },
    async createReason(_projectId, id, name) {
      failIfAsked()
      const found = group(id)
      const created: LostReasonSummary = {
        id: fakeId(),
        groupId: id,
        name,
        position: found.reasons.length + 1,
        archivedAt: null,
      }
      found.reasons.push(created)
      return structuredClone(created)
    },
    async updateReason(_projectId, reasonId, change) {
      failIfAsked()
      const found = api.groups.flatMap((g) => g.reasons).find((r) => r.id === reasonId)
      if (!found) throw new RolesApiError(404, 'NOT_FOUND')
      if (change.name !== undefined) found.name = change.name
      if (change.archived !== undefined) {
        found.archivedAt = change.archived ? '2026-11-04T12:00:00.000Z' : null
      }
      return structuredClone(found)
    },
    async reorderReasons(_projectId, id, ids) {
      failIfAsked()
      const found = group(id)
      found.reasons = arrange(found.reasons, ids)
      return structuredClone(found)
    },
  }
  return api
}
