import type { SearchApi } from '../search-bar/search-api.ts'
import type { TimelineApi, TimelineEntity } from '../timeline/timeline-api.ts'

// Окно «Нова нотатка» быстрого добавления (тикет crm-pipedrive-look/21, пункт N меню «+»):
// запись — поиском шапки (`/v1/search`: сделки, контакты, организации; охват роли держит
// сервер), текст — редактором заметки с форматированием (components/note-editor, тикет 45).
// Сохранение — заметка в ленте выбранной записи.

/** Запись, к которой добавляется заметка. */
export interface QuickNoteRecord {
  entity: TimelineEntity
  id: string
  name: string
}

export interface QuickNoteDialogProps {
  projectId: string
  search: SearchApi
  timeline: TimelineApi
  /** Виды записей, к которым роль может добавить заметку; других поиск не предлагает. */
  entities: readonly TimelineEntity[]
  onClose: () => void
  /** Заметка сохранена; окно закрывает родитель. */
  onSaved: (record: QuickNoteRecord) => void
}

export function QuickNoteDialog(_props: QuickNoteDialogProps) {
  return null
}
