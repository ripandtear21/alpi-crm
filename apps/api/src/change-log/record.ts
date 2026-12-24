import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { collectChanges } from '../events/record-events.ts'
import type { ProjectEnv } from '../middleware/project-context.ts'
import { resolveLeft } from '../pipedrive-sync/left-records.ts'
import { purgeRecordUnmapped } from '../trash/unmapped.ts'

// Журнал изменений «сущность, id, кто, когда, поле, было → стало» (тикет crm-deals/03;
// spec.md, раздел 3.2, change_log; таблица — packages/db/migrations/0009_contacts.ts).
//
// Запись — той же транзакцией проекта, что и само изменение: откатилось изменение — откатилась
// и запись, а ошибка записи отменяет изменение. Пишут контакты и организации; сделки
// (тикет 05) и платежи зовут те же функции со своим типом сущности.
//
// Отличие от журнала опасных действий (audit/record.ts): там — кто что сделал (роль, вход,
// окончательное удаление), здесь — история значений полей записи для её карточки.

/**
 * Чья история: тип сущности в change_log.entity_type. 'registration' — просмотры вебинара
 * (тикет crm-intake/08); удаляется вместе с регистрацией (триггер миграции 0030). 'note' — правка
 * текста (`text`, с прежним текстом), удаление в корзину и возврат из неё (`deletedAt`; тикеты
 * crm-history/12, crm-deals/30, notes/notes.ts); удаляется вместе с заметкой (триггер миграции
 * 0034). Строки `updatedAt` и `deleted` без текста — от тикета crm-history/05. 'file' —
 * файл убран в корзину ключом API и возвращён (`deletedAt`; тикет crm-integrations-api/30). 'task' —
 * задача (тикет crm-tasks/04, tasks/tasks.ts); удаляется вместе с задачей (триггер миграции 0036).
 * 'product', 'field_option', 'deal_label' — справочники (тикет crm-integrations-api/31): по этим
 * строкам отмена изменений ключа возвращает прежнее и видит правки человека; 'task_result' и
 * 'contact_language' — тоже (тикет crm-tasks/19).
 */
export type ChangeLogEntity =
  | 'contact'
  | 'organization'
  | 'deal'
  | 'registration'
  | 'note'
  | 'file'
  | 'task'
  | 'product'
  | 'field_option'
  | 'deal_label'
  | 'task_result'
  | 'contact_language'

/**
 * Поле строки истории «запись удалена окончательно» (`false → true`): после такого удаления
 * строки записи нет, и откат отличает её от стёртой позже (тикет crm-history/05).
 */
export const DELETED_FIELD = 'deleted'

/**
 * Поле строки истории «запись создана операцией» (`false → true`): задача массового действия со
 * сделками (тикет crm-deals/29), товар, вариант списка и метка, заведённые ключом API (тикет
 * crm-integrations-api/31). По ней отмена операции находит, что убрать; ручное создание её не пишет.
 */
export const CREATED_FIELD = 'created'

/** Изменение одного поля; значения — то, что API отдаёт в ответе (JSON). */
export interface FieldChange {
  /** Имя поля в API: firstName, phones, deletedAt… */
  field: string
  before: unknown
  after: unknown
  /**
   * Подписи номеров до правки телефонов контакта, {номер: подпись} (тикет crm-deals/18): в `before` —
   * только номера, а отмена возвращает номер вместе с подписью. В ответах API их нет.
   */
  phoneLabels?: Record<string, string>
  /**
   * Отметка «сумму указали явно» (deal.amount_entered) до правки суммы сделки (тикет crm-fields/11):
   * отмена возвращает её вместе с суммой. В ответах API её нет.
   */
  amountEntered?: boolean
}

/**
 * Поля `fields` (не названы — все), значения которых в `before` и `after` различаются. Сравнение по
 * JSON: списки телефонов сравниваются по составу и порядку (основной — первым).
 */
export function diffFields<T extends object>(
  before: T,
  after: T,
  fields: readonly (keyof T & string)[] = Object.keys(before) as (keyof T & string)[],
): FieldChange[] {
  const changes: FieldChange[] = []
  for (const field of fields) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
      changes.push({ field, before: before[field] ?? null, after: after[field] ?? null })
    }
  }
  return changes
}

/** Кто и в каком проекте меняет. */
export interface ChangeAuthor {
  db: Kysely<Database>
  projectId: string
  /** `user.id`; null — ключ API, источник регистраций или система. */
  actorId: string | null
  /** Автор — ключ API (тикет crm-api/01); тогда `actorId` — null. */
  actorApiKeyId?: string | null
  /**
   * Автор — источник регистраций (тикет crm-intake/03): изменения приёма регистраций; тогда
   * `actorId` и `actorApiKeyId` — null.
   */
  actorIntakeSourceId?: string | null
}

/** Автор запроса; адрес клиента — для журнала (audit/record.ts). */
export type RequestAuthor = ChangeAuthor & { ip?: string | null }

/** Кто меняет в этом запросе: пользователь или ключ API. */
export const authorOf = (c: { var: ProjectEnv['Variables'] }): RequestAuthor => ({
  db: c.var.db,
  projectId: c.var.projectId,
  ...requestAuthor(c.var.actor),
  ip: c.var.clientIp,
})

/**
 * Автор — ключ API: созданное им в справочнике отмечает строка CREATED_FIELD, а за ней —
 * заполненные начальные значения `initial`.
 */
export function createdByKey(author: ChangeAuthor, initial: object = {}): FieldChange[] {
  if (!author.actorApiKeyId) return []
  return [
    { field: CREATED_FIELD, before: false, after: true },
    ...Object.entries(initial).flatMap(([field, after]) =>
      after === null ? [] : [{ field, before: null, after }],
    ),
  ]
}

/** Строка change_log изменения `change` записи `entity`. */
function changeRow(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  change: FieldChange,
) {
  return {
    project_id: author.projectId,
    actor_id: author.actorId,
    actor_api_key_id: author.actorApiKeyId ?? null,
    actor_intake_source_id: author.actorIntakeSourceId ?? null,
    entity_type: entity.type,
    entity_id: entity.id,
    field: change.field,
    before: JSON.stringify(change.before ?? null),
    after: JSON.stringify(change.after ?? null),
    phone_labels: change.phoneLabels ? JSON.stringify(change.phoneLabels) : null,
    amount_entered: change.amountEntered ?? null,
  }
}

/**
 * Пишет изменения записи `entity` одной вставкой. `db` — транзакция проекта (withProject):
 * row-level security пропустит строки только с `projectId` текущего проекта. По этим же изменениям
 * перед фиксацией пишутся события `<запись>.updated`, `.trashed` и `.restored`
 * (events/record-events.ts) — отдельно их никто не зовёт.
 */
export async function recordChanges(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  changes: readonly FieldChange[],
): Promise<void> {
  if (changes.length === 0) return
  // Строки одной вставки живут и откатываются вместе: id одной из них хватает.
  const { id: logId } = await author.db
    .insertInto('change_log')
    .values(changes.map((change) => changeRow(author, entity, change)))
    .returning('id')
    .executeTakeFirstOrThrow()
  collectChanges(author, entity, changes, logId)
}

/** Сколько строк истории пишет один запрос recordChangeOfEach. */
const CHANGE_ROWS = 500

/**
 * Одно и то же изменение `change` каждой записи `ids` вида `type` — пачками: связанных записей
 * бывают тысячи. В остальном — как recordChanges на каждую.
 */
export async function recordChangeOfEach(
  author: ChangeAuthor,
  type: ChangeLogEntity,
  ids: readonly string[],
  change: FieldChange,
): Promise<void> {
  for (let from = 0; from < ids.length; from += CHANGE_ROWS) {
    const part = ids.slice(from, from + CHANGE_ROWS)
    const rows = await author.db
      .insertInto('change_log')
      .values(part.map((id) => changeRow(author, { type, id }, change)))
      .returning(['id', 'entity_id'])
      .execute()
    for (const row of rows) collectChanges(author, { type, id: row.entity_id }, [change], row.id)
  }
}

/**
 * Окончательно удаляет запись из корзины вместе с её историей (в «было → стало» лежат
 * персональные данные) — функцией базы purge_from_trash: у роли приложения нет права DELETE на
 * эти таблицы. Запись не в корзине текущего проекта — ошибка базы (SQLSTATE CL001). Тут же —
 * её строки pipedrive_unmapped (значения Pipedrive без места в CRM, тикет
 * crm-pipedrive-sync/28) и слитых в неё записей: они стираются вместе с ней, а метки и мессенджеры
 * слитого контакта — личные данные (тикет crm-deals/23). `chain` — запись и все слитые в неё
 * (contactChains, mergedDealIds), прочитанные до вызова. У сделки закрывается и проблема о созданном
 * в CRM, что осталось у неё после переезда (pipedrive-sync/left-records.ts).
 */
export async function purgeFromTrash(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  chain: readonly string[] = [entity.id],
): Promise<void> {
  await sql`select purge_from_trash(${entity.type}, ${entity.id}::uuid)`.execute(author.db)
  await purgeRecordUnmapped(author.db, entity.type, chain)
  if (entity.type === 'deal') await resolveLeft(author.db, chain)
}
