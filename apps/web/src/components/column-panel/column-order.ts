// Порядок колонок в панели «Налаштування стовпців» (тикет crm-pipedrive-look/15): чистые функции
// над списком ключей видимых колонок. Панель держит черновик и отдаёт его только по «Зберегти».

/**
 * Сдвинуть колонку `key` на `offset` позиций (−1 — выше, +1 — ниже). Колонки нет или край
 * списка — список без изменений (тот же массив).
 */
export function moveColumn(columns: readonly string[], key: string, offset: number): string[] {
  void columns
  void key
  void offset
  throw new Error('not implemented')
}

/**
 * Перетаскивание: колонка `dragged` встаёт на место колонки `target`. Тащили вниз — встаёт после
 * неё, вверх — перед ней. Нет одной из колонок или это одна колонка — список без изменений.
 */
export function dropColumn(columns: readonly string[], dragged: string, target: string): string[] {
  void columns
  void dragged
  void target
  throw new Error('not implemented')
}

/** Флажок: видимая колонка уходит из списка, невидимая встаёт в конец. */
export function toggleColumn(columns: readonly string[], key: string): string[] {
  void columns
  void key
  throw new Error('not implemented')
}
