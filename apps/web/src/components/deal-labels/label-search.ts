import { useDeferredValue, useState } from 'react'

// Поиск по справочнику меток (тикет crm-fields/10): в проекте их до 1000. Выбор меток сделки ищет
// всегда, экран «Мітки» и условие фильтра — когда меток больше LABEL_SEARCH_FROM.

/** Справочник длиннее этого — над списком есть поле поиска. */
const LABEL_SEARCH_FROM = 20

/**
 * Записи, в названии которых есть введённый текст (без учёта регистра); пустой поиск — все. Список
 * отстаёт от поля на один проход отрисовки (useDeferredValue): набор текста его не ждёт.
 * `offered` — показывать ли поле поиска: справочник длинный или в поле уже есть текст (справочник мог
 * стать коротким во время поиска — без поля остаток поиска было бы не снять).
 */
export function useLabelSearch<T>(items: readonly T[], nameOf: (item: T) => string) {
  const [query, setQuery] = useState('')
  const needle = useDeferredValue(query).trim().toLocaleLowerCase()
  const found = needle
    ? items.filter((item) => nameOf(item).toLocaleLowerCase().includes(needle))
    : items
  const offered = items.length > LABEL_SEARCH_FROM || query !== ''
  return { query, setQuery, found, searching: needle !== '', offered }
}
