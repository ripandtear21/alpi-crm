import { fullPermissions, type RolePermissions } from '@alpi/shared'
import {
  type Task,
  type TaskChange,
  type TaskFile,
  type TaskInput,
  type TaskLinkRef,
  type TaskListQuery,
  type TaskOwner,
  type TasksApi,
  TasksApiError,
  type TaskTypeSummary,
} from './tasks-api.ts'

// Подставной клиент задач для тестов: задачи, типы, ответственные и записи для привязки — в
// памяти, как их отдаёт API. `calls` — запросы, которые сделал клиент (тесты проверяют тело
// создания и перечитывание дня). `failNextWith` — следующая запись задачи (создать, изменить,
// выполнить) отклоняется этим отказом, как API. `files` — файлы задач (тикет crm-pipedrive-sync/46), новые
// сверху; `permissions` — права роли.

export const FAKE_TASK_IDS = {
  me: 'user-me',
  olena: 'user-olena',
  call: '00000000-0000-4000-9400-000000000001',
  meeting: '00000000-0000-4000-9400-000000000002',
  archived: '00000000-0000-4000-9400-000000000003',
  deal: '00000000-0000-4000-9400-000000000010',
  contact: '00000000-0000-4000-9400-000000000020',
  otherContact: '00000000-0000-4000-9400-000000000021',
  organization: '00000000-0000-4000-9400-000000000030',
} as const

const ids = FAKE_TASK_IDS

export interface FakeRecord {
  id: string
  name: string
}

export interface FakeDeal extends FakeRecord {
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  organizationId: string | null
}

export interface FakeContact extends FakeRecord {
  organizationId: string | null
}

export interface FakeTasksApi extends TasksApi {
  tasks: Task[]
  taskTypes: TaskTypeSummary[]
  taskOwners: TaskOwner[]
  deals: FakeDeal[]
  contacts: FakeContact[]
  organizations: FakeRecord[]
  permissions: RolePermissions
  taskFiles: (TaskFile & { taskId: string })[]
  calls: {
    list: TaskListQuery[]
    create: TaskInput[]
    update: { taskId: string; change: TaskChange }[]
    complete: { taskId: string; result: string | null }[]
    reopen: string[]
  }
  failNextWith: { status: number; code: string; path?: string } | null
}

let counter = 100
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9500-${String(counter).padStart(12, '0')}`
}

/** Задача с разумными значениями; поля — из `fields`. */
export function fakeTask(fields: Partial<Task> = {}): Task {
  const now = '2026-12-03T09:00:00.000Z'
  return {
    id: fakeId(),
    typeId: ids.call,
    subject: 'Задача',
    startDate: '2026-12-10',
    startTime: null,
    endDate: fields.startDate === undefined ? '2026-12-10' : fields.startDate,
    endTime: null,
    priority: null,
    busy: 'busy',
    note: null,
    location: null,
    ownerId: ids.me,
    dealId: null,
    organizationId: null,
    contactIds: [],
    doneAt: null,
    doneBy: null,
    result: null,
    createdBy: ids.me,
    createdByApiKeyId: null,
    createdAt: now,
    updatedAt: now,
    ...fields,
  }
}

/** Файл задачи с разумными значениями; поля — из `fields`. */
export function fakeTaskFile(
  taskId: string,
  fields: Partial<TaskFile> = {},
): TaskFile & { taskId: string } {
  return {
    taskId,
    id: fakeId(),
    name: 'договір.pdf',
    url: null,
    contentType: 'application/pdf',
    size: 2048,
    authorId: ids.me,
    authorName: 'Я Менеджер',
    createdAt: '2026-12-03T09:00:00.000Z',
    ...fields,
  }
}

/** Период задачи пересекает [from, to] — как отбор API: задачи без даты в периоде нет. */
function overlaps(task: Task, query: TaskListQuery): boolean {
  if (task.startDate === null || task.endDate === null) return !query.from && !query.to
  if (query.from && task.endDate < query.from) return false
  if (query.to && task.startDate > query.to) return false
  return true
}

function doneMatches(task: Task, done: TaskListQuery['done'] = 'all'): boolean {
  if (done === 'all') return true
  return done === 'true' ? task.doneAt !== null : task.doneAt === null
}

/**
 * Два ответственных (я и Олена), типы «Дзвінок», «Зустріч» и архивный «Дожим», сделка «Курс
 * англійської» с основным контактом Оленою Тестовою и організацією «ТОВ Тестова школа».
 */
export function fakeTasksApi(): FakeTasksApi {
  function failIfAsked() {
    const failure = api.failNextWith
    if (failure) {
      api.failNextWith = null
      throw new TasksApiError(failure.status, failure.code, failure.path ?? null)
    }
  }

  function found(taskId: string): Task {
    const task = api.tasks.find((t) => t.id === taskId)
    if (!task) throw new TasksApiError(404, 'TASK_NOT_FOUND')
    return task
  }

  function ref(records: FakeRecord[], id: string): TaskLinkRef {
    return { id, name: records.find((r) => r.id === id)?.name ?? null }
  }

  const api: FakeTasksApi = {
    tasks: [],
    taskTypes: [
      { id: ids.call, name: 'Дзвінок', icon: 'call', position: 1, archivedAt: null },
      { id: ids.meeting, name: 'Зустріч', icon: 'meeting', position: 2, archivedAt: null },
      {
        id: ids.archived,
        name: 'Дожим',
        icon: 'tool',
        position: 3,
        archivedAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    taskOwners: [
      { id: ids.me, name: 'Я Менеджер' },
      { id: ids.olena, name: 'Олена Колега' },
    ],
    deals: [
      {
        id: ids.deal,
        name: 'Курс англійської',
        primaryContactId: ids.contact,
        organizationId: ids.organization,
      },
    ],
    contacts: [
      { id: ids.contact, name: 'Олена Тестова', organizationId: ids.organization },
      { id: ids.otherContact, name: 'Петро Пробний', organizationId: null },
    ],
    organizations: [{ id: ids.organization, name: 'ТОВ Тестова школа' }],
    permissions: fullPermissions(),
    taskFiles: [],
    calls: { list: [], create: [], update: [], complete: [], reopen: [] },
    failNextWith: null,

    async list(_projectId, query) {
      api.calls.list.push({ ...query })
      return structuredClone(
        api.tasks.filter(
          (task) =>
            overlaps(task, query) &&
            doneMatches(task, query.done) &&
            (query.owner === undefined || task.ownerId === query.owner),
        ),
      )
    },
    async get(_projectId, taskId) {
      return structuredClone(found(taskId))
    },
    async create(_projectId, input) {
      api.calls.create.push(structuredClone(input))
      failIfAsked()
      const type = api.taskTypes.find((t) => t.id === input.typeId)
      const task = fakeTask({ ...input, subject: input.subject || (type?.name ?? '') })
      api.tasks.push(task)
      return structuredClone(task)
    },
    async update(_projectId, taskId, change) {
      api.calls.update.push({ taskId, change: structuredClone(change) })
      failIfAsked()
      const task = found(taskId)
      Object.assign(task, change)
      return structuredClone(task)
    },
    async complete(_projectId, taskId, result) {
      api.calls.complete.push({ taskId, result })
      failIfAsked()
      const task = found(taskId)
      task.doneAt ??= new Date().toISOString()
      task.doneBy = ids.me
      task.result = result
      return structuredClone(task)
    },
    async reopen(_projectId, taskId) {
      api.calls.reopen.push(taskId)
      failIfAsked()
      const task = found(taskId)
      task.doneAt = null
      task.doneBy = null
      task.result = null
      return structuredClone(task)
    },
    async owners() {
      return structuredClone(api.taskOwners)
    },
    async types() {
      return structuredClone([...api.taskTypes].sort((a, b) => a.position - b.position))
    },
    async anchorLinks(_projectId, anchor) {
      if (anchor.entity === 'organizations') {
        return { deal: null, contacts: [], organization: ref(api.organizations, anchor.id) }
      }
      if (anchor.entity === 'contacts') {
        const contact = api.contacts.find((c) => c.id === anchor.id)
        return {
          deal: null,
          contacts: [ref(api.contacts, anchor.id)],
          organization: contact?.organizationId
            ? ref(api.organizations, contact.organizationId)
            : null,
        }
      }
      const deal = api.deals.find((d) => d.id === anchor.id)
      if (!deal) return { deal: { id: anchor.id, name: null }, contacts: [], organization: null }
      return {
        deal: { id: deal.id, name: deal.name },
        contacts: deal.primaryContactId ? [ref(api.contacts, deal.primaryContactId)] : [],
        organization: deal.organizationId ? ref(api.organizations, deal.organizationId) : null,
      }
    },
    async linkNames(_projectId, task) {
      return {
        deal: task.dealId ? ref(api.deals, task.dealId) : null,
        contacts: task.contactIds.map((id) => ref(api.contacts, id)),
        organization: task.organizationId ? ref(api.organizations, task.organizationId) : null,
      }
    },
    async search(_projectId, kind, query) {
      const records =
        kind === 'deal' ? api.deals : kind === 'contact' ? api.contacts : api.organizations
      const lower = query.toLowerCase()
      return records
        .filter((r) => r.name.toLowerCase().includes(lower))
        .map((r) => ({ id: r.id, name: r.name }))
    },
    async access() {
      return { permissions: structuredClone(api.permissions) }
    },
    async files(_projectId, taskId) {
      return structuredClone(api.taskFiles.filter((file) => file.taskId === taskId))
    },
    async uploadFile(_projectId, taskId, file) {
      const { name, size, type: contentType } = file
      api.taskFiles.unshift(fakeTaskFile(taskId, { name, size, contentType }))
    },
    async downloadFile() {
      return new Blob(['file'])
    },
    async deleteFile(_projectId, _taskId, fileId) {
      api.taskFiles = api.taskFiles.filter((file) => file.id !== fileId)
    },
  }
  return api
}
