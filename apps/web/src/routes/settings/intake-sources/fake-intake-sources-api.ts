import {
  type FieldDefinitionSummary,
  fullPermissions,
  type InboundReplayStatus,
  type InboundRequestView,
  type IntakeSourceField,
  type IntakeSourceSummary,
  type PipelineSummary,
  type RolePermissions,
  type UnlinkedViewItem,
} from '@alpi/shared'
import { fakeField } from '../fields/fake-fields-api.ts'
import { RolesApiError } from '../roles-api.ts'
import type { IntakeSourcesApi } from './intake-sources-api.ts'

// Подставной клиент экрана «Джерела» для тестов и снимков экрана: источники, журнал входящих и
// «провести заново» в памяти; ключи, имена, телефоны и email выдуманные. `permissions` — права
// пользователя; `isAdmin` — администратор ли он (иначе ход «провести заново» отвечает 403, как
// API); `replayRunningPolls` — сколько запросов хода после запуска задача ещё «идёт»;
// `replayFails` — задача кончается сбоем («не завершилось»); `replayStatusError` — запрос хода
// отвечает этим кодом (не 403); `calls` — что вызывали. `fields` — поля сделки проекта для
// соответствий (тикет crm-intake/16), `keyNames` — ключи из последних заявок.

export interface FakeIntakeSourcesApi extends IntakeSourcesApi {
  sources: IntakeSourceSummary[]
  journal: Map<string, InboundRequestView[]>
  /** Просмотры без клиента по источникам. */
  unlinked: Map<string, UnlinkedViewItem[]>
  fields: FieldDefinitionSummary[]
  pipelineList: PipelineSummary[]
  keyNames: string[]
  calls: { method: string; sourceId?: string; input?: unknown }[]
  /** Ключи, которые выдал подставной API (создание и смена ключа). */
  issuedKeys: string[]
}

const AUTHOR = { id: 'user-1', name: 'Ірина Тестова' }
const DAY_MS = 24 * 60 * 60 * 1000

let counter = 0
function fakeUuid(prefix: string): string {
  counter += 1
  return `00000000-0000-4000-${prefix}-${String(counter).padStart(12, '0')}`
}

/** Выдуманный ключ нужной формы: `alpi_src_` и 43 символа; первые 12 у каждого свои. */
function fakeKey(): string {
  counter += 1
  return `alpi_src_${String(counter % 1000).padStart(3, '0')}${'k'.repeat(40)}`
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

function pipeline(
  name: string,
  archivedAt: string | null = null,
  stages: string[] = [],
): PipelineSummary {
  const id = fakeUuid('9700')
  return {
    id,
    code: name,
    name,
    position: 1,
    isUpsell: false,
    archivedAt,
    stages: stages.map((stage, i) => ({
      id: fakeUuid('9701'),
      pipelineId: id,
      name: stage,
      position: i + 1,
    })),
  }
}

function source(
  name: string,
  pipelineOf: PipelineSummary,
  extra: Partial<IntakeSourceSummary> = {},
): IntakeSourceSummary {
  return {
    id: fakeUuid('9800'),
    name,
    pipeline: { id: pipelineOf.id, name: pipelineOf.name },
    stage: null,
    dealMode: 'open_deal',
    fields: [],
    keyPrefix: fakeKey().slice(0, 12),
    createdAt: ago(10 * DAY_MS),
    createdBy: AUTHOR,
    lastUsedAt: null,
    disabledAt: null,
    disabledBy: null,
    ...extra,
  }
}

function request(
  sourceId: string,
  receivedAt: string,
  fields: Partial<InboundRequestView> & Pick<InboundRequestView, 'outcome' | 'statusCode' | 'body'>,
): InboundRequestView {
  return {
    id: fakeUuid('9900'),
    channel: 'intake.registration',
    sourceId,
    receivedAt,
    errorCode: null,
    eventId: null,
    result: null,
    warnings: [],
    fieldIssues: [],
    replayOf: null,
    ...fields,
  }
}

/**
 * Журнал источника: принятый запрос, его повтор, ошибка, заявка с пометками и проведённый заново
 * (новые сверху).
 */
function sampleJournal(sourceId: string): InboundRequestView[] {
  const ids = {
    registration_id: '00000000-0000-4000-9a00-000000000001',
    contact_id: '00000000-0000-4000-9a00-000000000002',
    deal_id: '00000000-0000-4000-9a00-000000000003',
  }
  const acceptedBody =
    '{"event_id":"form-0001","phone":"+380501234567","name":"Олена Тестова","form":"Вебінар"}'
  const accepted = request(sourceId, ago(3 * 60 * 60 * 1000), {
    outcome: 'accepted',
    statusCode: 201,
    eventId: 'form-0001',
    body: acceptedBody,
    result: ids,
    warnings: ['OWNER_NOT_FOUND'],
  })
  const repeat = request(sourceId, ago(2 * 60 * 60 * 1000), {
    outcome: 'repeat',
    statusCode: 200,
    eventId: 'form-0001',
    body: acceptedBody,
    result: ids,
  })
  const error = request(sourceId, ago(60 * 60 * 1000), {
    outcome: 'error',
    statusCode: 400,
    errorCode: 'INVALID_EVENT_ID',
    body: '{"name":"Без event_id"}',
  })
  const marked = request(sourceId, ago(30 * 60 * 1000), {
    outcome: 'accepted',
    statusCode: 201,
    eventId: 'form-0002',
    body: '{"event_id":"form-0002","phone":"немає"}',
    result: {
      registration_id: '00000000-0000-4000-9a00-000000000004',
      contact_id: '00000000-0000-4000-9a00-000000000005',
      deal_id: '00000000-0000-4000-9a00-000000000006',
    },
    warnings: ['PHONE_INVALID', 'CONTACT_KEYS_MISSING', 'EMAIL_INVALID', 'NEWER_WARNING'],
  })
  const replayed = request(sourceId, ago(10 * 60 * 1000), {
    outcome: 'repeat',
    statusCode: 200,
    eventId: 'form-0001',
    body: acceptedBody,
    result: ids,
    replayOf: accepted.id,
  })
  return [replayed, marked, error, repeat, accepted]
}

export function fakeIntakeSourcesApi({
  permissions = fullPermissions(),
  isAdmin = true,
  replayRunningPolls = 0,
  replayFails = false,
  replayStatusError = null,
}: {
  permissions?: RolePermissions
  isAdmin?: boolean
  replayRunningPolls?: number
  replayFails?: boolean
  replayStatusError?: number | null
} = {}): FakeIntakeSourcesApi {
  const sales = pipeline('Продажі', null, ['Новий', 'Зателефонувати'])
  const events = pipeline('Заходи', null, ['Заявка', 'Підтверджено'])
  const archived = pipeline('Стара воронка', ago(DAY_MS))
  const webinar = source('Лендинг вебінару', sales, { lastUsedAt: ago(10 * 60 * 1000) })
  const tilda = source('Tilda: старі форми', sales, {
    disabledAt: ago(2 * DAY_MS),
    disabledBy: AUTHOR,
  })
  const sources = [webinar, tilda]
  const pipelineList = [sales, events, archived]
  const fields = [
    fakeField({ id: fakeUuid('9702'), nameUk: 'Місто', nameRu: 'Город' }),
    fakeField({ id: fakeUuid('9702'), nameUk: 'Бюджет', type: 'number', pipelines: [events.id] }),
    fakeField({ id: fakeUuid('9702'), nameUk: 'Старе поле', archivedAt: ago(DAY_MS) }),
    fakeField({ id: fakeUuid('9702'), nameUk: 'Внесок', nameRu: 'Взнос', type: 'money' }),
  ]
  const keyNames = ['course', 'utm_source']
  const journal = new Map<string, InboundRequestView[]>([
    [webinar.id, sampleJournal(webinar.id)],
    [tilda.id, []],
  ])
  const unlinked = new Map<string, UnlinkedViewItem[]>()
  const calls: FakeIntakeSourcesApi['calls'] = []
  const issuedKeys: string[] = []
  let replay: InboundReplayStatus = { latest: null }
  let runningPolls = 0

  const find = (id: string) => {
    const found = sources.find((s) => s.id === id)
    if (!found) throw new RolesApiError(404, 'INTAKE_SOURCE_NOT_FOUND')
    return found
  }
  const issue = (target: IntakeSourceSummary) => {
    const key = fakeKey()
    issuedKeys.push(key)
    target.keyPrefix = key.slice(0, 12)
    return { source: { ...target }, key }
  }

  return {
    sources,
    journal,
    unlinked,
    fields,
    pipelineList,
    keyNames,
    calls,
    issuedKeys,
    access: async () => ({ userId: AUTHOR.id, teamId: null, teams: [], isAdmin, permissions }),
    list: async () => sources.map((s) => ({ ...s })),
    pipelines: async () => pipelineList,
    // Как API: без архивных.
    dealFields: async () => structuredClone(fields.filter((field) => field.archivedAt === null)),
    keys: async () => [...keyNames],
    create: async (_projectId, input) => {
      calls.push({ method: 'create', input })
      if (sources.some((s) => s.name === input.name)) {
        throw new RolesApiError(409, 'INTAKE_SOURCE_NAME_TAKEN')
      }
      const chosen = pipelineList.find((p) => p.id === input.pipelineId) ?? sales
      const created = source(input.name, chosen, {
        createdAt: new Date().toISOString(),
        dealMode: input.dealMode ?? 'open_deal',
      })
      sources.unshift(created)
      journal.set(created.id, [])
      return issue(created)
    },
    update: async (_projectId, id, input) => {
      calls.push({ method: 'update', sourceId: id, input })
      const target = find(id)
      if (
        input.fieldsBefore &&
        input.fieldsBefore.join() !== target.fields.map((field) => field.id).join()
      ) {
        throw new RolesApiError(409, 'INTAKE_SOURCE_FIELDS_CHANGED')
      }
      if (input.name !== undefined) target.name = input.name
      if (input.dealMode !== undefined) target.dealMode = input.dealMode
      if (input.pipelineId !== undefined) {
        const chosen = pipelineList.find((p) => p.id === input.pipelineId) ?? sales
        const stage = chosen.stages.find((item) => item.id === input.stageId)
        target.pipeline = { id: chosen.id, name: chosen.name }
        target.stage = stage ? { id: stage.id, name: stage.name, deleted: false } : null
      }
      if (input.fields !== undefined) {
        target.fields = input.fields.flatMap((item): IntakeSourceField[] => {
          if ('id' in item) return target.fields.filter((saved) => saved.id === item.id)
          if ('target' in item) {
            return [{ ...item, id: fakeUuid('9703'), field: null, hidden: false, problem: null }]
          }
          const { fieldId, ...mapping } = item
          const field = fields.find((candidate) => candidate.id === fieldId)
          return field
            ? [{ ...mapping, id: fakeUuid('9703'), field, hidden: false, problem: null }]
            : []
        })
      }
      return { ...target }
    },
    reissueKey: async (_projectId, id) => {
      calls.push({ method: 'reissueKey', sourceId: id })
      return issue(find(id))
    },
    disable: async (_projectId, id) => {
      calls.push({ method: 'disable', sourceId: id })
      const target = find(id)
      if (target.disabledAt) throw new RolesApiError(409, 'INTAKE_SOURCE_DISABLED')
      target.disabledAt = new Date().toISOString()
      target.disabledBy = AUTHOR
      return { ...target }
    },
    enable: async (_projectId, id) => {
      calls.push({ method: 'enable', sourceId: id })
      const target = find(id)
      if (!target.disabledAt) throw new RolesApiError(409, 'INTAKE_SOURCE_ENABLED')
      target.disabledAt = null
      target.disabledBy = null
      return { ...target }
    },
    requests: async (_projectId, id, query) => {
      calls.push({ method: 'requests', sourceId: id, input: query })
      const rows = (journal.get(id) ?? []).filter(
        (row) => !query.outcome || row.outcome === query.outcome,
      )
      return { data: rows, next_cursor: null }
    },
    unlinkedViews: async (_projectId, id) => ({ data: unlinked.get(id) ?? [], next_cursor: null }),
    replayStatus: async () => {
      calls.push({ method: 'replayStatus' })
      if (replayStatusError !== null) throw new RolesApiError(replayStatusError, '')
      if (!isAdmin) return null
      const latest = replay.latest
      if (latest && latest.finishedAt === null) {
        if (runningPolls > 0) {
          runningPolls -= 1
        } else {
          replay = {
            latest: {
              ...latest,
              finishedAt: new Date().toISOString(),
              failed: replayFails,
              counts: replayFails ? null : { accepted: 1, repeats: 3, errors: 1 },
            },
          }
        }
      }
      return replay
    },
    replay: async (_projectId, since) => {
      calls.push({ method: 'replay', input: since })
      if (!isAdmin) throw new RolesApiError(403, 'PERMISSION_DENIED')
      if (Date.parse(since) < Date.now() - 30 * DAY_MS) {
        throw new RolesApiError(422, 'REPLAY_TOO_OLD')
      }
      const until = new Date().toISOString()
      runningPolls = replayRunningPolls
      replay = {
        latest: {
          since,
          until,
          startedAt: until,
          startedBy: AUTHOR,
          finishedAt: null,
          failed: false,
          counts: null,
        },
      }
      return { since, until }
    },
  }
}
