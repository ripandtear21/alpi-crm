import type { FileStorage } from '../storage/storage.ts'
import type { NotesPlan } from './notes-plan.ts'
import type { Trx } from './store.ts'

// Запись заметок сделок плана (notes-plan.ts, тикет crm-pipedrive-look/38) служебной ролью —
// внутри транзакции writeProject (store.ts), после сделок; сброс — внутри транзакции
// resetProjects, до сделок: заметка держит сделку (store.ts считает её ручной записью).
//
// - Заметка помечена ссылкой external_link (`note`, ключ плана `note-…`), как сделка; файл
//   картинки — тоже (`file`, ключ `note-…/image`).
// - Картинка — файл сделки заметки: содержимое кладётся в хранилище файлов (STORAGE_DIR, как у
//   API) до строки file, в текст заметки — путь файла CRM (`/v1/deals/<id>/files/<id>`,
//   noteImageSrc). Без хранилища (STORAGE_DIR не задана — тесты, стенд e2e) заметка с картинкой
//   не создаётся.
// - Заметка у сделки, которой нет (база не приняла сделку плана), не создаётся.
// - --reset удаляет заметки и файлы seed вместе с содержимым файлов в хранилище; заметки и
//   файлы, добавленные руками, остаются и держат свою сделку.

export interface NotesCounts {
  notes: number
  images: number
  /** Заметки с картинкой, пропущенные без хранилища файлов. */
  skippedImages: number
}

/** Хранилище файлов API (STORAGE_DIR — абсолютный путь); не задано — null. */
export function seedFileStorage(_env: NodeJS.ProcessEnv): FileStorage | null {
  throw new Error('seedFileStorage: не реализовано')
}

/**
 * Досоздаёт заметки плана. `userIds` — id пользователей по ключу плана, `dealIds` — id сделок
 * seed по ключу плана.
 */
export async function writeNotes(
  _db: Trx,
  _pid: string,
  _plan: NotesPlan,
  _userIds: ReadonlyMap<string, string>,
  _dealIds: ReadonlyMap<string, string>,
  _storage: FileStorage | null,
): Promise<NotesCounts> {
  throw new Error('writeNotes: не реализовано')
}

/** Удаляет заметки и файлы seed проекта `pid` и содержимое файлов в `storage`. */
export async function resetNotes(
  _db: Trx,
  _pid: string,
  _storage: FileStorage | null,
): Promise<void> {
  throw new Error('resetNotes: не реализовано')
}
