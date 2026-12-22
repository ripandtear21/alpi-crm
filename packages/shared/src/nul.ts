/**
 * Символ с кодом 0: PostgreSQL не хранит его ни в text, ни в jsonb, запрос с ним — ошибка базы
 * (тикет crm-integrations-api/28).
 */
export const NUL = String.fromCharCode(0)

/** Есть ли в строке символ с кодом 0. */
export function hasNul(text: string): boolean {
  return text.includes(NUL)
}
