import type { ProjectPlan } from './plan.ts'
import type { Rgb } from './png.ts'

// Заметки сделок для pnpm seed (тикет crm-pipedrive-look/38; .scratch/crm-pipedrive-look/spec.md,
// «Приёмка владельцем», пункты 8, 14, 16) — чистая функция от плана проекта и «сейчас», без
// генератора: при том же зерне — те же заметки у тех же сделок. Пишет notes-store.ts прямой
// вставкой служебной ролью, как сделки (store.ts).
//
// - Заметки — у открытых сделок воронки проекта, которые ведёт `authorKey` (в ALPI —
//   seed.manager02@example.com, менеджер сценария приёмки e2e/crm-pipedrive-look-acceptance.spec.ts);
//   автор заметки — он же.
// - Три заметки на трёх разных сделках: закреплённая (видна в «Фокусе» сверху), с
//   форматированием (жирный, список, ссылка) и с картинкой — файлом этой же сделки. Тексты —
//   HTML белого списка (sanitizeNoteHtml, @alpi/shared): очистка их не меняет.
// - Ключи заметок (`note-…`) стабильны: по ним повторный запуск находит созданное (external_link,
//   как у сделок).

/** Картинка заметки: PNG в две полосы (png.ts), файл сделки заметки. */
export interface PlannedNoteImage {
  /** Имя файла сделки и подпись картинки (alt). */
  name: string
  width: number
  height: number
  top: Rgb
  bottom: Rgb
}

export interface PlannedNote {
  key: string
  /** Сделка плана, к которой заметка. */
  dealKey: string
  /** Автор — пользователь плана. */
  authorKey: string
  /** HTML белого списка без картинки; картинка — в конце, отдельным абзацем (notes-store.ts). */
  html: string
  pinned: boolean
  /** Картинка из файла сделки; без хранилища файлов такая заметка не создаётся. */
  image: PlannedNoteImage | null
  createdAt: Date
}

export interface NotesPlan {
  notes: PlannedNote[]
}

export function emptyNotes(): NotesPlan {
  return { notes: [] }
}

/** Отличительные строки текстов заметок seed: по ним их находит сценарий приёмки. */
export const SEED_NOTE_MARKS = {
  pinned: 'дзвонити лише після 14:00',
  formatted: 'Підсумок зустрічі',
  image: 'Схема підключення від клієнта',
} as const

export interface NotesOptions {
  /** Чьи сделки и кто автор; null — в проекте заметок seed нет. */
  authorKey: string | null
  now: Date
}

/** Заполняет `project.notes`: три заметки на открытых сделках `authorKey` (см. заголовок). */
export function addNotes(_project: ProjectPlan, _options: NotesOptions): void {
  throw new Error('addNotes: не реализовано')
}
