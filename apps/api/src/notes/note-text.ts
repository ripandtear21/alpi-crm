import type { Database } from '@alpi/db'
import { isCleanNoteEmpty, readNoteInput, sanitizeNoteInput } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { findNoteImages } from './images.ts'
import { MAX_NOTE_INPUT_LENGTH, MAX_NOTE_LENGTH } from './openapi.ts'

// Текст заметки из ввода (тикет crm-pipedrive-look/45) — одна цепочка для записи заметки
// (notes.ts: POST, PATCH, PUT) и отката правки ключом (history/key-undo/parts.ts): прежний текст
// из истории проходит те же проверки, что новый. По порядку: длина входа (MAX_NOTE_INPUT_LENGTH),
// разбор до очистки — HTML глубже MAX_NOTE_DEPTH отклоняется, картинки входа ищутся в базе, —
// одна очистка sanitizeNoteInput с ответом базы и тем же пределом вложенности (она видит и
// содержимое удалённого `<iframe>`, которое разбор до очистки читает как текст), затем длина
// результата (MAX_NOTE_LENGTH) и пустота — без повторной очистки. Разбор и очистка на глубокой вложенности квадратичны: до
// max-review PR #237 «<b>»×33 333 (~100 КБ) проходил пять очисток и держал API 12–15 с.

/**
 * Очищенный HTML заметки из ввода `input` (тело запроса или значение истории); null — ввод не
 * годится: не строка, длиннее MAX_NOTE_INPUT_LENGTH, теги глубже MAX_NOTE_DEPTH, после очистки
 * длиннее MAX_NOTE_LENGTH или пустой. Картинки остаются только файлы-картинки проекта
 * `projectId` (findNoteImages); `db` — как у findNoteImages.
 */
export async function noteTextFromInput(
  db: Kysely<Database>,
  projectId: string,
  input: unknown,
): Promise<string | null> {
  if (typeof input !== 'string' || input.length > MAX_NOTE_INPUT_LENGTH) return null
  const read = readNoteInput(input)
  if (read === null) return null
  const keepImage = await findNoteImages(db, projectId, read.imageRefs)
  const html = sanitizeNoteInput(read, { keepImage })
  if (html === null || html.length > MAX_NOTE_LENGTH || isCleanNoteEmpty(html)) return null
  return html
}
