import type { BulkJobProgress, TransferKind } from '@alpi/shared'
import { Hono } from 'hono'
import { recordInRequest } from '../audit/record.ts'
import { type BulkDeps, type BulkJobSummary, COLUMNS, summary } from '../bulk/routes.ts'
import { personInScope } from '../deals/scope.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { PROJECT_TEAMS, resolveViewer } from '../roles/scope.ts'
import type { MemberErrorCode } from './service.ts'
import {
  MEMBER_TRANSFER_ACTION,
  mayTransfer,
  memberRecords,
  readMemberTransfer,
} from './transfer-records.ts'

// Передача записей участника (тикет crm-build/28; прежде — только открытых сделок, crm-deals/09):
// `POST /v1/members/:userId/transfer` (снаружи — /api/v1/...), тело — MemberTransferRequest: какие
// виды записей и кому (одному, нескольким поровну или без ответственного). Участник может быть уже
// отключён. Закрытые сделки и выполненные задачи уходят, только если их назвал `closedKinds` (тикет
// crm-build/36). Право — «користувачі та ролі: змінювати», как у отключения, и право на записи каждого
// выбранного вида, открытые они или закрытые. Передачу выполняет массовая операция
// (transfer-records.ts): здесь — проверки, строка bulk_job, запись в журнал опасных действий и
// постановка в очередь, одной транзакцией.
//
// Отдельный маршрут, а не POST /v1/bulk-jobs: права другие, а получатель проверяется до запуска
// (422), а не только по записи в журнале ошибок.
//
// Журнал — то же событие bulk.started, что у любой массовой операции: фильтр журнала по нему
// находит все массовые изменения сразу. Чьи записи, какие и кому — в подробностях.

type Status = 400 | 403 | 404 | 422

export function memberTransferRoutes({ actions, enqueue }: BulkDeps) {
  return new Hono<PermissionsEnv>().post(
    '/:userId/transfer',
    requirePermission('users_roles', 'edit'),
    async (c) => {
      const fail = (status: Status, code: MemberErrorCode, details?: Record<string, unknown>) =>
        problem(c, status, code, { details })
      const { permissions } = c.var.access
      if (!actions.has(MEMBER_TRANSFER_ACTION)) {
        throw new Error('передача записей не зарегистрирована в реестре массовых операций')
      }

      const body = (await c.req.json().catch(() => null)) as unknown
      const input = typeof body === 'object' && body !== null ? body : {}
      const params = readMemberTransfer({ ...input, fromUserId: c.req.param('userId') })
      if (typeof params === 'string') return fail(400, 'INVALID_MEMBER', { path: params })
      const { fromUserId, kinds, closedKinds, toUserIds } = params

      const db = c.var.db
      // Участник текущего проекта, в том числе отключённый.
      const source = await db
        .selectFrom('project_member')
        .select('user_id')
        .where('user_id', '=', fromUserId)
        .executeTakeFirst()
      if (!source) return fail(404, 'MEMBER_NOT_FOUND')

      const viewer = await resolveViewer(
        db,
        c.var.session.user.id,
        PROJECT_TEAMS,
        permissions.pipelines,
      )
      const denied = [...kinds, ...closedKinds].find(
        (kind) =>
          !mayTransfer({ permissions, viewer }, kind, toUserIds) ||
          (kind === 'deals' && !personInScope(fromUserId, permissions.scopes.deals.write, viewer)),
      )
      if (denied) return fail(403, 'PERMISSION_DENIED', { kind: denied })
      if (toUserIds.length > 0) {
        const recipients = await db
          .selectFrom('project_member')
          .select('user_id')
          .where('user_id', 'in', toUserIds)
          .where('disabled_at', 'is', null)
          .execute()
        if (recipients.length < toUserIds.length) return fail(422, 'OWNER_NOT_MEMBER')
      }

      const numbers = async (of: readonly TransferKind[], closed: boolean) => {
        if (of.length === 0) return {}
        const counted = await memberRecords(
          db,
          { permissions, viewer },
          { userId: fromUserId, closed },
        )
        const records = counted(fromUserId)
        return Object.fromEntries(of.map((kind) => [kind, records[kind]]))
      }
      const row = await db
        .insertInto('bulk_job')
        .values({
          project_id: c.var.projectId,
          initiator_id: c.var.session.user.id,
          action: MEMBER_TRANSFER_ACTION,
          // Какие записи — по параметрам действия на момент старта.
          selection: JSON.stringify({ filter: {} }),
          params: JSON.stringify(params),
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow()
      await recordInRequest(c, {
        action: 'bulk.started',
        entity: { type: 'bulk_job', id: row.id },
        details: {
          action: MEMBER_TRANSFER_ACTION,
          selection: 'filter',
          fromUserId,
          toUserIds,
          records: await numbers(kinds, false),
          ...(closedKinds.length > 0 ? { closedRecords: await numbers(closedKinds, true) } : {}),
        },
      })
      // В той же транзакции: откатился запуск — задачи в очереди нет, и наоборот.
      await enqueue(db, { projectId: c.var.projectId, bulkJobId: row.id })
      const job: BulkJobSummary & BulkJobProgress = summary(row)
      return c.json<BulkJobSummary>(job, 202)
    },
  )
}
