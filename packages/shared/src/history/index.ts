// Откат операций истории изменений (эпик crm-history, тикет 03; .scratch/crm-history/spec.md,
// «Как идёт откат»): коды причин пропуска, коды отказа запуска, срок отката и числа отчёта —
// общие для сервера (движок отката, apps/api/src/history/undo) и клиента (экраны тикетов 07, 09).

/** Сколько дней после конца операции её можно откатить (пункт 9 решений владельца). */
export const UNDO_WINDOW_DAYS = 30

/**
 * Почему запись или поле не откачены (`history_undo_item.reason`):
 * - CHANGED_AFTER — «змінено після операції»: после последней строки истории откатываемых операций у
 *   поля есть строка другой операции или ручной правки (решено без владельца — подтвердить: по
 *   истории, а не сравнением значений) или такая правка между двумя изменениями ключа поставила
 *   другое значение, чем было до ключа (тикет 16, пункт 10);
 * - CHANGED_AFTER_CREATE — «змінено після створення»: созданную операцией запись потом руками
 *   менял человек (пользователь по сессии вне массовой операции, пункт 2);
 * - TRASHED_AFTER — «видалено після операції»: запись в корзине не из-за откатываемых операций;
 * - PURGED — «остаточно видалено»: строки записи нет, а в history_operation_record она есть;
 * - MERGED — «об'єднано з X»: запись слита, `merged_into_id` — оставшаяся;
 * - NO_PERMISSION — «немає прав»: запись вне права или охвата того, кто откатывает;
 * - REFUSED — отказ базы или модуля на этой записи (`detail` — код отказа: OPEN_DEAL_EXISTS,
 *   STAGE_DELETED, CONTACT_IN_TRASH…); остальные записи откатываются (решено без владельца —
 *   подтвердить);
 * - NOT_UNDOABLE — «не відкочується»: у вида записи нет обработчика или поле обработчик не
 *   возвращает.
 */
export const UNDO_SKIP_REASONS = [
  'CHANGED_AFTER',
  'CHANGED_AFTER_CREATE',
  'TRASHED_AFTER',
  'PURGED',
  'MERGED',
  'NO_PERMISSION',
  'REFUSED',
  'NOT_UNDOABLE',
] as const
export type UndoSkipReason = (typeof UNDO_SKIP_REASONS)[number]

/** Итог по записи или полю в отчёте отката. */
export const UNDO_OUTCOMES = ['reverted', 'skipped'] as const
export type UndoOutcome = (typeof UNDO_OUTCOMES)[number]

/**
 * Отказ запуска или предпросмотра отката (поле `code` ответа RFC 9457):
 * - 404 OPERATION_NOT_FOUND — операции нет в проекте (или она чужого проекта);
 * - 404 API_KEY_NOT_FOUND — ключа нет в проекте;
 * - 400 INVALID_PERIOD — период ключа пустой или перевёрнут;
 * - 403 UNDO_FORBIDDEN — массовую операцию откатывает её инициатор с правом «массовые операции»
 *   или администратор проекта; изменения ключа — только администратор (пункт 4);
 * - 409 OPERATION_ALREADY_UNDONE — откат этой операции уже идёт или прошёл;
 * - 409 UNDO_NOT_UNDOABLE — откат не откатывается (пункт 7);
 * - 409 OPERATION_IN_PROGRESS — операция ещё не закончилась;
 * - 409 UNDO_EXPIRED — прошло больше `UNDO_WINDOW_DAYS` дней после конца операции (у ключа —
 *   начало периода раньше, чем `UNDO_WINDOW_DAYS` дней назад);
 * - 409 NOTHING_TO_UNDO — у ключа за период нет операций, которые можно откатить;
 * - 409 UNDO_TOO_LARGE — у ключа за период больше операций, чем откатывается за раз
 *   (`details.limit` — предел, `details.operations` — сколько их; тикет crm-history/05).
 */
export const UNDO_ERROR_CODES = [
  'OPERATION_NOT_FOUND',
  'API_KEY_NOT_FOUND',
  'INVALID_PERIOD',
  'UNDO_FORBIDDEN',
  'OPERATION_ALREADY_UNDONE',
  'UNDO_NOT_UNDOABLE',
  'OPERATION_IN_PROGRESS',
  'UNDO_EXPIRED',
  'NOTHING_TO_UNDO',
  'UNDO_TOO_LARGE',
] as const
export type UndoErrorCode = (typeof UNDO_ERROR_CODES)[number]

/**
 * Числа предпросмотра и итога отката. Запись «вернулась», если у неё вернулось хотя бы одно поле
 * или она целиком ушла в корзину (созданная операцией); иначе — «пропущена». Поля — строки
 * отчёта по полю (`field` не null); `skipped` — строки отчёта с пропуском по каждой причине.
 */
export interface UndoCounts {
  records: { reverted: number; skipped: number }
  fields: { reverted: number; skipped: number }
  skipped: Record<UndoSkipReason, number>
}

/** Более поздняя правка, из-за которой поле или созданная запись не тронуты. */
export interface UndoLaterEdit {
  /** Время в ISO 8601. */
  at: string
  /** Автор — пользователь, ключ API или источник регистраций; все null — система. */
  actorId: string | null
  apiKeyId: string | null
  intakeSourceId: string | null
}

/** Строка отчёта отката. */
export interface UndoReportItem {
  entityType: string
  entityId: string
  /**
   * Поле в именах API (`stageId`, `deletedAt`, своё поле — `custom.<код>`); null — вся запись;
   * `custom` без кода — своё поле, которое скрыто от смотрящего (тикет crm-history/16).
   */
  field: string | null
  outcome: UndoOutcome
  /** Причина пропуска; null у вернувшегося. */
  reason: UndoSkipReason | null
  /** Код отказа у REFUSED; иначе null. */
  detail: string | null
  /** У CHANGED_AFTER и CHANGED_AFTER_CREATE — кто и когда менял. */
  laterEdit: UndoLaterEdit | null
  /** У MERGED — оставшаяся запись. */
  mergedIntoId: string | null
}

/**
 * Строка отчёта в ответе `GET /history/undos/:id`: ещё название записи (тикет crm-build/16).
 * `title` — название сделки или организации, имя контакта; null — у вида записи названия нет,
 * запись удалена окончательно или у смотрящего нет к ней доступа (тогда показывают начало id).
 * `trash` — запись пропущена целиком и сейчас лежит в корзине (тикет crm-history/16); нет поля — не в
 * корзине или смотрящий её не видит.
 */
export interface UndoReportRow extends UndoReportItem {
  title: string | null
  trash?: UndoRowTrash
}

/** Запись в корзине: у заметки и файла `parent` — сделка, контакт или организация, где их искать. */
export interface UndoRowTrash {
  parent: { entityType: string; entityId: string; title: string } | null
}

/**
 * Поле в предпросмотре отката (тикет crm-history/15): строка отчёта и «было — станет». Значения —
 * как в ответах API (`from` — сейчас, `to` — после отката). `change` null — поле не вернётся или
 * значения смотрящему не показаны: поле скрыто его ролью или запись вне его охвата чтения. Строка с
 * `field` null — запись целиком: контакт, из-за которого телефон или email остаются у другого.
 */
export interface UndoPreviewField extends UndoReportRow {
  change: { from: unknown; to: unknown } | null
}

/** Наибольшее число полей в ответе предпросмотра; сколько их всего — `changes.total`. */
export const UNDO_PREVIEW_FIELDS = 200

/**
 * Ответ предпросмотра отката: числа и поля, у которых есть «было — станет» (поля отмены изменений
 * ключа API: apps/api/src/history/key-undo/). Нет таких полей — нет и `changes`.
 */
export interface UndoPreview extends UndoCounts {
  changes?: { total: number; rows: UndoPreviewField[] }
}

/** Нулевые числа: основа для подсчёта. */
export function emptyUndoCounts(): UndoCounts {
  return {
    records: { reverted: 0, skipped: 0 },
    fields: { reverted: 0, skipped: 0 },
    skipped: Object.fromEntries(UNDO_SKIP_REASONS.map((r) => [r, 0])) as Record<
      UndoSkipReason,
      number
    >,
  }
}
