import type { Database } from '@alpi/db'
import {
  isCleanNoteEmpty,
  MAX_NOTE_INPUT_LENGTH,
  MAX_NOTE_LENGTH,
  readNoteInput,
  sanitizeNoteInput,
} from '@alpi/shared'
import type { Kysely } from 'kysely'
import { findNoteImages } from './images.ts'

// Текст заметки из ввода (тикет crm-pipedrive-look/45) — одна цепочка для записи заметки
// (notes.ts: POST, PATCH, PUT) и отката правки ключом (history/key-undo/parts.ts): прежний текст
// из истории проходит те же проверки, что новый. По порядку: длина входа (MAX_NOTE_INPUT_LENGTH),
// разбор до очистки — HTML глубже MAX_NOTE_DEPTH отклоняется, картинки входа ищутся в базе, —
// одна очистка sanitizeNoteInput с ответом базы и тем же пределом вложенности (она видит и
// содержимое удалённого `<iframe>`, которое разбор до очистки читает как текст), затем длина
// результата (MAX_NOTE_LENGTH) и пустота — без повторной очистки. Разбор и очистка на глубокой
// вложенности квадратичны: до max-review PR #237 «<b>»×33 333 (~100 КБ) проходил пять очисток и
// держал API 12–15 с.

/** Почему текст заметки не годится — в ответе 400 INVALID_NOTE, `details.reason`. */
export type NoteTextProblem = 'not_text' | 'too_long' | 'too_deep' | 'empty'

/**
 * Очищенный HTML заметки из ввода `input` (тело запроса или значение истории) или причина отказа:
 * не строка, длиннее MAX_NOTE_INPUT_LENGTH на входе или MAX_NOTE_LENGTH после очистки, теги глубже
 * MAX_NOTE_DEPTH, после очистки пусто. Картинки остаются только файлы-картинки проекта
 * `projectId` (findNoteImages); `db` — как у findNoteImages.
 */
export async function readNoteText(
  db: Kysely<Database>,
  projectId: string,
  input: unknown,
): Promise<{ html: string } | { problem: NoteTextProblem }> {
  if (typeof input !== 'string') return { problem: 'not_text' }
  if (input.length > MAX_NOTE_INPUT_LENGTH) return { problem: 'too_long' }
  const read = readNoteInput(input)
  if (read === null) return { problem: 'too_deep' }
  const keepImage = await findNoteImages(db, projectId, read.imageRefs)
  const html = sanitizeNoteInput(read, { keepImage })
  if (html === null) return { problem: 'too_deep' }
  if (html.length > MAX_NOTE_LENGTH) return { problem: 'too_long' }
  return isCleanNoteEmpty(html) ? { problem: 'empty' } : { html }
}

/** readNoteText без причины: null — ввод не годится. */
export async function noteTextFromInput(
  db: Kysely<Database>,
  projectId: string,
  input: unknown,
): Promise<string | null> {
  const read = await readNoteText(db, projectId, input)
  return 'html' in read ? read.html : null
}
