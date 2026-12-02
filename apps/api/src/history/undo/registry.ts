import type { Database } from '@alpi/db'
import type { UndoLaterEdit } from '@alpi/shared'
import type { Transaction } from 'kysely'
import type { MemberAccess } from '../../roles/access.ts'
import type { Viewer } from '../../roles/scope.ts'

// Реестр обработчиков отката (тикет crm-history/03): вид записи (`change_log.entity_type`,
// `history_operation_created.entity_type`) → обработчик. Движок (engine.ts) сам решает, что
// откатывать: какие записи трогали откатываемые операции (history_operation_record), к какому
// значению вернуть поле, где конфликт, какую запись пропустить целиком. Обработчик знает только
// свой вид записи: её состояние, права на неё и как вернуть поле или убрать созданную в корзину.
// Сделки, контакты, организации (корзина и восстановление) — records.ts; поля сделок массовых
// действий — тикет 04, созданное ключом — тикет 05.

/** Кто откатывает и в каком откате: права — на момент текущей порции. */
export interface UndoContext {
  projectId: string
  /** Откат: операция вида `undo`. */
  undoId: string
  /** Кто откатывает (`user.id`): автор изменений отката. */
  actorId: string
  access: MemberAccess
  viewer: Viewer
}

/**
 * Состояние записи для движка. Записи без строки (окончательно удалена из корзины) в ответе
 * `states` нет.
 */
export type UndoRecordState =
  | { kind: 'live' }
  | { kind: 'trashed' }
  | { kind: 'merged'; intoId: string }

/** Поле и значение, к которому оно возвращается: `before` строки истории (JSON). */
export interface UndoFieldValue {
  field: string
  value: unknown
}

/** Зачем нужно право на запись: вернуть поля (`revert`) или убрать созданную (`trash`). */
export type UndoPurpose = 'revert' | 'trash'

/**
 * Отказ на одной записи: запись не меняется и идёт в отчёт с причиной REFUSED и кодом `code`
 * (OPEN_DEAL_EXISTS, STAGE_DELETED, CONTACT_IN_TRASH…); остальные записи откатываются. Код
 * PERMISSION_DENIED — пропуск NO_PERMISSION. Любая другая ошибка внутри обработчика — тоже
 * пропуск REFUSED (код FAILED): движок выполняет каждую запись в своей точке сохранения.
 */
export class UndoRefusal extends Error {
  /** Код вида OPEN_DEAL_EXISTS: заглавные латинские буквы, цифры и «_». */
  readonly code: string

  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = 'UndoRefusal'
    this.code = code
  }
}

/** Обработчик вида записи. Все методы получают транзакцию проекта (RLS — только его строки). */
export interface UndoEntityHandler {
  /**
   * Поля (имена API, как `change_log.field`), которые `revert` умеет вернуть. Поле не из списка —
   * пропуск NOT_UNDOABLE. `deletedAt` — восстановление из корзины того, что положила туда
   * откатываемая операция.
   */
  readonly fields: ReadonlySet<string>
  /** Состояние записей `ids`; `lock` — заблокировать строки до конца порции (откат, не предпросмотр). */
  states(
    trx: Transaction<Database>,
    ids: readonly string[],
    options: { lock: boolean },
  ): Promise<ReadonlyMap<string, UndoRecordState>>
  /** Какие из `ids` откатывающий может менять для `purpose`: право части системы и охват. */
  inScope(
    trx: Transaction<Database>,
    ids: readonly string[],
    ctx: UndoContext,
    purpose: UndoPurpose,
  ): Promise<ReadonlySet<string>>
  /**
   * Вернуть поля записи `id` (только из `fields`), с историей от имени откатывающего и событиями.
   * Нет метода — поля этого вида не откатываются (NOT_UNDOABLE). Отказ — UndoRefusal.
   */
  revert?(
    trx: Transaction<Database>,
    id: string,
    values: readonly UndoFieldValue[],
    ctx: UndoContext,
  ): Promise<void>
  /**
   * Убрать созданную откатываемой операцией запись `id`: в корзину (сделки, контакты,
   * организации, заметки, файлы) или удалить (строки товаров). Нет метода — NOT_UNDOABLE.
   */
  trash?(trx: Transaction<Database>, id: string, ctx: UndoContext): Promise<void>
  /**
   * Правка человеком после `since` сверх строк истории записи (их движок смотрит сам): у сделки —
   * добавленные им заметки, файлы, строки товаров (тикет 05). null — нет.
   */
  humanEditAfter?(
    trx: Transaction<Database>,
    id: string,
    since: Date,
  ): Promise<UndoLaterEdit | null>
}

/** Вид записи → обработчик. */
export type UndoRegistry = ReadonlyMap<string, UndoEntityHandler>
