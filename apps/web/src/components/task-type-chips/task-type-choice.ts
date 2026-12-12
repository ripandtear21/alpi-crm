// Выбор чипов типов задач — один на оба экрана «Задачі»: список и календарь (тикет
// crm-pipedrive-look/67; спецификация эпика, пункт 12 приёмки: «в календаре — те же чипы»).
// Выбранные в списке типы выбраны и в календаре, и обратно; выбор держится при переходе между
// экранами и при перезагрузке страницы.
//
// Выбор хранится в памяти браузера (`localStorage`) за пользователем и проектом — как выбор
// меню «Фільтр» экрана задач (routes/tasks/tasks-selection.ts). Не на сервере: настройка вида
// пользователя (тикет crm-pipedrive-look/14) потребовала бы новой настройки в API, а выбор чипов —
// быстрый отбор экрана, не набор колонок, который нужен и на другом компьютере.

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

/** Выбор из памяти браузера; нет, испорчен или память недоступна — пусто («Усі»). */
export function storedTaskTypes(_userId: string, _projectId: string): string[] {
  throw new Error('not implemented')
}

/** Запомнить выбор; память недоступна — выбор действует до перезагрузки. */
export function storeTaskTypes(_userId: string, _projectId: string, _types: readonly string[]) {
  throw new Error('not implemented')
}

/**
 * Выбор чипов типов задач пользователя `userId` в проекте `projectId`. `known` — справочник типов:
 * пока он не загружен — выбор из памяти как есть, после — без типов, которых в нём нет.
 */
export function useTaskTypeChoice(
  _userId: string,
  _projectId: string,
  _known?: readonly KnownTaskType[],
): TaskTypeChoice {
  throw new Error('not implemented')
}
