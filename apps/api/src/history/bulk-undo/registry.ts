import { DIRECTORY_UNDO_PARTS } from '../key-undo/directories.ts'
import { KEY_FIELD_UNDO_PARTS } from '../key-undo/fields.ts'
import { KEY_UNDO_PARTS } from '../key-undo/parts.ts'
import { RECORD_UNDO_PARTS } from '../undo/records.ts'
import { buildUndoRegistry, type UndoRegistry } from '../undo/registry.ts'
import { DEAL_BULK_UNDO_PARTS } from './deal-fields.ts'
import { MEMBER_TRANSFER_UNDO_PARTS } from './owners.ts'

/**
 * Реестр обработчиков отката приложения — один на всё: его получают и маршруты отката
 * (`createApp`, поле `undo`), и действие `history.undo` исполнителя массовых операций (index.ts).
 * Первыми — основы записей с корзиной (тикет crm-history/03), потом поля массовых действий
 * сделок (тикет 04), потом части отката ключа за период (тикет 05): заметки, файлы, строки
 * товаров и правки человеком у созданной сделки; дальше — поля, которые возвращает отмена
 * изменений ключа (тикеты 15, 16): поля сделки, контакта и организации, в том числе свои;
 * товары, варианты списков и метки (тикет crm-integrations-api/31), результаты задач и языки
 * контакта (crm-tasks/19); последними — ответственные
 * контактов и поля задач после передачи записей участника (crm-build/28) и массовых действий с
 * задачами (crm-tasks/17).
 */
export const UNDO_REGISTRY: UndoRegistry = buildUndoRegistry([
  ...RECORD_UNDO_PARTS,
  ...DEAL_BULK_UNDO_PARTS,
  ...KEY_UNDO_PARTS,
  ...KEY_FIELD_UNDO_PARTS,
  ...DIRECTORY_UNDO_PARTS,
  ...MEMBER_TRANSFER_UNDO_PARTS,
])
