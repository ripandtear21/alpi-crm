// Порядок колонок в панели «Налаштування стовпців» (тикет crm-pipedrive-look/15): чистые функции
// над списком ключей видимых колонок. Панель держит черновик и отдаёт его только по «Зберегти».

/**
 * Сдвинуть колонку `key` на `offset` позиций (−1 — выше, +1 — ниже). Колонки нет или край
 * списка — список без изменений (тот же массив).
 */
export function moveColumn(columns: readonly string[], key: string, offset: number): string[] {
  const from = columns.indexOf(key)
  const to = from + offset
  if (from < 0 || to < 0 || to >= columns.length) return columns as string[]
  const next = columns.filter((column) => column !== key)
  next.splice(to, 0, key)
  return next
}

/**
 * Перетаскивание: колонка `dragged` встаёт на место колонки `target`. Тащили вниз — встаёт после
 * неё, вверх — перед ней. Нет одной из колонок или это одна колонка — список без изменений.
 */
export function dropColumn(columns: readonly string[], dragged: string, target: string): string[] {
  const from = columns.indexOf(dragged)
  const to = columns.indexOf(target)
  if (from < 0 || to < 0 || from === to) return columns as string[]
  return moveColumn(columns, dragged, to - from)
}

/** Флажок: видимая колонка уходит из списка, невидимая встаёт в конец. */
export function toggleColumn(columns: readonly string[], key: string): string[] {
  return columns.includes(key) ? columns.filter((column) => column !== key) : [...columns, key]
}
