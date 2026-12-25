import { type Page, readPage, type TaskTypeIcon } from '@alpi/shared'
import { projectHeaders } from '../project-switcher/projects-api.ts'
import type { Task, TaskOwner } from '../task-form/tasks-api.ts'

// Лента записи (тикет crm-deals/07, экран — тикет 13): `/api/v1/{deals|contacts|organizations}/
// :id/timeline`, заметки `…/notes` и файлы `…/files` той же записи. Клиент не знает, какая это
// запись: вид и id приходят параметрами — ту же ленту показывают карточки контакта и
// организации (тикет 14).
//
// Блок «Фокус» карточки (тикет crm-tasks/06) читает через этот же клиент открытые задачи записи
// (`/api/v1/tasks?deal|contact|organization=…&done=false`), ответственных в охвате чтения задач
// (`/tasks/owners?for=filter`) и удаляет задачу в корзину. Типы задач, отметка «виконано» и окно
// задачи — клиент задач из контекста (useTasksApi, useCompleteTask, TaskDialog тикета
// crm-tasks/05).
//
// Закреплённые заметки (тикет crm-pipedrive-look/32; контракт — тикет 02,
// apps/api/src/notes/notes.ts): список — `…/notes?pinned=true`, закрепить — `PUT`, открепить —
// `DELETE …/notes/:noteId/pin`. Строки ленты не знают, закреплена ли заметка: «Історія» берёт это
// из того же списка закреплённых.
//
// Правка текста заметки (тикет crm-deals/30): `editedAt` и `editedByName` — когда и кто изменил
// последним; прежние тексты — `…/notes/:noteId/history`, новые правки сверху.

/** Вид записи — сегмент пути API. */
export type TimelineEntity = 'deals' | 'contacts' | 'organizations'

/** Запись с файлами: ещё и задача — ленты у неё нет (тикет crm-pipedrive-sync/46). */
export type FileEntity = TimelineEntity | 'tasks'

export const TIMELINE_KINDS = ['note', 'file', 'change', 'task', 'webinar_view'] as const
export type TimelineKind = (typeof TIMELINE_KINDS)[number]

/** Наибольший файл — как в API (apps/api/src/files/openapi.ts, MAX_FILE_BYTES). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024

/**
 * Операция истории строки изменения (apps/api/src/timeline/timeline.ts, TimelineOperation):
 * изменения отката лента помечает «скасування операції X» со ссылкой на «Історію операцій».
 */
export interface TimelineOperation {
  id: string
  kind: 'bulk' | 'api_key_request' | 'undo'
  /** У отката одной операции — она и её действие (`deals.archive`…; null — не массовая). */
  undoOf: { id: string; action: string | null } | null
}

/** Последняя правка текста заметки; не меняли — null или полей нет. */
export interface NoteEdit {
  editedAt?: string | null
  /** Имя пользователя или название ключа; null при `editedAt` — человек из другого проекта. */
  editedByName?: string | null
}

/** Строка ленты, как её отдаёт API: поля вида — в `change`, `note`, `file`, `task`, `webinarView`. */
export interface TimelineItem {
  kind: TimelineKind
  id: string
  occurredAt: string
  /** Кто сделал; null — система, ключ API или источник (тогда `actorName` — его название). */
  actorId: string | null
  /** Сделал ключ API (тикет crm-api/04): `actorName` — название ключа. */
  actorApiKeyId?: string | null
  /** null при `actorId` — человек из другого проекта: его имя API не показывает. */
  actorName: string | null
  /** `operation` — операция истории, которой сделано изменение (тикет crm-history/07). */
  change?: { field: string; before: unknown; after: unknown; operation?: TimelineOperation }
  /** `truncated` — в `text` только начало длинной заметки; вся — `note()`. */
  note?: { text: string; truncated: boolean; updatedAt: string } & NoteEdit
  /** `url` — файл-ссылка на внешний адрес `https` (тикет crm-deals/23): без типа и размера. */
  file?: { name: string; url: string | null; contentType: string | null; size: number | null }
  task?: TimelineTask
  webinarView?: TimelineWebinarView
}

/** Просмотр вебинара (тикет crm-intake/17); время строки — когда он пришёл. */
export interface TimelineWebinarView {
  webinar: string
  startedAt: string | null
  finishedAt: string | null
  minutes: number | null
  /** Найдена ли регистрация на этот вебинар. */
  registered: boolean
  /** Остальные поля просмотра; null — контакт пользователю не виден. */
  extra: Record<string, unknown> | null
  /** Как пришли от источника — только те, которых нет у клиента. */
  phone: string | null
  dialCode: string | null
  email: string | null
}

/**
 * Задача в истории (apps/api/src/timeline/timeline.ts, TimelineTask): `done` — выполнена, время и
 * автор строки — когда и кто выполнил; `deleted` — удалена в корзину, время и автор — удаления.
 */
export interface TimelineTask {
  state: 'done' | 'deleted'
  subject: string
  type: { name: string; icon: TaskTypeIcon }
  /** null — задача без даты. */
  startDate: string | null
  /** HH:MM; null — задача на день. */
  startTime: string | null
  doneAt: string | null
  result: string | null
}

/**
 * Числа чипов «Історії» (apps/api/src/timeline/timeline.ts, TimelineCounts; тикет
 * crm-pipedrive-look/33): по всей записи, без корзины; задачи — выполненные в охвате чтения.
 */
export interface TimelineCounts {
  note: number
  task: number
  file: number
}

/** Наибольшее число закреплённых заметок записи — MAX_PINNED_NOTES API (notes/openapi.ts). */
export const MAX_PINNED_NOTES = 100

/** Заметка, как её отдают `…/notes` и `…/notes/:noteId/pin` (apps/api/src/notes/notes.ts, NoteView). */
export interface Note extends NoteEdit {
  id: string
  text: string
  /** Автор-пользователь; null — автор ключ API. */
  authorId: string | null
  authorApiKeyId: string | null
  /** Имя пользователя или название ключа. */
  authorName: string | null
  createdAt: string
  updatedAt: string
  /** Закреплена с этого момента; null — не закреплена. */
  pinnedAt: string | null
  /** В списке закреплённых — только начало длинной заметки; вся — `note()`. */
  truncated: boolean
}

/** Прежний текст заметки (apps/api/src/notes/notes.ts, NoteVersion). */
export interface NoteVersion {
  id: string
  text: string
  /** Когда этот текст заменили и кто; null — загрузка из Pipedrive. */
  changedAt: string
  changedByName: string | null
}

export interface TimelinePage {
  items: TimelineItem[]
  nextCursor: string | null
  /** Только у первой страницы — API отдаёт числа вместе с ней. */
  counts?: TimelineCounts | undefined
}

export interface TimelineQuery {
  /** Только эти виды; не задано — все. */
  kinds?: readonly TimelineKind[] | undefined
  cursor?: string | null | undefined
}

/** Отказ API: код ответа и код ошибки из тела. */
export class TimelineApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API ответил ${status} ${code}`)
    this.status = status
    this.code = code
  }
}

export interface TimelineApi {
  page(
    projectId: string,
    entity: TimelineEntity,
    id: string,
    query?: TimelineQuery,
  ): Promise<TimelinePage>
  /** Одна заметка целиком (тикет crm-deals/24). */
  note(projectId: string, entity: TimelineEntity, id: string, noteId: string): Promise<Note>
  /** Прежние тексты заметки страницами, новые правки сверху. */
  noteVersions(
    projectId: string,
    entity: TimelineEntity,
    id: string,
    noteId: string,
    cursor?: string | null,
  ): Promise<{ items: NoteVersion[]; nextCursor: string | null }>
  addNote(projectId: string, entity: TimelineEntity, id: string, text: string): Promise<void>
  updateNote(
    projectId: string,
    entity: TimelineEntity,
    id: string,
    noteId: string,
    text: string,
  ): Promise<void>
  deleteNote(projectId: string, entity: TimelineEntity, id: string, noteId: string): Promise<void>
  /** Закреплённые заметки записи, новые сверху (их не больше MAX_PINNED_NOTES). */
  pinnedNotes(projectId: string, entity: TimelineEntity, id: string): Promise<Note[]>
  /**
   * Закрепить (`pinned: true`) или открепить заметку записи — любую, с правом менять запись.
   * Отказы: 422 PIN_LIMIT_REACHED, 404 NOTE_NOT_FOUND.
   */
  pinNote(
    projectId: string,
    entity: TimelineEntity,
    id: string,
    noteId: string,
    pinned: boolean,
  ): Promise<Note>
  /**
   * Загрузка: тело запроса — сам файл, имя — в `?name=`; ответ — id нового файла и его вид: его
   * определяет сервер по содержимому, а не браузер.
   */
  uploadFile(
    projectId: string,
    entity: FileEntity,
    id: string,
    file: File,
  ): Promise<{ id: string; contentType: string }>
  /** Содержимое файла: скачивание идёт с заголовком проекта, поэтому не простой ссылкой. */
  downloadFile(projectId: string, entity: FileEntity, id: string, fileId: string): Promise<Blob>
  deleteFile(projectId: string, entity: FileEntity, id: string, fileId: string): Promise<void>
  /** «Фокус»: невыполненные задачи записи в охвате чтения, по времени начала. */
  openTasks(projectId: string, entity: TimelineEntity, id: string): Promise<Task[]>
  /** Ответственные, чьи задачи пользователь видит (`/tasks/owners?for=filter`): их имена. */
  taskOwners(projectId: string): Promise<TaskOwner[]>
  /** Удалить задачу в корзину проекта. */
  deleteTask(projectId: string, taskId: string): Promise<void>
}

/** Отбор списка задач `/v1/tasks` по записи. */
const TASK_FILTER: Record<TimelineEntity, string> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
}

/** Страница списков задач и заметок — наибольшая, что принимает API (PAGE_LIMIT_MAX). */
const PAGE_LIMIT = 200

/** Прежние тексты заметки приходят целиком, поэтому страница меньше. */
const VERSIONS_LIMIT = 20

export function createTimelineApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): TimelineApi {
  async function send(
    projectId: string,
    method: string,
    path: string,
    body?: { json: unknown } | { raw: Blob },
  ): Promise<Response> {
    const headers = projectHeaders(projectId)
    let payload: BodyInit | undefined
    if (body && 'json' in body) {
      headers.set('content-type', 'application/json')
      payload = JSON.stringify(body.json)
    } else if (body) {
      headers.set('content-type', 'application/octet-stream')
      payload = body.raw
    }
    const res = await fetchImpl(`/api/v1${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(payload === undefined ? {} : { body: payload }),
    })
    if (!res.ok) {
      const error = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new TimelineApiError(res.status, typeof error?.code === 'string' ? error.code : '')
    }
    return res
  }

  const base = (entity: FileEntity, id: string) => `/${entity}/${encodeURIComponent(id)}`

  return {
    async page(projectId, entity, id, query = {}) {
      const params = new URLSearchParams()
      if (query.kinds && query.kinds.length > 0) params.set('type', query.kinds.join(','))
      if (query.cursor) params.set('cursor', query.cursor)
      const search = params.size > 0 ? `?${params}` : ''
      const res = await send(projectId, 'GET', `${base(entity, id)}/timeline${search}`)
      // Страница `/api/v1` — `{ data, next_cursor }` (тикет crm-api/02); у первой — и `counts`.
      const body = (await res.json()) as Page<TimelineItem> & { counts?: TimelineCounts }
      return { ...readPage(body), ...(body.counts ? { counts: body.counts } : {}) }
    },
    async note(projectId, entity, id, noteId) {
      const path = `${base(entity, id)}/notes/${encodeURIComponent(noteId)}`
      return (await (await send(projectId, 'GET', path)).json()) as Note
    },
    async noteVersions(projectId, entity, id, noteId, cursor) {
      const params = new URLSearchParams({ limit: String(VERSIONS_LIMIT) })
      if (cursor) params.set('cursor', cursor)
      const path = `${base(entity, id)}/notes/${encodeURIComponent(noteId)}/history?${params}`
      return readPage((await (await send(projectId, 'GET', path)).json()) as Page<NoteVersion>)
    },
    async addNote(projectId, entity, id, text) {
      await send(projectId, 'POST', `${base(entity, id)}/notes`, { json: { text } })
    },
    async updateNote(projectId, entity, id, noteId, text) {
      await send(projectId, 'PUT', `${base(entity, id)}/notes/${noteId}`, { json: { text } })
    },
    async deleteNote(projectId, entity, id, noteId) {
      await send(projectId, 'DELETE', `${base(entity, id)}/notes/${noteId}`)
    },
    async pinnedNotes(projectId, entity, id) {
      const notes: Note[] = []
      let cursor: string | null = null
      do {
        const params = new URLSearchParams({ pinned: 'true', limit: String(PAGE_LIMIT) })
        if (cursor) params.set('cursor', cursor)
        const res = await send(projectId, 'GET', `${base(entity, id)}/notes?${params}`)
        const page = (await res.json()) as Page<Note>
        notes.push(...page.data)
        cursor = page.next_cursor
      } while (cursor)
      return notes
    },
    async pinNote(projectId, entity, id, noteId, pinned) {
      const path = `${base(entity, id)}/notes/${encodeURIComponent(noteId)}/pin`
      const res = await send(projectId, pinned ? 'PUT' : 'DELETE', path)
      return (await res.json()) as Note
    },
    async uploadFile(projectId, entity, id, file) {
      const name = encodeURIComponent(file.name)
      const res = await send(projectId, 'POST', `${base(entity, id)}/files?name=${name}`, {
        raw: file,
      })
      const body = (await res.json()) as { id: string; contentType: string }
      return { id: body.id, contentType: body.contentType }
    },
    async downloadFile(projectId, entity, id, fileId) {
      const res = await send(projectId, 'GET', `${base(entity, id)}/files/${fileId}`)
      return res.blob()
    },
    async deleteFile(projectId, entity, id, fileId) {
      await send(projectId, 'DELETE', `${base(entity, id)}/files/${fileId}`)
    },
    async openTasks(projectId, entity, id) {
      const tasks: Task[] = []
      let cursor: string | null = null
      do {
        const params = new URLSearchParams({
          [TASK_FILTER[entity]]: id,
          done: 'false',
          limit: String(PAGE_LIMIT),
        })
        if (cursor) params.set('cursor', cursor)
        const res = await send(projectId, 'GET', `/tasks?${params}`)
        const page = (await res.json()) as Page<Task>
        tasks.push(...page.data)
        cursor = page.next_cursor
      } while (cursor)
      return tasks
    },
    async taskOwners(projectId) {
      const res = await send(projectId, 'GET', '/tasks/owners?for=filter&withDisabled=true')
      return (await res.json()) as TaskOwner[]
    },
    async deleteTask(projectId, taskId) {
      await send(projectId, 'DELETE', `/tasks/${encodeURIComponent(taskId)}`)
    },
  }
}
