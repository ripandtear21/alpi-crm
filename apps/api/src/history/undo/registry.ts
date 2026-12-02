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
//
// Обработчик вида собирается из частей (UndoHandlerPart, buildUndoRegistry): основа записи с
// корзиной — records.ts (состояние, права, «в корзину», восстановление `deletedAt`); поля сделок
// массовых действий — часть тикета 04, правки у созданного — часть тикетов 05 и 11. Части
// одного вида объединяются: поля — объединением, `revert` — по полю (своя часть каждому полю).
// Список частей — в index.ts.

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
   * Самая поздняя правка созданной записи после `since` сверх строк истории записи (их движок
   * смотрит сам): у сделки, контакта и организации — добавленные к ним заметки и файлы, у сделки и
   * контакта ещё регистрации, у строки товаров — строки истории `products` её сделки (тикеты 05,
   * 11). Автор — любой, кроме операций `operationIds` (откатываемые и сам откат). null — правки
   * нет.
   */
  editAfter?(
    trx: Transaction<Database>,
    id: string,
    since: Date,
    operationIds: readonly string[],
  ): Promise<UndoLaterEdit | null>
  /**
   * Изменённая (не созданная) запись вида — в отчёте одной строкой NOT_UNDOABLE на всю запись, без
   * строк полей и конфликтов: у заметки поля истории — служебные отметки правки и удаления ключом
   * (notes/notes.ts), а не поля, которые можно вернуть (тикет 05). Нет — по полям.
   */
  readonly wholeRecord?: boolean
}

/** Вид записи → обработчик. */
export type UndoRegistry = ReadonlyMap<string, UndoEntityHandler>

/**
 * Часть обработчика вида `entityType`. Ровно одна часть вида даёт `states` и `inScope` (основа
 * записи); `trash` — не больше одной; поле — не больше одной части (вместе с её `revert`);
 * `editAfter` — любые части (берётся самая поздняя правка).
 */
export interface UndoHandlerPart {
  entityType: string
  fields?: ReadonlySet<string>
  states?: UndoEntityHandler['states']
  inScope?: UndoEntityHandler['inScope']
  revert?: UndoEntityHandler['revert']
  trash?: UndoEntityHandler['trash']
  editAfter?: UndoEntityHandler['editAfter']
  /** Запись вида в отчёте — целиком (UndoEntityHandler.wholeRecord); любая часть. */
  wholeRecord?: boolean
}

/** Части реестра противоречат друг другу: ошибка сборки приложения, а не отката. */
export class UndoRegistryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UndoRegistryError'
  }
}

/**
 * Реестр из частей. `revert` собранного обработчика делит значения по частям полей и зовёт части
 * в порядке списка (основа с корзиной — первой: запись сначала возвращается из корзины).
 */
export function buildUndoRegistry(parts: readonly UndoHandlerPart[]): UndoRegistry {
  const byType = new Map<string, UndoHandlerPart[]>()
  for (const part of parts) {
    byType.set(part.entityType, [...(byType.get(part.entityType) ?? []), part])
  }
  const registry = new Map<string, UndoEntityHandler>()
  for (const [type, list] of byType) registry.set(type, mergeParts(type, list))
  return registry
}

function only<K extends 'states' | 'inScope' | 'trash'>(
  type: string,
  parts: readonly UndoHandlerPart[],
  key: K,
): UndoHandlerPart[K] | undefined {
  const found = parts.filter((p) => p[key] !== undefined)
  if (found.length > 1) throw new UndoRegistryError(`откат «${type}»: «${key}» в двух частях`)
  return found[0]?.[key]
}

function mergeParts(type: string, parts: readonly UndoHandlerPart[]): UndoEntityHandler {
  const states = only(type, parts, 'states')
  const inScope = only(type, parts, 'inScope')
  const trash = only(type, parts, 'trash')
  if (!states || !inScope) {
    throw new UndoRegistryError(`откат «${type}»: нет основы записи (states и inScope)`)
  }
  /** Поле → часть, которая его возвращает. */
  const owners = new Map<string, UndoHandlerPart>()
  for (const part of parts) {
    if ((part.fields?.size ?? 0) > 0 && !part.revert) {
      throw new UndoRegistryError(`откат «${type}»: поля без revert`)
    }
    for (const field of part.fields ?? []) {
      if (owners.has(field))
        throw new UndoRegistryError(`откат «${type}»: поле ${field} в двух частях`)
      owners.set(field, part)
    }
  }
  const editors = parts.flatMap((p) => (p.editAfter ? [p.editAfter] : []))
  const handler: UndoEntityHandler = {
    fields: new Set(owners.keys()),
    states,
    inScope,
    ...(trash ? { trash } : {}),
    ...(parts.some((p) => p.wholeRecord) ? { wholeRecord: true } : {}),
  }
  if (owners.size > 0) {
    handler.revert = async (trx, id, values, ctx) => {
      const unknown = values.find((v) => !owners.has(v.field))
      if (unknown) throw new Error(`откат «${type}»: поле ${unknown.field} без обработчика`)
      for (const part of parts) {
        const own = values.filter((v) => owners.get(v.field) === part)
        if (own.length > 0) await part.revert?.(trx, id, own, ctx)
      }
    }
  }
  if (editors.length > 0) {
    handler.editAfter = async (trx, id, since, operationIds) => {
      let latest: UndoLaterEdit | null = null
      for (const editor of editors) {
        const edit = await editor(trx, id, since, operationIds)
        if (edit && (latest === null || edit.at > latest.at)) latest = edit
      }
      return latest
    }
  }
  return handler
}
