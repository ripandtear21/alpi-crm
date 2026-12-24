/** Значение поля, присланного внешним сервисом: строка — как есть, остальное — JSON. */
export const valueText = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value)
