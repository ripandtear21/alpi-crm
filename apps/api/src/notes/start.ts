import { NOTE_PREVIEW_LENGTH } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'

// Начало длинного текста из базы (тикет crm-deals/24): лента, списки и корзина не читают заметку
// целиком. Оба выражения отдают на символ больше предела: по нему notePreview и textStart видят,
// что текст не весь. Без этого символа начало сошло бы за всю заметку, и правка стёрла бы её конец.

const LENGTH = sql.lit(NOTE_PREVIEW_LENGTH + 1)

/** Начало простого текста `column` (заметка задачи) — для textStart. */
export function textStartOf<T extends string | null = string>(column: string): RawBuilder<T> {
  return sql<T>`left(${sql.ref(column)}, ${LENGTH})`
}

/**
 * Начало очищенного HTML `column` (note.text) — для notePreview. В начале нет ни текста, ни
 * картинки (заметка начинается со ссылки с очень длинным адресом) — вместо него текст заметки без
 * тегов: `<` и `>` в очищенном HTML стоят только в тегах. rpad обрезает его или дополняет
 * пробелами до той же длины, поэтому и короткий остаётся с признаком продолжения.
 */
export function noteStartOf(column: string): RawBuilder<string> {
  const text = sql.ref(column)
  const start = textStartOf(column)
  return sql<string>`case
    when char_length(${start}) = ${LENGTH}
      and regexp_replace(${start}, '<[^>]*$|<(?!img )[^>]*>', '', 'g') !~ '\\S'
    then rpad(regexp_replace(${text}, '<[^>]*>', ' ', 'g'), ${LENGTH})
    else ${start}
  end`
}
