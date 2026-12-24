import type { Database } from '@alpi/db'
import {
  can,
  hasStandalone,
  type MemberRecords,
  type RolePermissions,
  TRANSFER_KINDS,
  type TransferKind,
} from '@alpi/shared'
import {
  type Expression,
  expressionBuilder,
  type Kysely,
  type RawBuilder,
  type SqlBool,
  sql,
  type Transaction,
} from 'kysely'
import { type BulkAction, type BulkContext, BulkRecordError } from '../bulk/registry.ts'
import { type ChangeAuthor, recordChanges } from '../change-log/record.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealInScope, ownerAllowed } from '../deals/scope.ts'
import { handOverDeal } from '../deals/transfer.ts'
import type { Viewer } from '../roles/scope.ts'
import { reassign } from '../tasks/deal-transfer.ts'
import { taskWritePredicate } from '../tasks/scope.ts'
import { lockActiveMember } from './active-member.ts'
import type { MemberContext } from './service.ts'

// Записи, которые числятся за участником, и их передача другим (тикет crm-build/28; решение
// владельца 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, пункт 25). Участника отключают сразу, а
// записи передают до или после: открытые сделки вместе с их задачами, открытые задачи не по этим
// сделкам, контакты и организации, где он владелец.
//
// - Передача — массовая операция (bulk/runner.ts): порции, ход, повтор после обрыва, журнал ошибок
//   и права инициатора заново на каждой порции — его. Одна операция на все выбранные виды: одна
//   строка в истории и одна отмена (history/bulk-undo/).
// - Нескольким — поровну по кругу. Кому достанется запись, решается один раз, при выборе, и лежит в
//   самом выборе (`contact:<id>:<номер получателя>`): повтор порции отдаст её тому же.
// - Без ответственного остаются сделки, контакты и организации; у задачи он обязателен.
// - Закрытые сделки, выполненные задачи и записи в корзине остаются за участником: это история.
// - Права: «користувачі та ролі: змінювати» и право изменять записи вида; у сделок вдобавок
//   «передача сделок», а получатели — в охвате изменения. Запись вне охвата не выбирается.

/** Код действия в реестре массовых операций. */
export const MEMBER_TRANSFER_ACTION = 'members.transfer'

/** Больше получателей за одну передачу не бывает (защита от огромного тела запроса). */
const MAX_RECIPIENTS = 100
const MAX_USER_ID = 100

/** Вид передачи → таблица; она же — вид записи в истории. */
const TABLES = {
  deals: 'deal',
  tasks: 'task',
  contacts: 'contact',
  organizations: 'organization',
} as const satisfies Record<TransferKind, string>

/** Открытая сделка `alias`: архив — отметка, а не статус; корзина и слитые — нет. */
const openDeal = (alias: 'deal' | 'd'): RawBuilder<SqlBool> =>
  sql.raw(
    `${alias}.status = 'open' and ${alias}.deleted_at is null and ${alias}.merged_into_id is null`,
  )

/** Какие строки таблицы числятся за своим ответственным и ждут передачи. */
const HELD: Record<TransferKind, RawBuilder<SqlBool>> = {
  deals: openDeal('deal'),
  // Задача открытой сделки того же ответственного уходит вместе со сделкой и отдельно не считается.
  tasks: sql<SqlBool>`task.done_at is null and task.deleted_at is null and not exists (
    select 1 from deal d
    where d.id = task.deal_id and d.owner_id = task.owner_id and ${openDeal('d')})`,
  contacts: sql<SqlBool>`contact.deleted_at is null and contact.merged_into_id is null`,
  organizations: sql<SqlBool>`organization.deleted_at is null`,
}

/**
 * Сколько записей каждого вида за участниками проекта (или за одним — `userId`): id участника →
 * числа; за кем ничего нет, в ответе нет. Считаются все записи, а не только видимые смотрящему: это
 * число про участника.
 */
export async function memberRecords(
  db: Kysely<Database>,
  userId?: string,
): Promise<Map<string, MemberRecords>> {
  const found = new Map<string, MemberRecords>()
  for (const kind of TRANSFER_KINDS) {
    const owner = sql.ref(`${TABLES[kind]}.owner_id`)
    const { rows } = await sql<{ owner_id: string; count: number }>`
      select ${owner} as owner_id, count(*)::int as count from ${sql.table(TABLES[kind])}
      where ${userId === undefined ? sql`${owner} is not null` : sql`${owner} = ${userId}`}
        and ${HELD[kind]}
      group by 1
    `.execute(db)
    for (const row of rows) {
      const records = found.get(row.owner_id) ?? NO_RECORDS
      found.set(row.owner_id, { ...records, [kind]: row.count })
    }
  }
  return found
}

/** За участником ничего не числится. */
export const NO_RECORDS: MemberRecords = { deals: 0, tasks: 0, contacts: 0, organizations: 0 }

/**
 * Идущие передачи: id участника → id операции. Свои; администратору — все: ход чужой операции
 * остальным не показывают (bulk/routes.ts).
 */
export async function runningTransfers({
  db,
  actor,
}: Pick<MemberContext, 'db' | 'actor'>): Promise<Map<string, string>> {
  const { rows } = await sql<{ id: string; from_user_id: string }>`
    select id, params ->> 'fromUserId' as from_user_id from bulk_job
    where action = ${MEMBER_TRANSFER_ACTION} and status in ('queued', 'running')
      ${actor.isAdmin ? sql`` : sql`and initiator_id = ${actor.userId}`}
    order by created_at
  `.execute(db)
  return new Map(rows.map((row) => [row.from_user_id, row.id]))
}

/** Параметры операции: чьи записи, каких видов и кому; пустой `toUserIds` — без ответственного. */
export interface MemberTransferParams {
  fromUserId: string
  kinds: TransferKind[]
  toUserIds: string[]
}

const isUserId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_USER_ID

/** Параметры из запроса; строка — какое поле не годится. */
export function readMemberTransfer(
  params: Record<string, unknown>,
): MemberTransferParams | 'fromUserId' | 'kinds' | 'toUserIds' {
  const { fromUserId, kinds, toUserIds } = params
  if (!isUserId(fromUserId)) return 'fromUserId'
  if (!Array.isArray(kinds) || kinds.length === 0) return 'kinds'
  if (!kinds.every((kind) => TRANSFER_KINDS.includes(kind))) return 'kinds'
  if (!Array.isArray(toUserIds) || toUserIds.length > MAX_RECIPIENTS) return 'toUserIds'
  if (!toUserIds.every(isUserId) || toUserIds.includes(fromUserId)) return 'toUserIds'
  // У задачи ответственный обязателен.
  if (toUserIds.length === 0 && kinds.includes('tasks')) return 'toUserIds'
  return {
    fromUserId,
    kinds: TRANSFER_KINDS.filter((kind) => kinds.includes(kind)),
    toUserIds: [...new Set(toUserIds)],
  }
}

/** Чьи права: роль и команда. */
interface Actor {
  permissions: RolePermissions
  viewer: Viewer
}

/**
 * Вправе ли `actor` передавать записи вида `kind` получателям `toUserIds`. Получатель сделки — в
 * охвате изменения сделок: с охватом «команда» её отдают только своей команде.
 */
export function mayTransfer(
  { permissions, viewer }: Actor,
  kind: TransferKind,
  toUserIds: readonly string[],
): boolean {
  if (!can(permissions, kind, 'edit')) return false
  if (kind !== 'deals') return true
  const scope = permissions.scopes.deals.write
  return (
    hasStandalone(permissions, 'transfer_deals') &&
    toUserIds.every((id) => ownerAllowed(id, scope, viewer))
  )
}

/** Записи вида, которые `actor` вправе менять. */
function writable(kind: TransferKind, { permissions, viewer }: Actor): Expression<SqlBool> {
  const { scopes } = permissions
  switch (kind) {
    case 'deals':
      return dealInScope(sql.ref('deal.owner_id'), scopes.deals.write, viewer)
    case 'tasks':
      return taskWritePredicate({ permissions, viewer })
    case 'contacts':
      return contactScopePredicate(
        expressionBuilder<Database, 'contact'>(),
        scopes.contacts.write,
        viewer,
      )
    // У организаций нет охвата: право части системы на все.
    case 'organizations':
      return sql<SqlBool>`true`
  }
}

function paramsOf(ctx: BulkContext): MemberTransferParams {
  const read = readMemberTransfer(ctx.params)
  // Параметры проверены при запуске; сюда неверные попадают, только если bulk_job меняли в обход API.
  if (typeof read === 'string') throw new Error(`передача записей участника: неверно «${read}»`)
  return read
}

const actorOf = (ctx: BulkContext): Actor => ({
  permissions: ctx.access.permissions,
  viewer: ctx.viewer,
})

/** Запись выбора: `<вид записи>:<id>` и, если получатели есть, `:<номер получателя>`. */
interface Entry {
  kind: TransferKind
  id: string
  toUserId: string | null
}

function parseEntry(key: string, toUserIds: readonly string[]): Entry {
  const [table, id, index] = key.split(':')
  const kind = TRANSFER_KINDS.find((k) => TABLES[k] === table)
  const toUserId = toUserIds.length === 0 ? null : toUserIds[Number(index)]
  if (!kind || !id || toUserId === undefined) {
    throw new Error(`передача записей участника: неверная запись выбора ${key}`)
  }
  return { kind, id, toUserId }
}

export const transferMemberRecords: BulkAction = {
  // Запускает только маршрут передачи (transfer.ts): он проверяет участника и получателей.
  internal: true,
  authorize: (permissions) => can(permissions, 'users_roles', 'edit'),

  async select(trx, _filter, ctx) {
    const { fromUserId, kinds, toUserIds } = paramsOf(ctx)
    const actor = actorOf(ctx)
    const keys: string[] = []
    for (const kind of kinds.filter((k) => mayTransfer(actor, k, toUserIds))) {
      const table = TABLES[kind]
      const { rows } = await sql<{ id: string }>`
        select id from ${sql.table(table)}
        where ${sql.ref(`${table}.owner_id`)} = ${fromUserId} and ${HELD[kind]}
          and ${writable(kind, actor)}
        order by id
      `.execute(trx)
      for (const { id } of rows) {
        // Счёт общий на все виды: поровну и внутри вида, и всего.
        const recipient = toUserIds.length === 0 ? '' : `:${keys.length % toUserIds.length}`
        keys.push(`${table}:${id}${recipient}`)
      }
    }
    return keys
  },

  /**
   * Всё, что поменяет порция, — под блокировкой до первой записи. Порядок общий с отменой
   * (history/undo/locks.ts): организации, контакты, сделки, участники, задачи; строки — по id.
   */
  async inScope(trx, keys, ctx) {
    const { toUserIds } = paramsOf(ctx)
    const actor = actorOf(ctx)
    const entries = keys.map((key) => ({ key, ...parseEntry(key, toUserIds) }))
    const lock = async (kind: TransferKind): Promise<string[]> => {
      const ids = entries.filter((entry) => entry.kind === kind).map((entry) => entry.id)
      // Роль инициатора могли сменить, пока операция шла.
      if (ids.length === 0 || !mayTransfer(actor, kind, toUserIds)) return []
      const { rows } = await sql<{ id: string }>`
        select id from ${sql.table(TABLES[kind])}
        where id = any(${ids}::uuid[]) and ${writable(kind, actor)}
        order by id
        ${sql.raw(kind === 'organizations' ? 'for no key update' : 'for update')}
      `.execute(trx)
      return rows.map((row) => row.id)
    }
    const allowed = [...(await lock('organizations')), ...(await lock('contacts'))]
    const deals = await lock('deals')
    allowed.push(...deals)
    for (const id of [...toUserIds].sort()) await lockActiveMember(trx, id)
    const tasks = entries.filter((entry) => entry.kind === 'tasks').map((entry) => entry.id)
    if (toUserIds.length > 0) {
      // Задачи сделок порции и отдельные задачи порции — одним запросом, чтобы порядок был общий.
      await sql`
        select id from task
        where deleted_at is null
          and (deal_id = any(${deals}::uuid[]) or id = any(${tasks}::uuid[]))
        order by id for update
      `.execute(trx)
    }
    allowed.push(...(await lock('tasks')))
    const found = new Set(allowed)
    return new Set(entries.filter((entry) => found.has(entry.id)).map((entry) => entry.key))
  },

  async apply(trx, key, ctx) {
    const { fromUserId, toUserIds } = paramsOf(ctx)
    const { kind, id, toUserId } = parseEntry(key, toUserIds)
    if (toUserId !== null && !(await lockActiveMember(trx, toUserId))) {
      throw new BulkRecordError('OWNER_NOT_MEMBER', 'получатель не участник проекта')
    }
    if (kind === 'deals') await handOverDeal(trx, id, fromUserId, toUserId, ctx.initiatorId)
    else if (kind === 'tasks') await handOverTask(trx, id, fromUserId, toUserId, ctx.initiatorId)
    else await changeOwner(trx, TABLES[kind], id, fromUserId, toUserId, ctx.initiatorId)
  },
}

// Пока операция шла, запись закрыли, удалили или отдали другому — у участника её больше нет: делать
// нечего, чужую передачу не перебиваем. Строки порции уже под блокировкой (inScope).

async function handOverTask(
  trx: Transaction<Database>,
  id: string,
  fromUserId: string,
  toUserId: string | null,
  initiatorId: string,
): Promise<void> {
  if (toUserId === null) throw new Error('передача записей участника: задача без ответственного')
  const task = await trx
    .selectFrom('task')
    .select(['project_id', 'id', 'deal_id', 'owner_id'])
    .where('id', '=', id)
    .where('owner_id', '=', fromUserId)
    .where('done_at', 'is', null)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!task) return
  await reassign({ db: trx, projectId: task.project_id, actorId: initiatorId }, [task], toUserId)
}

/** Новый владелец контакта или организации: запись и история; событий у этой смены нет. */
async function changeOwner(
  trx: Transaction<Database>,
  table: 'contact' | 'organization',
  id: string,
  fromUserId: string,
  toUserId: string | null,
  initiatorId: string,
): Promise<void> {
  const { rows } = await sql<{ project_id: string }>`
    update ${sql.table(table)} set owner_id = ${toUserId}, updated_at = now()
    where id = ${id} and owner_id = ${fromUserId}
      and ${HELD[table === 'contact' ? 'contacts' : 'organizations']}
    returning project_id
  `.execute(trx)
  const [row] = rows
  if (!row) return
  const author: ChangeAuthor = { db: trx, projectId: row.project_id, actorId: initiatorId }
  await recordChanges(author, { type: table, id }, [
    { field: 'ownerId', before: fromUserId, after: toUserId },
  ])
}
