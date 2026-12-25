import type { Database } from '@alpi/db'
import {
  CLOSED_TRANSFER_KINDS,
  type ClosedTransferKind,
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
import { dealColumns, dealInClosedPipeline, dealInScope, personInScope } from '../deals/scope.ts'
import { closedDeal, handOverDeal, openDeal } from '../deals/transfer.ts'
import type { Viewer } from '../roles/scope.ts'
import { reassign } from '../tasks/deal-transfer.ts'
import { taskReadPredicate, taskWritePredicate } from '../tasks/scope.ts'
import { isUserId, lockActiveMember } from './active-member.ts'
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
// - Закрытые сделки и выполненные задачи передаются, только если их назвали отдельно (`closedKinds`,
//   тикет crm-build/36): теми же людям и по тем же правилам; меняется один ответственный. Прежнее
//   «остаются за участником: это история» отменено 2026-12-25. Записи в корзине остаются.
// - Сначала раздаётся открытое, потом закрытое: открытые записи достаются тем же людям, что и без
//   закрытых. Исключение — открытая задача закрытой сделки: она идёт за сделкой.
// - Со сделкой, открытой или закрытой, уходят её открытые задачи. Выполненная задача — своя запись
//   выбора, но достаётся тому же, кому её сделка.
// - Права: «користувачі та ролі: змінювати» и право изменять записи вида; у сделок вдобавок
//   «передача сделок», а получатели — в охвате изменения. Запись вне охвата не выбирается; сделка в
//   воронке, закрытой роли, — тоже (тикет crm-build/33): она и её задачи остаются за участником, и ни
//   числа, ни ход передачи о них не говорят. Выполненные задачи любой сделки такой воронки — тоже.

/** Код действия в реестре массовых операций. */
export const MEMBER_TRANSFER_ACTION = 'members.transfer'

/** Больше получателей за одну передачу не бывает (защита от огромного тела запроса). */
const MAX_RECIPIENTS = 100

/** Вид передачи → таблица; она же — вид записи в истории. */
const TABLES = {
  deals: 'deal',
  tasks: 'task',
  contacts: 'contact',
  organizations: 'organization',
} as const satisfies Record<TransferKind, string>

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

/** Закрытые сделки и выполненные задачи: передаются по `closedKinds`. */
const HELD_CLOSED: Record<ClosedTransferKind, RawBuilder<SqlBool>> = {
  deals: closedDeal('deal'),
  tasks: sql<SqlBool>`task.done_at is not null and task.deleted_at is null`,
}

/** Условие вида: открытые записи или закрытые; null — закрытых у вида не бывает. */
function heldOf(kind: TransferKind, closed: boolean): RawBuilder<SqlBool> | null {
  if (!closed) return HELD[kind]
  const closable = CLOSED_TRANSFER_KINDS.find((k) => k === kind)
  return closable ? HELD_CLOSED[closable] : null
}

/**
 * Сколько записей каждого вида за участниками проекта (или за одним — `userId`): функция «id
 * участника → числа». Только то, что `actor` видит в списках: вида без права «смотреть» в числах
 * нет, записи вне охвата чтения не считаются. `closed` — закрытые сделки и выполненные задачи вместо
 * открытых записей.
 */
export async function memberRecords(
  db: Kysely<Database>,
  actor: Actor,
  { userId, closed = false }: { userId?: string; closed?: boolean } = {},
): Promise<(memberId: string) => MemberRecords> {
  const kinds = TRANSFER_KINDS.filter(
    (kind) => heldOf(kind, closed) && can(actor.permissions, kind, 'view'),
  )
  const none: MemberRecords = Object.fromEntries(kinds.map((kind) => [kind, 0]))
  const found = new Map<string, MemberRecords>()
  for (const kind of kinds) {
    const owner = sql.ref(`${TABLES[kind]}.owner_id`)
    const { rows } = await sql<{ owner_id: string; count: number }>`
      select ${owner} as owner_id, count(*)::int as count from ${sql.table(TABLES[kind])}
      where ${userId === undefined ? sql`${owner} is not null` : sql`${owner} = ${userId}`}
        and ${heldOf(kind, closed)} and ${accessible(kind, actor, 'read')}
      group by 1
    `.execute(db)
    for (const row of rows) {
      found.set(row.owner_id, { ...(found.get(row.owner_id) ?? none), [kind]: row.count })
    }
  }
  return (memberId) => found.get(memberId) ?? none
}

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
  /** Виды, у которых уходит и закрытое: сделки и задачи (тикет crm-build/36). */
  closedKinds: ClosedTransferKind[]
  toUserIds: string[]
}

/** Параметры из запроса; строка — какое поле не годится. */
export function readMemberTransfer(
  params: Record<string, unknown>,
): MemberTransferParams | 'fromUserId' | 'kinds' | 'closedKinds' | 'toUserIds' {
  // Поля `closedKinds` нет и у операций, запущенных до него.
  const { fromUserId, kinds, closedKinds = [], toUserIds } = params
  if (!isUserId(fromUserId)) return 'fromUserId'
  if (!Array.isArray(kinds)) return 'kinds'
  if (!kinds.every((kind) => TRANSFER_KINDS.includes(kind))) return 'kinds'
  if (!Array.isArray(closedKinds)) return 'closedKinds'
  if (!closedKinds.every((kind) => CLOSED_TRANSFER_KINDS.includes(kind))) return 'closedKinds'
  if (kinds.length + closedKinds.length === 0) return 'kinds'
  if (!Array.isArray(toUserIds) || toUserIds.length > MAX_RECIPIENTS) return 'toUserIds'
  if (!toUserIds.every(isUserId) || toUserIds.includes(fromUserId)) return 'toUserIds'
  // У задачи ответственный обязателен.
  if (toUserIds.length === 0 && [...kinds, ...closedKinds].includes('tasks')) return 'toUserIds'
  return {
    fromUserId,
    kinds: TRANSFER_KINDS.filter((kind) => kinds.includes(kind)),
    closedKinds: CLOSED_TRANSFER_KINDS.filter((kind) => closedKinds.includes(kind)),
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
    toUserIds.every((id) => personInScope(id, scope, viewer))
  )
}

/**
 * Записи вида в охвате чтения или изменения `actor`; само право на вид проверяет вызывающий.
 * Выполненной задачи сделки из воронки, закрытой роли, здесь нет: она остаётся вместе со сделкой.
 */
function accessible(
  kind: TransferKind,
  { permissions, viewer }: Actor,
  access: 'read' | 'write',
): Expression<SqlBool> {
  const { scopes } = permissions
  switch (kind) {
    case 'deals':
      return dealInScope(dealColumns(), scopes.deals[access], viewer)
    case 'tasks':
      return sql<SqlBool>`(
        ${(access === 'read' ? taskReadPredicate : taskWritePredicate)({ permissions, viewer })}
        and (task.done_at is null
          or not ${dealInClosedPipeline(sql.ref('task.deal_id'), viewer.pipelines)}))`
    case 'contacts':
      return contactScopePredicate(
        expressionBuilder<Database, 'contact'>(),
        scopes.contacts[access],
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

/** Какие записи вида берёт передача: открытые, закрытые или те и другие. */
const whichOf = ({ kinds, closedKinds }: MemberTransferParams, kind: TransferKind) => ({
  open: kinds.includes(kind),
  closed: closedKinds.some((k) => k === kind),
})

/**
 * Условие «запись вида берёт передача» — для открытых или для закрытых; null — их не выбрали или
 * права на вид нет.
 */
function taken(
  params: MemberTransferParams,
  kind: TransferKind,
  closed: boolean,
  actor: Actor,
): RawBuilder<SqlBool> | null {
  const which = whichOf(params, kind)
  if (!(closed ? which.closed : which.open)) return null
  return mayTransfer(actor, kind, params.toUserIds) ? heldOf(kind, closed) : null
}

/** Открытая задача закрытой сделки, которая тоже передаётся: уйдёт вместе с ней (handOverDeal). */
function goesWithClosedDeal(params: MemberTransferParams, actor: Actor): RawBuilder<SqlBool> {
  const deals = taken(params, 'deals', true, actor)
  if (!deals) return sql<SqlBool>`false`
  const scope = actor.permissions.scopes.deals.write
  return sql<SqlBool>`(task.done_at is null and exists (
    select 1 from deal d
    where d.id = task.deal_id and d.owner_id = task.owner_id and ${closedDeal('d')}
      and ${dealInScope(dealColumns('d'), scope, actor.viewer)}))`
}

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
    const params = paramsOf(ctx)
    const { fromUserId, toUserIds } = params
    const actor = actorOf(ctx)
    const keys: string[] = []
    let dealt = 0
    /** Кому досталась сделка: номер получателя. */
    const ofDeal = new Map<string, number>()
    /** Запись, которую закрыли между двумя запросами, второй раз не берём. */
    const seen = new Set<string>()
    // Открытое всех видов, потом закрытое: чья будет открытая запись, от закрытых не зависит.
    for (const closed of [false, true]) {
      for (const kind of TRANSFER_KINDS) {
        const condition = taken(params, kind, closed, actor)
        if (!condition) continue
        const table = TABLES[kind]
        const task = kind === 'tasks'
        const { rows } = await sql<{ id: string; deal_id: string | null; with_deal: boolean }>`
          select id, ${task ? sql.ref('task.deal_id') : sql`null::uuid`} as deal_id,
            ${task ? goesWithClosedDeal(params, actor) : sql`false`} as with_deal
          from ${sql.table(table)}
          where ${sql.ref(`${table}.owner_id`)} = ${fromUserId} and ${condition}
            and ${accessible(kind, actor, 'write')}
          order by id
        `.execute(trx)
        for (const { id, deal_id: dealId, with_deal: withDeal } of rows) {
          if (withDeal) {
            // Своей строки у неё нет, но место в круге занято: иначе остальные открытые записи
            // сдвинулись бы к другим людям.
            dealt++
            continue
          }
          if (seen.has(id)) continue
          seen.add(id)
          if (toUserIds.length === 0) {
            keys.push(`${table}:${id}`)
            continue
          }
          // Счёт общий на все виды: поровну и внутри вида, и всего. Мимо него — только выполненная
          // задача переданной сделки: она идёт за сделкой.
          const index = ofDeal.get(dealId ?? '') ?? dealt++ % toUserIds.length
          if (kind === 'deals') ofDeal.set(id, index)
          keys.push(`${table}:${id}:${index}`)
        }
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
        where id = any(${ids}::uuid[]) and ${accessible(kind, actor, 'write')}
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
    const params = paramsOf(ctx)
    const { fromUserId, toUserIds } = params
    const { kind, id, toUserId } = parseEntry(key, toUserIds)
    if (toUserId !== null && !(await lockActiveMember(trx, toUserId))) {
      throw new BulkRecordError('OWNER_NOT_MEMBER', 'получатель не участник проекта')
    }
    const change = [trx, id, fromUserId, toUserId, ctx.initiatorId] as const
    if (kind === 'deals') await handOverDeal(...change, whichOf(params, kind))
    else if (kind === 'tasks') await handOverTask(...change, whichOf(params, kind))
    else await changeOwner(trx, TABLES[kind], id, fromUserId, toUserId, ctx.initiatorId)
  },
}

// Пока операция шла, запись закрыли, открыли снова, удалили или отдали другому — у участника её больше
// нет: делать нечего, чужую передачу не перебиваем. Строки порции уже под блокировкой (inScope).

async function handOverTask(
  trx: Transaction<Database>,
  id: string,
  fromUserId: string,
  toUserId: string | null,
  initiatorId: string,
  which: { open: boolean; closed: boolean },
): Promise<void> {
  if (toUserId === null) throw new Error('передача записей участника: задача без ответственного')
  const task = await trx
    .selectFrom('task')
    .select(['project_id', 'id', 'deal_id', 'owner_id', 'done_at'])
    .where('id', '=', id)
    .where('owner_id', '=', fromUserId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!task || !(task.done_at === null ? which.open : which.closed)) return
  await reassign({ db: trx, projectId: task.project_id, actorId: initiatorId }, [task], toUserId)
}

/**
 * Новый владелец контакта или организации: запись и история; событие — `.updated` с полем ownerId —
 * выводится из истории (events/record-events.ts).
 */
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
