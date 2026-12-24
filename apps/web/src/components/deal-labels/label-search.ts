import { useDeferredValue, useState } from 'react'

// Поиск по справочнику меток (тикет crm-fields/10): в проекте их до 1000. Выбор меток сделки ищет
// всегда, экран «Мітки» и условие фильтра — когда меток больше LABEL_SEARCH_FROM.

/** Справочник длиннее этого — над списком есть поле поиска. */
export const LABEL_SEARCH_FROM = 20

/**
 * Записи, в названии которых есть введённый текст (без учёта регистра); пустой поиск — все. Список
 * отстаёт от поля на один проход отрисовки (useDeferredValue): набор текста его не ждёт.
 */
export function useLabelSearch<T>(items: readonly T[], nameOf: (item: T) => string) {
  const [query, setQuery] = useState('')
  const needle = useDeferredValue(query).trim().toLocaleLowerCase()
  const found = needle
    ? items.filter((item) => nameOf(item).toLocaleLowerCase().includes(needle))
    : items
  return { query, setQuery, found, searching: needle !== '' }
}
