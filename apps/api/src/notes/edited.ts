import { type RawBuilder, sql } from 'kysely'
import type { ChangeAuthor } from '../change-log/record.ts'

// Отметка последней правки текста заметки (тикет crm-deals/30; миграция 0087): когда и кто —
// пользователь или ключ API. Автор заметки при правке не меняется. Ставят правка заметки (notes.ts) и
// откат правки ключа (history/key-undo/parts.ts); загрузка из Pipedrive снимает: новый текст — оттуда.

/** Значения столбцов: текст только что изменил `author`. */
export function editedBy({
  actorId,
  actorApiKeyId,
}: Pick<ChangeAuthor, 'actorId' | 'actorApiKeyId'>): {
  edited_at: RawBuilder<Date>
  edited_by: string | null
  edited_by_api_key_id: string | null
} {
  return {
    edited_at: sql<Date>`now()`,
    edited_by: actorId,
    edited_by_api_key_id: actorApiKeyId ?? null,
  }
}

/** Текст не меняли в CRM. */
export const NOT_EDITED = {
  edited_at: null,
  edited_by: null,
  edited_by_api_key_id: null,
} as const
