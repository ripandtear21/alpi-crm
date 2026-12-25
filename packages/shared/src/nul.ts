/**
 * Символ с кодом 0: PostgreSQL не хранит его ни в text, ни в jsonb, запрос с ним — ошибка базы
 * (тикет crm-integrations-api/28).
 */
export const NUL = String.fromCharCode(0)

/** Есть ли в строке символ с кодом 0. */
export function hasNul(text: string): boolean {
  return text.includes(NUL)
}

/**
 * Может ли символ с кодом 0 быть в значениях или ключах текста JSON: запись у него там одна —
 * `\u0000`, сырой байт 0 внутри строки разбор не пропускает. Нет её — нет и символа.
 */
export function jsonMayHaveNul(text: string): boolean {
  return text.includes('\\u0000')
}

/** Значение JSON без символа с кодом 0: в строках и ключах, на любой глубине. */
export function withoutNul(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll(NUL, '')
  if (Array.isArray(value)) return value.map(withoutNul)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key.replaceAll(NUL, ''), withoutNul(item)]),
  )
}

/**
 * JSON.parse для данных, где отказ потерял бы запись (Pipedrive): символ с кодом 0 убирается,
 * остальной текст остаётся.
 */
export function parseJsonWithoutNul(text: string): unknown {
  const value: unknown = JSON.parse(text)
  return jsonMayHaveNul(text) ? withoutNul(value) : value
}
