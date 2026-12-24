import { notePreview } from '@alpi/shared'
import type { FakeTasksApi } from '../task-form/fake-tasks-api.ts'
import type { Task } from '../task-form/tasks-api.ts'
import {
  MAX_PINNED_NOTES,
  type Note,
  type NoteVersion,
  type TimelineApi,
  TimelineApiError,
  type TimelineEntity,
  type TimelineItem,
} from './timeline-api.ts'

// Подставной клиент ленты для тестов: строки в памяти, новые сверху, как отдаёт API. Заметки и
// файлы, добавленные через клиент, появляются в ленте от имени `actor`. `uploads` — загруженные
// файлы (для проверки, что большой файл до API не дошёл).
//
// Задачи («Фокус» и записи `task`, тикет crm-tasks/06) — из подставного клиента задач `tasks`,
// общего с TasksApiProvider теста: «виконано» через него сразу видно в «Фокусе» и в истории.
// Без него задач у записи нет.
//
// Первая страница (без курсора) отдаёт и числа чипов «Історії» (`counts`, тикет
// crm-pipedrive-look/33), как API.
//
// Закреплённые заметки (тикет crm-pipedrive-look/32) — `pinned`: id заметки → время закрепления.
// Как API: закрепить можно любую заметку, не больше MAX_PINNED_NOTES (422 PIN_LIMIT_REACHED),
// заметки нет — 404 NOTE_NOT_FOUND; повтор ничего не меняет; удалённая заметка открепляется.
//
// Правка заметки (тикет crm-deals/30) ставит `editedAt` и имя `actor`, прежний текст — в `versions`.

export interface FakeTimelineApi extends TimelineApi {
  items: TimelineItem[]
  uploads: File[]
  /** Кто «пишет» новые заметки и файлы. */
  actor: { id: string; name: string }
  /** Задачи, удалённые через клиент: в истории — записью «видалено». */
  deletedTasks: { task: Task; at: string }[]
  calls: { deleteTask: string[] }
  /** Закреплённые заметки: id → pinnedAt. */
  pinned: Map<string, string>
  /** Прежние тексты заметок, новые правки сверху: id заметки → версии. */
  versions: Map<string, NoteVersion[]>
}

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9300-${String(counter).padStart(12, '0')}`
}

/** Время, которое позже всех строк ленты: новая строка встаёт сверху. */
function nextTime(items: TimelineItem[]): string {
  const latest = Math.max(0, ...items.map((item) => Date.parse(item.occurredAt)))
  return new Date(Math.max(Date.now(), latest + 1000)).toISOString()
}

const start = (task: Task) => `${task.startDate}T${task.startTime ?? '00:00'}`

function linked(task: Task, entity: TimelineEntity, id: string): boolean {
  if (entity === 'deals') return task.dealId === id
  if (entity === 'organizations') return task.organizationId === id
  return task.contactIds.includes(id)
}

export function fakeTimelineApi(
  items: TimelineItem[] = [],
  { tasks }: { tasks?: FakeTasksApi } = {},
): FakeTimelineApi {
  function taskItem(task: Task, state: 'done' | 'deleted', at: string, by: string | null) {
    const type = tasks?.taskTypes.find((t) => t.id === task.typeId)
    return {
      kind: 'task',
      id: task.id,
      occurredAt: at,
      actorId: by,
      actorName: tasks?.taskOwners.find((o) => o.id === by)?.name ?? null,
      task: {
        state,
        subject: task.subject,
        type: { name: type?.name ?? '', icon: type?.icon ?? 'task' },
        startDate: task.startDate,
        startTime: task.startTime,
        doneAt: task.doneAt,
        result: task.result,
      },
    } satisfies TimelineItem
  }
  function taskItems(entity: TimelineEntity, id: string): TimelineItem[] {
    const done = (tasks?.tasks ?? [])
      .filter((task) => task.doneAt !== null && linked(task, entity, id))
      .map((task) => taskItem(task, 'done', task.doneAt ?? '', task.doneBy))
    const deleted = api.deletedTasks
      .filter(({ task }) => linked(task, entity, id))
      .map(({ task, at }) => taskItem(task, 'deleted', at, api.actor.id))
    return [...done, ...deleted]
  }
  function sorted(extra: TimelineItem[] = []): TimelineItem[] {
    return [...api.items, ...extra].sort(
      (a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.id.localeCompare(a.id),
    )
  }
  function note(noteId: string): TimelineItem {
    const found = api.items.find((item) => item.kind === 'note' && item.id === noteId)
    if (!found) throw new TimelineApiError(404, 'NOTE_NOT_FOUND')
    return found
  }

  function noteView(item: TimelineItem): Note {
    return {
      id: item.id,
      text: item.note?.text ?? '',
      authorId: item.actorApiKeyId ? null : item.actorId,
      authorApiKeyId: item.actorApiKeyId ?? null,
      authorName: item.actorName,
      createdAt: item.occurredAt,
      updatedAt: item.note?.updatedAt ?? item.occurredAt,
      editedAt: item.note?.editedAt ?? null,
      editedByName: item.note?.editedByName ?? null,
      pinnedAt: api.pinned.get(item.id) ?? null,
      truncated: false,
    }
  }

  const api: FakeTimelineApi = {
    items: structuredClone(items),
    pinned: new Map(),
    versions: new Map(),
    uploads: [],
    actor: { id: 'user-1', name: 'Власник' },
    deletedTasks: [],
    calls: { deleteTask: [] },
    async page(_projectId, entity: TimelineEntity, id, query = {}) {
      const kinds = query.kinds && query.kinds.length > 0 ? query.kinds : null
      const all = sorted(taskItems(entity, id))
      const list = all.filter((item) => !kinds || kinds.includes(item.kind))
      // Числа чипов — по всей записи, как в API: задачи — только выполненные (не удалённые).
      const count = (test: (item: TimelineItem) => boolean) => all.filter(test).length
      const counts = {
        note: count((item) => item.kind === 'note'),
        task: count((item) => item.kind === 'task' && item.task?.state === 'done'),
        file: count((item) => item.kind === 'file'),
      }
      // Как API: числа — только у первой страницы (без курсора).
      return {
        items: structuredClone(list).map((item) =>
          item.note ? { ...item, note: { ...item.note, ...notePreview(item.note.text) } } : item,
        ),
        nextCursor: null,
        ...(query.cursor ? {} : { counts }),
      }
    },
    async note(_projectId, _entity, _id, noteId) {
      return noteView(note(noteId))
    },
    async addNote(_projectId, _entity, _id, text) {
      const at = nextTime(api.items)
      api.items.push({
        kind: 'note',
        id: fakeId(),
        occurredAt: at,
        actorId: api.actor.id,
        actorName: api.actor.name,
        note: { text, truncated: false, updatedAt: at },
      })
    },
    async updateNote(_projectId, _entity, _id, noteId, text) {
      const found = note(noteId)
      const at = new Date().toISOString()
      const before = found.note?.text ?? ''
      // Как API: тот же текст — не правка.
      if (before === text) {
        found.note = { ...found.note, text, truncated: false, updatedAt: at }
        return
      }
      const version = { id: fakeId(), text: before, changedAt: at, changedByName: api.actor.name }
      api.versions.set(noteId, [version, ...(api.versions.get(noteId) ?? [])])
      found.note = {
        text,
        truncated: false,
        updatedAt: at,
        editedAt: at,
        editedByName: api.actor.name,
      }
    },
    async noteVersions(_projectId, _entity, _id, noteId) {
      note(noteId)
      return { items: structuredClone(api.versions.get(noteId) ?? []), nextCursor: null }
    },
    async deleteNote(_projectId, _entity, _id, noteId) {
      note(noteId)
      api.items = api.items.filter((item) => item.id !== noteId)
      api.pinned.delete(noteId)
    },
    async pinnedNotes() {
      // Новые сверху, как `…/notes` API.
      return sorted()
        .filter((item) => item.kind === 'note' && api.pinned.has(item.id))
        .map(noteView)
        .map((view) => ({ ...view, ...notePreview(view.text) }))
    },
    async pinNote(_projectId, _entity, _id, noteId, pinned) {
      const found = note(noteId)
      if (pinned && !api.pinned.has(noteId)) {
        if (api.pinned.size >= MAX_PINNED_NOTES)
          throw new TimelineApiError(422, 'PIN_LIMIT_REACHED')
        api.pinned.set(noteId, new Date().toISOString())
      }
      if (!pinned) api.pinned.delete(noteId)
      return noteView(found)
    },
    async uploadFile(_projectId, _entity, _id, file) {
      api.uploads.push(file)
      const id = fakeId()
      api.items.push({
        kind: 'file',
        id,
        occurredAt: nextTime(api.items),
        actorId: api.actor.id,
        actorName: api.actor.name,
        file: { name: file.name, url: null, contentType: file.type, size: file.size },
      })
      return { id, contentType: file.type }
    },
    async downloadFile() {
      return new Blob(['file'])
    },
    async deleteFile(_projectId, _entity, _id, fileId) {
      api.items = api.items.filter((item) => item.id !== fileId)
    },
    async openTasks(_projectId, entity, id) {
      return structuredClone(
        (tasks?.tasks ?? [])
          .filter((task) => task.doneAt === null && linked(task, entity, id))
          .sort((a, b) => start(a).localeCompare(start(b)) || a.id.localeCompare(b.id)),
      )
    },
    async taskOwners() {
      return structuredClone(tasks?.taskOwners ?? [])
    },
    async deleteTask(_projectId, taskId) {
      api.calls.deleteTask.push(taskId)
      const index = tasks?.tasks.findIndex((task) => task.id === taskId) ?? -1
      const [task] = index < 0 ? [] : (tasks?.tasks.splice(index, 1) ?? [])
      if (!task) throw new TimelineApiError(404, 'TASK_NOT_FOUND')
      api.deletedTasks.push({ task, at: nextTime(api.items) })
    },
  }
  return api
}
