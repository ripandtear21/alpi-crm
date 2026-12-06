import type { Database } from '@alpi/db'
import { type NoteImageRef, noteImageRefs, noteImageSrc, sanitizeNoteHtml } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { ALLOWED_TYPES } from '../files/sniff.ts'

// Картинки заметок (тикет crm-pipedrive-look/45, пункт 1а): `img` в тексте заметки остаётся,
// только если это файл CRM проекта заметки — живой (не в корзине), привязанный к записи из пути
// `/v1/{deals|contacts|organizations}/<запись>/files/<файл>`, и его тип — картинка из
// ALLOWED_TYPES (apps/api/src/files/sniff.ts: JPEG, PNG, WebP, GIF; SVG там нет). Остальные `img`
// удаляются, остальной текст остаётся. Вызывают маршрут заметок (notes.ts) и перенос заметок
// из Pipedrive `crm-pipedrive-sync/14`, который пишет заметки мимо API.

/** Типы картинок, которые принимает загрузка файлов: проверка по списку, не по `image/%`. */
const IMAGE_TYPES = ALLOWED_TYPES.filter((type) => type.startsWith('image/'))

const RECORD_COLUMN = {
  deals: 'deal_id',
  contacts: 'contact_id',
  organizations: 'organization_id',
} as const satisfies Record<NoteImageRef['record'], string>

/**
 * HTML заметки без картинок, которых нет среди файлов-картинок проекта `projectId`. `html`
 * очищается заново (sanitizeNoteHtml), так что на вход годится любой HTML. `db` — подключение
 * или транзакция; с ролью приложения — в контексте того же проекта (RLS), владельцем таблиц —
 * проект отбирает сама функция.
 */
export async function filterNoteImages(
  db: Kysely<Database>,
  projectId: string,
  html: string,
): Promise<string> {
  const refs = noteImageRefs(html)
  if (refs.length === 0) return sanitizeNoteHtml(html)
  const rows = await db
    .selectFrom('file')
    .select(['id', 'deal_id', 'contact_id', 'organization_id'])
    .where('project_id', '=', projectId)
    .where(
      'id',
      'in',
      refs.map((ref) => ref.fileId),
    )
    .where('deleted_at', 'is', null)
    .where('content_type', 'in', IMAGE_TYPES)
    .execute()
  const found = new Set(
    rows.flatMap((row) =>
      (Object.keys(RECORD_COLUMN) as NoteImageRef['record'][])
        .filter((record) => row[RECORD_COLUMN[record]] !== null)
        .map((record) =>
          noteImageSrc({ record, recordId: row[RECORD_COLUMN[record]] ?? '', fileId: row.id }),
        ),
    ),
  )
  return sanitizeNoteHtml(html, { keepImage: (ref) => found.has(noteImageSrc(ref)) })
}
