import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'

// Выбор колонок списка за пользователем на сервере (тикет crm-pipedrive-look/14): списки сделок,
// контактов и организаций (list-view.tsx) и экран «Задачі» (routes/tasks/task-columns.ts).
// Настройка вида — `/v1/view-settings/columns/<список>`; на другом компьютере открывается тот же
// набор и порядок колонок.
//
// Порядок выбора: колонки, выбранные на экране (ручной выбор или колонки выбранного фильтра,
// crm-filters/23) → настройка на сервере → колонки по умолчанию. Пока сервер не ответил или
// ответил ошибкой — старый выбор из браузера, если он есть, иначе по умолчанию.
// Браузер колонки больше не хранит: старый выбор (`localStorage`, до тикета 14) один раз
// переносится на сервер, если там пусто, и удаляется из браузера. Сервер ответил ошибкой — не
// переносится: так не затирается выбор, сделанный на другом компьютере.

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
  legacyKey: string,
  accept: (key: string) => boolean,
): string[] | null {
  try {
    const raw = window.localStorage.getItem(legacyKey)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(parsed)) return null
    const columns = parsed.filter((c): c is string => typeof c === 'string' && accept(c))
    return columns.length > 0 ? columns : null
  } catch {
    return null
  }
}

function forgetLegacy(legacyKey: string) {
  try {
    window.localStorage.removeItem(legacyKey)
  } catch {
    // Хранилище недоступно — удалять нечего.
  }
}

/**
 * Колонки списка: выбор на экране → сервер → (пока сервер не ответил — старый выбор браузера) →
 * `defaults`. Ключи, которые не принимает `accept`, отбрасываются.
 */
export function useStoredColumns(
  store: ColumnsStore,
  accept: (key: string) => boolean,
  defaults: readonly string[],
): StoredColumns {
  const queryClient = useQueryClient()
  const [legacy] = useState(() => readLegacyColumns(store.legacyKey, accept))
  // undefined — на экране ещё не выбирали.
  const [chosen, setChosen] = useState<string[] | null | undefined>(undefined)
  // Перенос старого выбора — один раз за открытие экрана (и в StrictMode).
  const settled = useRef(false)
  const server = useQuery({ queryKey: store.queryKey, queryFn: store.read, retry: false })
  const { save, legacyKey, queryKey } = store

  useEffect(() => {
    if (!server.isSuccess || settled.current) return
    settled.current = true
    // На сервере пусто, на экране ещё не выбирали — старый выбор браузера уходит на сервер.
    if (server.data === null && legacy !== null && chosen === undefined) {
      save(legacy)
        .then((saved) => {
          forgetLegacy(legacyKey)
          queryClient.setQueryData(queryKey, saved)
        })
        .catch(() => {
          // Не перенесли — старый выбор остаётся в браузере до следующего открытия.
        })
      return
    }
    forgetLegacy(legacyKey)
  }, [server.isSuccess, server.data, legacy, chosen, save, legacyKey, queryKey, queryClient])

  const source = chosen !== undefined ? chosen : server.isSuccess ? (server.data ?? legacy) : legacy
  const shown = (source ?? []).filter(accept)

  return {
    columns: shown.length > 0 ? shown : [...defaults],
    choose(next) {
      const value = next === null ? null : [...next]
      settled.current = true
      setChosen(value)
      queryClient.setQueryData(queryKey, value)
      save(value)
        .then(() => forgetLegacy(legacyKey))
        .catch(() => {
          // Не запомнили на сервере — выбор действует до перезагрузки.
        })
    },
  }
}
