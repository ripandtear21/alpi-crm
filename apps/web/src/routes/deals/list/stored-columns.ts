// Выбор колонок списка за пользователем на сервере (тикет crm-pipedrive-look/14): списки сделок,
// контактов и организаций (list-view.tsx) и экран «Задачі» (routes/tasks/task-columns.ts).
// Настройка вида — `/v1/view-settings/columns/<список>`; на другом компьютере открывается тот же
// набор и порядок колонок.
//
// Порядок выбора: колонки, выбранные на экране (ручной выбор или колонки выбранного фильтра,
// crm-filters/23) → настройка на сервере → колонки по умолчанию. Пока сервер не ответил —
// старый выбор из браузера, если он есть, иначе по умолчанию.
// Браузер колонки больше не хранит: старый выбор (`localStorage`, до тикета 14) один раз
// переносится на сервер, если там пусто, и удаляется из браузера.

/** Где хранятся колонки одного списка. */
export interface ColumnsStore {
  /** Ключ кэша запроса настройки (projectQueryKey проекта и списка). */
  queryKey: readonly unknown[]
  /** Колонки на сервере; null — не выбирались. */
  read: () => Promise<string[] | null>
  /** Записать колонки; null — сбросить к колонкам по умолчанию. */
  save: (columns: readonly string[] | null) => Promise<string[] | null>
  /** Ключ старого выбора в `localStorage` (переносится на сервер и удаляется). */
  legacyKey: string
}

/** Колонки списка и выбор новых. */
export interface StoredColumns {
  /** Колонки к показу, по порядку. */
  columns: string[]
  /** Выбрать колонки (окно «Колонки» или фильтр со столбцами); null — по умолчанию. */
  choose: (columns: readonly string[] | null) => void
}

/**
 * Старый выбор колонок из `localStorage`: ключи, которые принимает `accept`, по порядку; нет,
 * испорчен или пуст — null.
 */
export function readLegacyColumns(
  _legacyKey: string,
  _accept: (key: string) => boolean,
): string[] | null {
  throw new Error('not implemented')
}

/**
 * Колонки списка: выбор на экране → сервер → (пока сервер не ответил — старый выбор браузера) →
 * `defaults`. Ключи, которые не принимает `accept`, отбрасываются.
 */
export function useStoredColumns(
  _store: ColumnsStore,
  _accept: (key: string) => boolean,
  _defaults: readonly string[],
): StoredColumns {
  throw new Error('not implemented')
}
