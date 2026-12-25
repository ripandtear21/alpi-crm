import type {
  FieldDefinitionSummary,
  KanbanCardFields,
  LostReasonGroupSummary,
  LostReasonSummary,
  PipelineRequiredFields,
  PipelineSummary,
  ProjectAccess,
  ProjectSettings,
  RecordFieldRule,
  RequiredRecord,
  StageSummary,
} from '@alpi/shared'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { projectAccess, RolesApiError } from './roles-api.ts'

// Запросы воронок, этапов и причин проигрыша к API (apps/api/src/pipelines/pipelines.ts,
// apps/api/src/lost-reasons/lost-reasons.ts): `/api/v1/...`, все — в контексте проекта.
// Отказ — RolesApiError с кодом ответа, как у остальных экранов настроек.

/**
 * Этап на экране воронок: вдобавок к StageSummary — срок неактивности «Неактивна (днів)»
 * (тикет crm-filters/14, apps/api/src/pipelines/pipelines.ts, StageView); null — выключено.
 */
export interface SettingsStage extends StageSummary {
  rottingDays: number | null
}

/** Воронка экрана воронок: этапы со сроком неактивности. */
export interface SettingsPipeline extends Omit<PipelineSummary, 'stages'> {
  stages: SettingsStage[]
}

export interface PipelineInput {
  name: string
  code: string
  isUpsell?: boolean
}

export interface PipelineChange {
  name?: string
  code?: string
  isUpsell?: boolean
  archived?: boolean
}

/** Изменение группы или причины проигрыша. */
export interface DirectoryChange {
  name?: string
  archived?: boolean
}

/** Правило на своём поле контакта или организации в запросе. */
export type RecordRuleInput = Pick<RecordFieldRule, 'fieldId' | 'stageId'>

export interface PipelinesApi {
  /** Свои права в проекте: по ним экран показывает кнопки (section-rights.tsx). */
  access(projectId: string): Promise<ProjectAccess>
  list(projectId: string): Promise<SettingsPipeline[]>
  create(projectId: string, input: PipelineInput): Promise<SettingsPipeline>
  update(projectId: string, pipelineId: string, change: PipelineChange): Promise<SettingsPipeline>
  reorder(projectId: string, ids: string[]): Promise<SettingsPipeline[]>
  createStage(projectId: string, pipelineId: string, name: string): Promise<SettingsStage>
  renameStage(
    projectId: string,
    pipelineId: string,
    stageId: string,
    name: string,
  ): Promise<SettingsStage>
  /** Срок неактивности этапа: 1…3650 дней; null — выключить. */
  setStageRotting(
    projectId: string,
    pipelineId: string,
    stageId: string,
    rottingDays: number | null,
  ): Promise<SettingsStage>
  reorderStages(projectId: string, pipelineId: string, ids: string[]): Promise<SettingsStage[]>
  removeStage(projectId: string, pipelineId: string, stageId: string): Promise<void>
  /** Пользовательские поля сделки, видимые пользователю, без архивных (тикет crm-fields/07). */
  dealFields(projectId: string): Promise<FieldDefinitionSummary[]>
  /** Свои поля контакта или организации, видимые пользователю (тикет crm-fields/12). */
  recordFields(projectId: string, entity: RequiredRecord): Promise<FieldDefinitionSummary[]>
  /** Поля карточки канбана воронки (до 3). */
  cardFields(projectId: string, pipelineId: string): Promise<KanbanCardFields>
  setCardFields(
    projectId: string,
    pipelineId: string,
    fieldIds: string[],
  ): Promise<KanbanCardFields>
  /** Обязательные поля в воронке, кроме своих полей сделки (тикеты crm-fields/11 и 12). */
  requiredFields(projectId: string, pipelineId: string): Promise<PipelineRequiredFields>
  /** Заменяет правила воронки целиком; без `custom` правила на своих полях остаются. */
  setRequiredFields(
    projectId: string,
    pipelineId: string,
    rules: PipelineRequiredFields['rules'],
    custom?: RecordRuleInput[],
  ): Promise<PipelineRequiredFields>
  listLostReasons(projectId: string): Promise<LostReasonGroupSummary[]>
  /** Настройка проекта «Вимагати причину програшу» (`GET /project`, тикет crm-deals/25). */
  lostReasonRequired(projectId: string): Promise<boolean>
  /** Изменить её — право «доступ до налаштувань проєкту» (`PUT /project/settings`). */
  setLostReasonRequired(projectId: string, required: boolean): Promise<boolean>
  createGroup(projectId: string, name: string): Promise<LostReasonGroupSummary>
  updateGroup(
    projectId: string,
    groupId: string,
    change: DirectoryChange,
  ): Promise<LostReasonGroupSummary>
  reorderGroups(projectId: string, ids: string[]): Promise<LostReasonGroupSummary[]>
  createReason(projectId: string, groupId: string, name: string): Promise<LostReasonSummary>
  updateReason(
    projectId: string,
    reasonId: string,
    change: DirectoryChange,
  ): Promise<LostReasonSummary>
  reorderReasons(projectId: string, groupId: string, ids: string[]): Promise<LostReasonGroupSummary>
}

export function createPipelinesApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): PipelinesApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    base = '/api/v1',
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new RolesApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  const stages = (pipelineId: string) => `/pipelines/${pipelineId}/stages`
  return {
    access: projectAccess(fetchImpl),
    list: (projectId) => send(projectId, 'GET', '/pipelines'),
    create: (projectId, input) => send(projectId, 'POST', '/pipelines', input),
    update: (projectId, pipelineId, change) =>
      send(projectId, 'PUT', `/pipelines/${pipelineId}`, change),
    reorder: (projectId, ids) => send(projectId, 'PUT', '/pipelines/order', { ids }),
    createStage: (projectId, pipelineId, name) =>
      send(projectId, 'POST', stages(pipelineId), { name }),
    renameStage: (projectId, pipelineId, stageId, name) =>
      send(projectId, 'PUT', `${stages(pipelineId)}/${stageId}`, { name }),
    setStageRotting: (projectId, pipelineId, stageId, rottingDays) =>
      send(projectId, 'PUT', `${stages(pipelineId)}/${stageId}`, { rottingDays }),
    reorderStages: (projectId, pipelineId, ids) =>
      send(projectId, 'PUT', `${stages(pipelineId)}/order`, { ids }),
    removeStage: (projectId, pipelineId, stageId) =>
      send(projectId, 'DELETE', `${stages(pipelineId)}/${stageId}`),
    dealFields: (projectId) => send(projectId, 'GET', '/fields?entity=deal'),
    recordFields: (projectId, entity) => send(projectId, 'GET', `/fields?entity=${entity}`),
    cardFields: (projectId, pipelineId) =>
      send(projectId, 'GET', `/pipelines/${pipelineId}/card-fields`),
    setCardFields: (projectId, pipelineId, fieldIds) =>
      send(projectId, 'PUT', `/pipelines/${pipelineId}/card-fields`, { fieldIds }),
    requiredFields: (projectId, pipelineId) =>
      send(projectId, 'GET', `/pipelines/${pipelineId}/required-fields`),
    setRequiredFields: (projectId, pipelineId, rules, custom) =>
      send(projectId, 'PUT', `/pipelines/${pipelineId}/required-fields`, {
        rules,
        ...(custom === undefined ? {} : { custom }),
      }),
    listLostReasons: (projectId) => send(projectId, 'GET', '/lost-reasons'),
    lostReasonRequired: async (projectId) =>
      (await send<ProjectSettings>(projectId, 'GET', '/project', undefined, '/api'))
        .lostReasonRequired,
    setLostReasonRequired: async (projectId, lostReasonRequired) =>
      (
        await send<ProjectSettings>(
          projectId,
          'PUT',
          '/project/settings',
          { lostReasonRequired } satisfies ProjectSettings,
          '/api',
        )
      ).lostReasonRequired,
    createGroup: (projectId, name) => send(projectId, 'POST', '/lost-reasons/groups', { name }),
    updateGroup: (projectId, groupId, change) =>
      send(projectId, 'PUT', `/lost-reasons/groups/${groupId}`, change),
    reorderGroups: (projectId, ids) =>
      send(projectId, 'PUT', '/lost-reasons/groups/order', { ids }),
    createReason: (projectId, groupId, name) =>
      send(projectId, 'POST', '/lost-reasons', { groupId, name }),
    updateReason: (projectId, reasonId, change) =>
      send(projectId, 'PUT', `/lost-reasons/${reasonId}`, change),
    reorderReasons: (projectId, groupId, ids) =>
      send(projectId, 'PUT', `/lost-reasons/groups/${groupId}/order`, { ids }),
  }
}
