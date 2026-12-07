import type { RolePermissions } from '@alpi/shared'
import type { TimelineEntity } from '../components/timeline/timeline-api.ts'

// Быстрое добавление «+» в шапке (тикет crm-pipedrive-look/21; Pipedrive — меню «+»,
// docs/research/pipedrive-screens.md §1.3, без «Лід» и «Товар»): кнопка справа от поиска, меню
// «Угода — D, Задача — A, Контакт — P, Організація — O, Нотатка — N» и сами клавиши на любом
// экране проекта.

/** Пункты меню — в порядке Pipedrive. */
export const QUICK_ADD_KINDS = ['deal', 'task', 'contact', 'organization', 'note'] as const
export type QuickAddKind = (typeof QUICK_ADD_KINDS)[number]

/** Клавиша пункта, как в Pipedrive: подпись справа в меню. */
export const QUICK_ADD_KEYS: Record<QuickAddKind, string> = {
  deal: 'D',
  task: 'A',
  contact: 'P',
  organization: 'O',
  note: 'N',
}

/** Какие пункты роль видит; без права пункта нет, и его клавиша ничего не делает. */
export type QuickAddRights = Record<QuickAddKind, boolean>

export function quickAddRights(_permissions: RolePermissions): QuickAddRights {
  throw new Error('not implemented')
}

/** Записи, к которым роль может добавить заметку (POST …/notes требует права «изменять»). */
export function noteEntities(_permissions: RolePermissions): TimelineEntity[] {
  throw new Error('not implemented')
}

/** Нажатие клавиши, которое смотрит быстрое добавление. */
export type QuickAddKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'
>

/**
 * Что делает нажатие: «+» — открыть меню, D, A, P, O, N — окно пункта, остальное — ничего.
 * Ничего — и с Ctrl, ⌘ или Alt, и когда фокус в поле ввода или редакторе, и когда открыт диалог.
 */
export function quickAddShortcut(
  _event: QuickAddKeyEvent,
  _document: Document,
): QuickAddKind | 'menu' | null {
  throw new Error('not implemented')
}

/** Кнопка «+» с меню, окна пунктов и клавиши; клиенты API — из контекста маршрута каркаса. */
export function QuickAdd() {
  return null
}
