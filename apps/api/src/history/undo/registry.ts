import type { Database } from '@alpi/db'
import type { UndoLaterEdit } from '@alpi/shared'
import type { Transaction } from 'kysely'
import type { MemberAccess } from '../../roles/access.ts'
import type { Viewer } from '../../roles/scope.ts'
import type { RecordPlan } from './engine.ts'
import type { CurrentValues, UndoneRows } from './undone.ts'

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

/** Запись и прежние значения её полей — на сверку перед возвратом (`inspect`). */
export interface UndoInspectRecord {
  id: string
  values: readonly UndoFieldValue[]
}

/** Что сверка узнала о поле. */
export interface UndoFieldState {
  /** Значение сейчас — в том же виде, что в истории (JSON). */
  current: unknown
  /** Вернуть нельзя: код отказа (DEAL_HAS_PRODUCTS…), поле пропускается с REFUSED. */
  refusal?: string
  /** Поле скрыто от того, кто откатывает: предпросмотр не показывает его значений. */
  hidden?: boolean
  /**
   * Поля больше нет или оно недоступно (свое поле удалено, в архиве, скрыто ролью): причина —
   * `refusal`, а не расхождение значений, которого у такого поля не избежать.
   */
  unavailable?: boolean
}

/** id записи → поле → состояние. */
export type UndoInspection = ReadonlyMap<string, ReadonlyMap<string, UndoFieldState>>

/** Зачем нужно право на запись: вернуть поля (`revert`) или убрать созданную (`trash`). */
export type UndoPurpose = 'revert' | 'trash'

/**
 * Отказ на одной записи: запись не меняется и идёт в отчёт с причиной REFUSED и кодом `code`
 * (STAGE_DELETED, CONTACT_IN_TRASH…); остальные записи откатываются. Код
 * PERMISSION_DENIED — пропуск NO_PERMISSION. Любая другая ошибка внутри обработчика — тоже
 * пропуск REFUSED (код FAILED): движок выполняет каждую запись в своей точке сохранения.
 */
export class UndoRefusal extends Error {
  /** Код вида STAGE_DELETED: заглавные латинские буквы, цифры и «_». */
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
  /**
   * Сверяемые поля — поля частей с `inspect` (тикет crm-history/15): значение, которое разошлось с
   * историей, не затирается, а предпросмотр показывает «было — станет».
   */
  readonly inspected: ReadonlySet<string>
  /**
   * Поле → имя его группы: значения группы имеют смысл только вместе (сумма и валюта). Причина
   * пропуска одного поля группы — причина пропуска всех.
   */
  readonly linked: ReadonlyMap<string, string>
  /** Вид откатывается только у массовых операций; изменённое ключом API — NOT_UNDOABLE. */
  readonly bulkOnly?: boolean
  /**
   * Поля из `fields`, которые возвращаются только у массовых операций (тикет crm-deals/29): статус,
   * воронка, метки сделки. У отката ключа они — как поля не из `fields`: NOT_UNDOABLE.
   */
  readonly bulkFields: ReadonlySet<string>
  /** Группы сверх `linked` у массовых операций: поле → имя группы. */
  readonly bulkLinked: ReadonlyMap<string, string>
  /**
   * Сверка полей `inspected` перед возвратом: значения сейчас и отказы. `lock` — это откат: строки
   * записей заблокированы, а записи, которые он обрабатывает раньше, уже обработаны; иначе —
   * предпросмотр. `operationIds` — откатываемые операции и сам откат.
   */
  inspect?(
    trx: Transaction<Database>,
    records: readonly UndoInspectRecord[],
    ctx: UndoContext,
    operationIds: readonly string[],
    options: { lock: boolean },
  ): Promise<UndoInspection>
  /**
   * Значения сейчас полей без сверки (`inspect`) — в том же виде, что в истории: по ним движок
   * решает, не мешают ли отмене операции, отменённые позже (undone.ts; тикет crm-history/17). Поля в
   * ответе нет — их строки мешают.
   */
  current?(trx: Transaction<Database>, ids: readonly string[]): Promise<CurrentValues>
  /**
   * Группы записей, которые откатываются только вместе, одной транзакцией: одна отдаёт значение,
   * другая его получает (телефон контакта). Каждая из `ids` — ровно в одной группе; в группе бывают
   * и другие записи тех же операций. Нет метода — каждая запись сама по себе, по id.
   */
  units?(
    trx: Transaction<Database>,
    ids: readonly string[],
    operationIds: readonly string[],
  ): Promise<string[][]>
  /**
   * Согласовать планы записей между собой: то, чего не вернуть из-за других записей, — пропуск с
   * причиной. Ответ — все планы в порядке выполнения. Группа `units` приходит целиком: в
   * предпросмотре — вместе с остальными записями вида, при откате — одна. `undone` — строки истории
   * этих записей, которые отмене не мешают (undone.ts).
   */
  settle?(
    trx: Transaction<Database>,
    plans: readonly RecordPlan[],
    operationIds: readonly string[],
    undone: UndoneRows,
  ): Promise<RecordPlan[]>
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
   * Нет метода — поля этого вида не откатываются (NOT_UNDOABLE). Отказ — UndoRefusal. `pending` —
   * планы той же группы (`units`), которые выполнятся после этого.
   */
  revert?(
    trx: Transaction<Database>,
    id: string,
    values: readonly UndoFieldValue[],
    ctx: UndoContext,
    pending?: readonly RecordPlan[],
  ): Promise<void>
  /**
   * Убрать созданную откатываемой операцией запись `id`: в корзину (сделки, контакты,
   * организации, заметки, файлы) или удалить (строки товаров). Нет метода — NOT_UNDOABLE.
   */
  trash?(trx: Transaction<Database>, id: string, ctx: UndoContext): Promise<void>
  /**
   * Самая поздняя правка созданной записи после `since` сверх строк истории записи (их движок
   * смотрит сам): у сделки, контакта и организации — добавленные к ним заметки и файлы, у задачи —
   * файлы, у сделки и контакта ещё регистрации, у строки товаров — строки истории `products` её сделки (тикеты 05,
   * 11). Автор — любой, кроме операций `operationIds` (откатываемые и сам откат). null — правки
   * нет.
   */
  editAfter?(
    trx: Transaction<Database>,
    id: string,
    since: Date,
    operationIds: readonly string[],
  ): Promise<UndoLaterEdit | null>
}

/** Вид записи → обработчик. */
export type UndoRegistry = ReadonlyMap<string, UndoEntityHandler>

/**
 * Часть обработчика вида `entityType`. Ровно одна часть вида даёт `states` и `inScope` (основа
 * записи); `trash`, `units` и `settle` — не больше одной; поле — не больше одной части (вместе с её
 * `revert`); `editAfter` — любые части (берётся самая поздняя правка). Новое поле отката ключа —
 * новая запись в таблице столбцов (key-undo/fields.ts) или своя часть с `fields`, `inspect` и
 * `revert`.
 */
export interface UndoHandlerPart {
  entityType: string
  fields?: ReadonlySet<string>
  /** Начало имён полей, которых заранее не перечислить: `custom.` — свои поля проекта. */
  prefix?: string
  /** Вид записи откатывается только у массовых операций (даёт основа записи). */
  bulkOnly?: boolean
  /**
   * Возвращается раньше основы записи: без этих полей запись из корзины не вернуть (у сделки —
   * основной контакт, нынешний может сам лежать в корзине).
   */
  beforeBase?: boolean
  /** Группы полей этой части, которые возвращаются только вместе. */
  linked?: readonly (readonly string[])[]
  /** Поля из `fields`, которые возвращаются только у массовых операций. */
  bulkFields?: ReadonlySet<string>
  /** Группы полей этой части, которые возвращаются вместе только у массовых операций. */
  bulkLinked?: readonly (readonly string[])[]
  /** Сверка полей этой части; часть с `inspect` получает только свои значения. */
  inspect?: UndoEntityHandler['inspect']
  /** Значения сейчас полей этой части; нужны части без `inspect`. */
  current?: UndoEntityHandler['current']
  states?: UndoEntityHandler['states']
  inScope?: UndoEntityHandler['inScope']
  units?: UndoEntityHandler['units']
  settle?: UndoEntityHandler['settle']
  revert?: UndoEntityHandler['revert']
  trash?: UndoEntityHandler['trash']
  editAfter?: UndoEntityHandler['editAfter']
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
 * в порядке списка. Поля правятся, пока запись живая, поэтому место основы (корзины) зависит от
 * того, куда идёт запись: возвращается из корзины — основа первая, раньше неё только части с
 * `beforeBase`; уходит в корзину — основа последняя.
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

/** Имена полей и ещё все, что начинаются с одного из `prefixes`. */
class FieldNames extends Set<string> {
  readonly #prefixes: readonly string[]

  constructor(names: Iterable<string>, parts: readonly UndoHandlerPart[]) {
    super(names)
    this.#prefixes = parts.flatMap((p) => (p.prefix === undefined ? [] : [p.prefix]))
  }

  override has(field: string): boolean {
    return super.has(field) || this.#prefixes.some((prefix) => field.startsWith(prefix))
  }
}

function only<K extends 'states' | 'inScope' | 'trash' | 'units' | 'settle'>(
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
  const units = only(type, parts, 'units')
  const settle = only(type, parts, 'settle')
  if (!states || !inScope) {
    throw new UndoRegistryError(`откат «${type}»: нет основы записи (states и inScope)`)
  }
  /** Поле → часть, которая его возвращает. */
  const owners = new Map<string, UndoHandlerPart>()
  for (const part of parts) {
    if (((part.fields?.size ?? 0) > 0 || part.prefix !== undefined) && !part.revert) {
      throw new UndoRegistryError(`откат «${type}»: поля без revert`)
    }
    for (const field of part.fields ?? []) {
      if (owners.has(field))
        throw new UndoRegistryError(`откат «${type}»: поле ${field} в двух частях`)
      owners.set(field, part)
    }
  }
  const ownerOf = (field: string) =>
    owners.get(field) ??
    parts.find((part) => part.prefix !== undefined && field.startsWith(part.prefix))
  const linked = new Map<string, string>()
  const bulkLinked = new Map<string, string>()
  for (const part of parts) {
    for (const [groups, map] of [
      [part.linked, linked],
      [part.bulkLinked, bulkLinked],
    ] as const) {
      for (const group of groups ?? []) {
        for (const field of group) {
          // Второе поле группы, которого операции не меняли, сверяется: без `inspect` нечем. Массовое
          // действие со своей группой меняет её целиком или поле, у которого пары нет.
          const inspected = part.inspect !== undefined || map === bulkLinked
          if (
            !part.fields?.has(field) ||
            !inspected ||
            linked.has(field) ||
            bulkLinked.has(field)
          ) {
            throw new UndoRegistryError(
              `откат «${type}»: группа с полем ${field} не из своей части`,
            )
          }
          map.set(field, group[0] ?? field)
        }
      }
    }
    for (const field of part.bulkFields ?? []) {
      if (!part.fields?.has(field)) {
        throw new UndoRegistryError(`откат «${type}»: поле ${field} не из своей части`)
      }
    }
  }
  const editors = parts.flatMap((p) => (p.editAfter ? [p.editAfter] : []))
  const inspectors = parts.filter((p) => p.inspect !== undefined)
  const handler: UndoEntityHandler = {
    fields: new FieldNames(owners.keys(), parts),
    inspected: new FieldNames(
      inspectors.flatMap((p) => [...(p.fields ?? [])]),
      inspectors,
    ),
    linked,
    bulkFields: new Set(parts.flatMap((part) => [...(part.bulkFields ?? [])])),
    bulkLinked,
    ...(parts.some((part) => part.bulkOnly) ? { bulkOnly: true } : {}),
    states,
    inScope,
    ...(trash ? { trash } : {}),
    ...(units ? { units } : {}),
    ...(settle ? { settle } : {}),
  }
  if (inspectors.length > 0) {
    handler.inspect = async (trx, records, ctx, operationIds, options) => {
      const merged = new Map<string, Map<string, UndoFieldState>>()
      for (const part of inspectors) {
        const own = records.flatMap(({ id, values }) => {
          const mine = values.filter((v) => ownerOf(v.field) === part)
          return mine.length > 0 ? [{ id, values: mine }] : []
        })
        if (own.length === 0) continue
        const found = await part.inspect?.(trx, own, ctx, operationIds, options)
        for (const [id, states] of found ?? []) {
          merged.set(id, new Map([...(merged.get(id) ?? []), ...states]))
        }
      }
      return merged
    }
  }
  const readers = parts.flatMap((p) => (p.current ? [p.current] : []))
  if (readers.length > 0) {
    handler.current = async (trx, ids) => {
      const merged = new Map<string, Map<string, unknown>>()
      for (const read of readers) {
        for (const [id, values] of await read(trx, ids)) {
          merged.set(id, new Map([...(merged.get(id) ?? []), ...values]))
        }
      }
      return merged
    }
  }
  if (parts.some((part) => part.revert)) {
    const returning = [...parts].sort((a, b) => Number(!a.beforeBase) - Number(!b.beforeBase))
    const leaving = [...returning].sort((a, b) => Number(!!a.states) - Number(!!b.states))
    handler.revert = async (trx, id, values, ctx, pending) => {
      const unknown = values.find((v) => !ownerOf(v.field))
      if (unknown) throw new Error(`откат «${type}»: поле ${unknown.field} без обработчика`)
      const leaves = values.some((v) => v.field === 'deletedAt' && v.value !== null)
      for (const part of leaves ? leaving : returning) {
        const own = values.filter((v) => ownerOf(v.field) === part)
        if (own.length > 0) await part.revert?.(trx, id, own, ctx, pending)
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
