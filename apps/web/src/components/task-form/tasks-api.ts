import type { ProjectAccess, TaskBusy, TaskPriority } from '@alpi/shared'
import type { TaskTypeSummary } from '../../routes/settings/task-types-api.ts'
import { projectHeaders } from '../project-switcher/projects-api.ts'
import { createTimelineApi } from '../timeline/timeline-api.ts'

// Запросы задач к API (apps/api/src/tasks, тикет crm-tasks/04): `/api/v1/tasks`, всё — в
// контексте проекта. Дата — YYYY-MM-DD, время — HH:MM в часовом поясе проекта; без времени —
// задача на день. Форме ещё нужны типы задач (`/api/v1/task-types`), подписи сделки, людей и
// организации (`/api/v1/deals|contacts|organizations/:id`) и поиск по ним (`/api/v1/search`).
// Отказ — TasksApiError с кодом и `details.path` ответа: форма пишет по ним понятный текст. Файл задачи
// (тикет crm-pipedrive-sync/46) отправляют, скачивают и удаляют запросы файлов ленты, с их отказом —
// TimelineApiError.

export type { TaskTypeSummary }

/** Задача — как её отдаёт API. */
export interface Task {
  id: string
  typeId: string
  subject: string
  /** null — задача без даты (тикет crm-tasks/16): тогда пусты и конец, и время. */
  startDate: string | null
  /** HH:MM; null — задача на день. */
  startTime: string | null
  endDate: string | null
  endTime: string | null
  priority: TaskPriority | null
  busy: TaskBusy
  note: string | null
  /** Место: текст или адрес встречи (тикет crm-deals/23). */
  location: string | null
  ownerId: string
  dealId: string | null
  organizationId: string | null
  contactIds: string[]
  /** Когда выполнена; null — открыта. */
  doneAt: string | null
  doneBy: string | null
  result: string | null
  createdBy: string | null
  createdByApiKeyId: string | null
  createdAt: string
  updatedAt: string
}

/** Тело создания задачи: всё, что задаёт форма. */
export interface TaskInput {
  typeId: string
  /** Пусто — API подставит название типа. */
  subject: string | null
  /** null — без даты: endDate, startTime и endTime — тоже null. */
  startDate: string | null
  startTime: string | null
  endDate: string | null
  /** Только вместе с startTime. */
  endTime: string | null
  priority: TaskPriority | null
  busy: TaskBusy
  note: string | null
  /** Место: текст или адрес встречи (тикет crm-deals/23). */
  location: string | null
  ownerId: string
  dealId: string | null
  organizationId: string | null
  contactIds: string[]
}

/** Изменение задачи: только переданные поля; contactIds заменяет людей целиком. */
export type TaskChange = Partial<TaskInput>

/** Отбор задач списка (`GET /v1/tasks`): период пересекает [from, to]. */
export interface TaskListQuery {
  from?: string
  to?: string
  owner?: string
  /** false — открытые, true — выполненные, all — все (без `done` API отдаёт все задачи). */
  done?: 'false' | 'true' | 'all'
}

/** Участник проекта, которого можно назначить ответственным. */
export interface TaskOwner {
  id: string
  name: string
  /** Отключён, но за ним ещё есть записи (тикет crm-build/28); только в списке для фильтра. */
  disabled?: true
}

/** Сделка, человек или организация у задачи — с подписью. */
export interface TaskLinkRef {
  id: string
  /** null — запись не видна пользователю (вне охвата) или удалена. */
  name: string | null
}

/** Привязка задачи с подписями — то, что показывает форма. */
export interface TaskLinks {
  deal: TaskLinkRef | null
  contacts: TaskLinkRef[]
  organization: TaskLinkRef | null
}

export type TaskLinkKind = 'deal' | 'contact' | 'organization'

/**
 * Запись, из которой ставят задачу: сделка (с её основным контактом и организацией), контакт
 * (с его организацией) или организация.
 */
export interface TaskAnchor {
  entity: 'deals' | 'contacts' | 'organizations'
  id: string
}

/** Файл задачи, как его отдаёт `/tasks/:id/files` (apps/api/src/files/files.ts, FileView). */
export interface TaskFile {
  id: string
  name: string
  /** Файл-ссылка: адрес https; тогда типа и размера нет. */
  url: string | null
  contentType: string | null
  size: number | null
  /** Автор-пользователь; null — ключ API. */
  authorId: string | null
  /** Имя пользователя или название ключа; null — автор в этом проекте не состоит. */
  authorName: string | null
  createdAt: string
}

export class TasksApiError extends Error {
  readonly status: number
  readonly code: string
  /** `details.path` отказа — поле, из-за которого отказ (`ownerId`, `dealId`…). */
  readonly path: string | null

  constructor(status: number, code: string, path: string | null = null) {
    super(`Задачи: API ответил ${status}${code ? ` ${code}` : ''}`)
    this.name = 'TasksApiError'
    this.status = status
    this.code = code
    this.path = path
  }
}

export interface TasksApi {
  /** Все задачи по отбору (страницы API — подряд до конца). */
  list(projectId: string, query: TaskListQuery): Promise<Task[]>
  get(projectId: string, taskId: string): Promise<Task>
  create(projectId: string, input: TaskInput): Promise<Task>
  update(projectId: string, taskId: string, change: TaskChange): Promise<Task>
  complete(projectId: string, taskId: string, result: string | null): Promise<Task>
  reopen(projectId: string, taskId: string): Promise<Task>
  /** Кого пользователь может назначить ответственным (`/v1/tasks/owners?for=write`). */
  owners(projectId: string): Promise<TaskOwner[]>
  /** Типы задач по порядку, вместе с архивными: архивный тип нужен старой задаче. */
  types(projectId: string): Promise<TaskTypeSummary[]>
  /** Привязка новой задачи из записи: сделка — с основным контактом и организацией. */
  anchorLinks(projectId: string, anchor: TaskAnchor): Promise<TaskLinks>
  /** Подписи привязки существующей задачи. */
  linkNames(
    projectId: string,
    task: Pick<Task, 'dealId' | 'organizationId' | 'contactIds'>,
  ): Promise<TaskLinks>
  /** Поиск сделок, людей или организаций для привязки. */
  search(projectId: string, kind: TaskLinkKind, query: string): Promise<TaskLinkRef[]>
  /** Права пользователя в проекте: можно ли приложить и убрать файл задачи. */
  access(projectId: string): Promise<Pick<ProjectAccess, 'permissions'>>
  /** Все файлы задачи, новые сверху. */
  files(projectId: string, taskId: string): Promise<TaskFile[]>
  uploadFile(projectId: string, taskId: string, file: File): Promise<unknown>
  downloadFile(projectId: string, taskId: string, fileId: string): Promise<Blob>
  /** Убрать файл в корзину проекта. */
  deleteFile(projectId: string, taskId: string, fileId: string): Promise<void>
}

/** Размер страницы списка задач — наибольший, что принимает API (PAGE_LIMIT_MAX). */
const PAGE_LIMIT = 200

const ENTITY_PATH: Record<TaskLinkKind, string> = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
}

interface ProblemBody {
  code?: unknown
  details?: { path?: unknown } | null
}

interface DealBody {
  id: string
  title: string
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  organizationId: string | null
}

interface ContactBody {
  id: string
  firstName: string
  lastName: string | null
  organizationId: string | null
}

interface OrganizationBody {
  id: string
  name: string
}

interface SearchBody {
  deals?: { items?: { id: string; title: string }[] }
  contacts?: { items?: { id: string; firstName: string; lastName: string | null }[] }
  organizations?: { items?: { id: string; name: string }[] }
}

export function contactName(contact: { firstName: string; lastName: string | null }): string {
  return [contact.firstName, contact.lastName].filter(Boolean).join(' ')
}

export function createTasksApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): TasksApi {
  const attached = createTimelineApi(fetchImpl)

  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    root = '/api/v1',
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`${root}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as ProblemBody | null
      const path = payload?.details?.path
      throw new TasksApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
        typeof path === 'string' ? path : null,
      )
    }
    return (await res.json()) as T
  }

  /** Все страницы списка `path` подряд. */
  async function pages<T>(projectId: string, path: string, params: URLSearchParams): Promise<T[]> {
    const items: T[] = []
    params.set('limit', String(PAGE_LIMIT))
    let cursor: string | null = null
    do {
      if (cursor) params.set('cursor', cursor)
      const page: { data: T[]; next_cursor: string | null } = await send(
        projectId,
        'GET',
        `${path}?${params}`,
      )
      items.push(...page.data)
      cursor = page.next_cursor
    } while (cursor)
    return items
  }

  /** Запись по id; не видна или удалена — null: подпись «нет доступа» вместо отказа формы. */
  async function find<T>(projectId: string, kind: TaskLinkKind, id: string): Promise<T | null> {
    try {
      return await send<T>(projectId, 'GET', `/${ENTITY_PATH[kind]}/${encodeURIComponent(id)}`)
    } catch (error) {
      if (error instanceof TasksApiError && (error.status === 404 || error.status === 403)) {
        return null
      }
      throw error
    }
  }

  async function contactRef(projectId: string, id: string): Promise<TaskLinkRef> {
    const found = await find<ContactBody>(projectId, 'contact', id)
    return { id, name: found ? contactName(found) : null }
  }

  async function organizationRef(projectId: string, id: string): Promise<TaskLinkRef> {
    const found = await find<OrganizationBody>(projectId, 'organization', id)
    return { id, name: found?.name ?? null }
  }

  async function dealRef(projectId: string, id: string): Promise<TaskLinkRef> {
    const found = await find<DealBody>(projectId, 'deal', id)
    return { id, name: found?.title ?? null }
  }

  return {
    async list(projectId, query) {
      const params = new URLSearchParams({ limit: String(PAGE_LIMIT) })
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.set(key, value)
      }
      return pages<Task>(projectId, '/tasks', params)
    },
    get: (projectId, taskId) => send(projectId, 'GET', `/tasks/${encodeURIComponent(taskId)}`),
    create: (projectId, input) => send(projectId, 'POST', '/tasks', input),
    update: (projectId, taskId, change) =>
      send(projectId, 'PATCH', `/tasks/${encodeURIComponent(taskId)}`, change),
    complete: (projectId, taskId, result) =>
      send(projectId, 'POST', `/tasks/${encodeURIComponent(taskId)}/complete`, { result }),
    reopen: (projectId, taskId) =>
      send(projectId, 'POST', `/tasks/${encodeURIComponent(taskId)}/reopen`, {}),
    owners: (projectId) => send(projectId, 'GET', '/tasks/owners?for=write'),
    types: (projectId) => send(projectId, 'GET', '/task-types?archived=true'),

    async anchorLinks(projectId, anchor) {
      if (anchor.entity === 'organizations') {
        return {
          deal: null,
          contacts: [],
          organization: await organizationRef(projectId, anchor.id),
        }
      }
      if (anchor.entity === 'contacts') {
        const contact = await find<ContactBody>(projectId, 'contact', anchor.id)
        return {
          deal: null,
          contacts: [{ id: anchor.id, name: contact ? contactName(contact) : null }],
          organization: contact?.organizationId
            ? await organizationRef(projectId, contact.organizationId)
            : null,
        }
      }
      const deal = await find<DealBody>(projectId, 'deal', anchor.id)
      if (!deal) return { deal: { id: anchor.id, name: null }, contacts: [], organization: null }
      const [contact, organization] = await Promise.all([
        deal.primaryContactId ? contactRef(projectId, deal.primaryContactId) : null,
        deal.organizationId ? organizationRef(projectId, deal.organizationId) : null,
      ])
      return {
        deal: { id: deal.id, name: deal.title },
        contacts: contact ? [contact] : [],
        organization,
      }
    },

    async linkNames(projectId, task) {
      const [deal, contacts, organization] = await Promise.all([
        task.dealId ? dealRef(projectId, task.dealId) : null,
        Promise.all(task.contactIds.map((id) => contactRef(projectId, id))),
        task.organizationId ? organizationRef(projectId, task.organizationId) : null,
      ])
      return { deal, contacts, organization }
    },

    async search(projectId, kind, query) {
      const found = await send<SearchBody>(
        projectId,
        'GET',
        `/search?${new URLSearchParams({ q: query })}`,
      )
      if (kind === 'deal') {
        return (found.deals?.items ?? []).map((deal) => ({ id: deal.id, name: deal.title }))
      }
      if (kind === 'contact') {
        return (found.contacts?.items ?? []).map((c) => ({ id: c.id, name: contactName(c) }))
      }
      return (found.organizations?.items ?? []).map((org) => ({ id: org.id, name: org.name }))
    },

    access: (projectId) => send(projectId, 'GET', '/project/access', undefined, '/api'),
    files: (projectId, taskId) =>
      pages(projectId, `/tasks/${encodeURIComponent(taskId)}/files`, new URLSearchParams()),
    uploadFile: (projectId, taskId, file) => attached.uploadFile(projectId, 'tasks', taskId, file),
    downloadFile: (projectId, taskId, fileId) =>
      attached.downloadFile(projectId, 'tasks', taskId, fileId),
    deleteFile: (projectId, taskId, fileId) =>
      attached.deleteFile(projectId, 'tasks', taskId, fileId),
  }
}
