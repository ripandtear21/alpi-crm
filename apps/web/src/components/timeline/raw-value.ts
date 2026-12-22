// Значение поля, которого лента записи не знает (тикет crm-integrations-api/26): строка и число —
// как есть, список — через запятую, объект — «ключ: значение» вместо «[object Object]».

/** Длиннее объект или список не показывается: одна строка истории не растягивает ленту. */
const MAX_LENGTH = 200

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null

function plain(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (Array.isArray(value)) return value.map(plain).join(value.some(isObject) ? '; ' : ', ') || '—'
  if (!isObject(value)) return String(value)
  const parts = Object.entries(value).map(([key, item]) => `${key}: ${plain(item)}`)
  return parts.join(', ') || '—'
}

export function rawValue(value: unknown): string {
  const text = plain(value)
  return isObject(value) && text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text
}
