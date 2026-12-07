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
// переносится на сервер, если там пусто, и удаляется из браузера. Переносятся только колонки,
// которые сервер примет (`writable`: поле в архиве, удалено или скрыто от роли — его колонка
// отбрасывается). Сервер отказал в наборе (400) — старый выбор всё равно удаляется: повтор
// получил бы тот же отказ. Сервер не ответил на чтение или запись (5xx, сеть) — выбор остаётся в
// браузере до следующего открытия: так не затирается выбор, сделанный на другом компьютере.
//
// Записи на сервер идут по одной, по порядку: следующая — после ответа на предыдущую, из
// ждущих уходит только последняя. Так более старый набор не перезапишет на сервере более новый.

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
  /**
   * Ключи, которые сервер примет от пользователя: колонки списка и поля из каталога его роли.
   * null — ещё не известно (поля не загрузились): перенос старого выбора ждёт.
   */
  writable: ((key: string) => boolean) | null
}

/** Колонки списка и выбор новых. */
export interface StoredColumns {
  /** Колонки к показу, по порядку. */
  columns: string[]
  /** Выбрать колонки (окно «Колонки» или фильтр со столбцами); null — по умолчанию. */
  choose: (columns: readonly string[] | null) => void
}

/**
 * Старый выбор колонок из `localStorage`: ключи, которые принимает `accept`, по порядку, без
 * повторов; нет, испорчен или пуст — null.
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
    return columns.length > 0 ? [...new Set(columns)] : null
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

/** Сервер отказал в наборе колонок (400 INVALID_VIEW_SETTING): повтор получит тот же отказ. */
function refused(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 400
}

/** Одна запись колонок на сервер и что делать с её ответом. */
interface ColumnsWrite {
  save: () => Promise<string[] | null>
  done: (saved: string[] | null) => void
  failed: (error: unknown) => void
}

/**
 * Очередь записей: следующая уходит после ответа на предыдущую; пока ждёт, её заменяет более
 * новая (ответ заменённой не обрабатывается).
 */
function serialWriter(): (write: ColumnsWrite) => void {
  let busy = false
  let next: ColumnsWrite | null = null
  const run = (write: ColumnsWrite): void => {
    if (busy) {
      next = write
      return
    }
    busy = true
    write
      .save()
      .then(write.done, write.failed)
      .finally(() => {
        busy = false
        const queued = next
        next = null
        if (queued) run(queued)
      })
  }
  return run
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
  const [write] = useState(serialWriter)
  // undefined — на экране ещё не выбирали.
  const [chosen, setChosen] = useState<string[] | null | undefined>(undefined)
  // Перенос старого выбора — один раз за открытие экрана (и в StrictMode).
  const settled = useRef(false)
  // На экране выбирали колонки: ответ переноса тогда кэш настройки не трогает.
  const touched = useRef(false)
  const server = useQuery({ queryKey: store.queryKey, queryFn: store.read, retry: false })
  const { save, legacyKey, queryKey, writable } = store

  useEffect(() => {
    if (!server.isSuccess || settled.current) return
    // На сервере пусто, на экране ещё не выбирали — старый выбор браузера уходит на сервер.
    if (server.data === null && legacy !== null && chosen === undefined) {
      // Неизвестно, какие колонки сервер примет (поля не загрузились), — перенос ждёт.
      if (writable === null) return
      settled.current = true
      const columns = legacy.filter(writable)
      if (columns.length === 0) {
        forgetLegacy(legacyKey)
        return
      }
      write({
        save: () => save(columns),
        done: (saved) => {
          forgetLegacy(legacyKey)
          if (!touched.current) queryClient.setQueryData(queryKey, saved)
        },
        failed: (error) => {
          // Отказ — переносить нечего; 5xx и сеть — перенос при следующем открытии.
          if (refused(error)) forgetLegacy(legacyKey)
        },
      })
      return
    }
    settled.current = true
    forgetLegacy(legacyKey)
  }, [
    server.isSuccess,
    server.data,
    legacy,
    chosen,
    writable,
    save,
    write,
    legacyKey,
    queryKey,
    queryClient,
  ])

  const source = chosen !== undefined ? chosen : server.isSuccess ? (server.data ?? legacy) : legacy
  const shown = (source ?? []).filter(accept)

  return {
    columns: shown.length > 0 ? shown : [...defaults],
    choose(next) {
      const value = next === null ? null : [...next]
      settled.current = true
      touched.current = true
      setChosen(value)
      queryClient.setQueryData(queryKey, value)
      write({
        save: () => save(value),
        done: () => forgetLegacy(legacyKey),
        failed: () => {
          // Не запомнили на сервере — выбор действует до перезагрузки.
        },
      })
    },
  }
}
