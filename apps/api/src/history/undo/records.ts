import type { UndoEntityHandler, UndoRegistry } from './registry.ts'

// Обработчики записей с корзиной (тикет crm-history/03): сделки, контакты, организации —
// состояние (корзина, слияние, окончательно удалена), права и охват откатывающего, «в корзину»
// для созданного операцией, у сделки ещё восстановление из корзины (поле `deletedAt`). Действия
// корзины — те же функции, что у маршрутов (deals.ts, contacts.ts, organizations.ts). Поля
// массовых действий сделок добавляет тикет 04, созданное ключом — тикет 05.

const notImplemented = (): never => {
  throw new Error('not implemented')
}

export const DEAL_UNDO: UndoEntityHandler = {
  fields: new Set(['deletedAt']),
  states: notImplemented,
  inScope: notImplemented,
  revert: notImplemented,
  trash: notImplemented,
}

export const CONTACT_UNDO: UndoEntityHandler = {
  fields: new Set(),
  states: notImplemented,
  inScope: notImplemented,
  trash: notImplemented,
}

export const ORGANIZATION_UNDO: UndoEntityHandler = {
  fields: new Set(),
  states: notImplemented,
  inScope: notImplemented,
  trash: notImplemented,
}

/** Обработчики видов записей движка (index.ts); тикеты 04 и 05 расширяют. */
export const UNDO_HANDLERS: UndoRegistry = new Map([
  ['deal', DEAL_UNDO],
  ['contact', CONTACT_UNDO],
  ['organization', ORGANIZATION_UNDO],
])
