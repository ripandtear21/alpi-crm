import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'

// Картинки заметок (тикет crm-pipedrive-look/45, пункт 1а): `img` в тексте заметки остаётся,
// только если это файл CRM проекта заметки — живой (не в корзине), привязанный к записи из пути
// `/v1/{deals|contacts|organizations}/<запись>/files/<файл>`, и его тип — картинка из
// ALLOWED_TYPES (apps/api/src/files/sniff.ts: JPEG, PNG, WebP, GIF; SVG там нет). Остальные `img`
// удаляются, остальной текст остаётся. Вызывают маршрут заметок (notes.ts) и перенос заметок
// из Pipedrive `crm-pipedrive-sync/14`, который пишет заметки мимо API.

/**
 * HTML заметки без картинок, которых нет среди файлов-картинок проекта `projectId`. `html`
 * очищается заново (sanitizeNoteHtml), так что на вход годится любой HTML. `db` — подключение
 * или транзакция; с ролью приложения — в контексте того же проекта.
 */
export async function filterNoteImages(
  _db: Kysely<Database>,
  _projectId: string,
  _html: string,
): Promise<string> {
  throw new Error('not implemented')
}
