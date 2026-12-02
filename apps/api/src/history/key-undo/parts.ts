import type { UndoHandlerPart } from '../undo/registry.ts'

// Части обработчиков движка отката для отката ключа за период (тикет crm-history/05;
// .scratch/crm-history/spec.md, «Как идёт откат», «Откат изменений ключа за период»; пункты 2,
// 13 решений владельца). Движок (history/undo/engine.ts) сам решает, что созданное операциями
// ключа убрать, а что не трогать; части дают ему виды записей, которых нет в основе
// (undo/records.ts):
//
// - заметка и файл — в корзину тикета 02 (trash/attached.ts); право — право на запись, к которой
//   они прикреплены, для того же действия (убрать — «удалять», как удаление чужой заметки);
// - строка товаров — удаляется, как удаление строки руками (deals/lines.ts, removeLine): с
//   историей `products` сделки от имени того, кто откатывает; право — «сделки: изменять» и
//   охват сделки; правка человеком — строка истории `products` этой сделки с его авторством
//   (решено без владельца — подтвердить);
// - сделка — правка человеком после создания сверх её строк истории: заметка или файл,
//   добавленные человеком (строки товаров — уже строки истории `products` сделки).
//
// Заметку, созданную ключом, человек править не может: менять заметку может только её автор
// (notes/notes.ts, ownedBy), а автор здесь — ключ. Поэтому правки человеком у заметки не ищутся
// (правило «текст правили по сессии после создания» — решено без владельца, подтвердить).

export const NOTE_UNDO_BASE: UndoHandlerPart = {
  entityType: 'note',
  async states() {
    throw new Error('not implemented')
  },
  async inScope() {
    throw new Error('not implemented')
  },
  async trash() {
    throw new Error('not implemented')
  },
}

export const FILE_UNDO_BASE: UndoHandlerPart = {
  entityType: 'file',
  async states() {
    throw new Error('not implemented')
  },
  async inScope() {
    throw new Error('not implemented')
  },
  async trash() {
    throw new Error('not implemented')
  },
}

export const DEAL_PRODUCT_UNDO_BASE: UndoHandlerPart = {
  entityType: 'deal_product',
  async states() {
    throw new Error('not implemented')
  },
  async inScope() {
    throw new Error('not implemented')
  },
  async trash() {
    throw new Error('not implemented')
  },
  async humanEditAfter() {
    throw new Error('not implemented')
  },
}

/** Сделка: заметки и файлы, добавленные человеком после создания. */
export const DEAL_HUMAN_EDITS: UndoHandlerPart = {
  entityType: 'deal',
  async humanEditAfter() {
    throw new Error('not implemented')
  },
}

/** Части отката ключа за период: в общий реестр приложения (bulk-undo/registry.ts). */
export const KEY_UNDO_PARTS: readonly UndoHandlerPart[] = [
  NOTE_UNDO_BASE,
  FILE_UNDO_BASE,
  DEAL_PRODUCT_UNDO_BASE,
  DEAL_HUMAN_EDITS,
]
