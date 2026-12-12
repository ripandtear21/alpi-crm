import { useState } from 'react'

// Выбор чипов типов задач — один на оба экрана «Задачі»: список и календарь (тикет
// crm-pipedrive-look/67; спецификация эпика, пункт 12 приёмки: «в календаре — те же чипы»).
// Выбранные в списке типы выбраны и в календаре, и обратно; выбор держится при переходе между
// экранами и при перезагрузке страницы.
//
// Выбор хранится в памяти браузера (`localStorage`) за пользователем и проектом — как выбор
// меню «Фільтр» экрана задач (routes/tasks/tasks-selection.ts). Не на сервере: настройка вида
// пользователя (тикет crm-pipedrive-look/14) потребовала бы новой настройки в API, а выбор чипов —
// быстрый отбор экрана, не набор колонок, который нужен и на другом компьютере.
//
// - Экраны «Задачі» не открыты одновременно в одной вкладке: каждый читает память при открытии.
//   Другие вкладки не подписаны на событие `storage` — выбор в одной вкладке виден в другой после
//   перехода или перезагрузки (тикет этого не требует).
// - Тип удалён из справочника — из выбора он выпадает, когда справочник загружен (`known`).
//   Архивный тип в справочнике экранов есть (`/task-types?archived=true`) и показан чипом —
//   его выбор остаётся видимым, поэтому не отбрасывается.

const STORAGE_KEY = 'alpi.tasks.typeChips'

/** Тип задачи из справочника: чтобы отбросить из памяти типы, которых в проекте больше нет. */
export interface KnownTaskType {
  id: string
}

/** Выбранные чипы и их смена. */
export interface TaskTypeChoice {
  /** Выбранные типы; пусто — «Усі». */
  types: string[]
  /** Новый выбор: виден на обоих экранах «Задачі» и после перезагрузки. */
  choose: (types: string[]) => void
}

const storageKey = (userId: string, projectId: string) => `${STORAGE_KEY}.${userId}.${projectId}`

/** Выбор из памяти браузера; нет, испорчен или память недоступна — пусто («Усі»). */
export function storedTaskTypes(userId: string, projectId: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(stored)) return []
    return stored.filter((id): id is string => typeof id === 'string')
  } catch {
    return []
  }
}

/** Запомнить выбор; память недоступна — выбор действует до перезагрузки. */
export function storeTaskTypes(userId: string, projectId: string, types: readonly string[]) {
  try {
    window.localStorage.setItem(storageKey(userId, projectId), JSON.stringify(types))
  } catch {
    // Не запомнили — выбор остаётся на экране до перехода или перезагрузки.
  }
}

/**
 * Выбор чипов типов задач пользователя `userId` в проекте `projectId`. `known` — справочник типов,
 * тот же, что у ряда чипов: пока он не загружен — выбор из памяти как есть, после — без типов,
 * которых в нём нет.
 */
export function useTaskTypeChoice(
  userId: string,
  projectId: string,
  known?: readonly KnownTaskType[],
): TaskTypeChoice {
  const key = storageKey(userId, projectId)
  const [state, setState] = useState(() => ({ key, types: storedTaskTypes(userId, projectId) }))
  // Другой пользователь или проект без нового экрана — выбор из памяти для них.
  let current = state
  if (state.key !== key) {
    current = { key, types: storedTaskTypes(userId, projectId) }
    setState(current)
  }

  const types = known
    ? current.types.filter((id) => known.some((type) => type.id === id))
    : current.types

  const choose = (next: string[]) => {
    setState({ key, types: next })
    storeTaskTypes(userId, projectId, next)
  }

  return { types, choose }
}
