import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { withSyncProject } from './context.ts'
import {
  flushIssues,
  newIssues,
  REJECTED_ISSUES,
  rejectedIssueCode,
  resolveRejected,
  withIssues,
  withRejectedIssue,
} from './issues.ts'
import { raiseIssue } from './links.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Проблемы прохода записи (тикет crm-pipedrive-sync/29): сначала закрываются, потом открываются —
// в транзакции записи (тикет 31). Ролью приложения; данные выдуманные.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_issues_test')
})

afterAll(async () => {
  await sync?.stop()
})

/** Проблемы по ключу — служебной ролью. */
async function issuesOf(pipedriveId: string) {
  return sync.owner
    .selectFrom('pipedrive_issue')
    .select(['code', 'blocking', 'resolved_at'])
    .where('pipedrive_id', '=', pipedriveId)
    .orderBy('first_seen_at')
    .execute()
}

describe('flushIssues', () => {
  it('ключ закрыт и открыт в одном проходе — проблема открыта: сначала закрыть, потом открыть', async () => {
    const { a } = sync.projects
    const key = { entity: 'deal', pipedriveId: '7001', projectId: a.id, code: 'PENDING_LINK' }
    await raiseIssue(sync.appDb, { ...key, blocking: true })
    const issues = newIssues()
    issues.resolve.push(key)
    issues.raise.push({ ...key, blocking: false })
    await flushIssues(sync.appDb, issues)
    const rows = await issuesOf('7001')
    expect(rows.map((r) => [r.code, r.blocking, r.resolved_at === null])).toEqual([
      ['PENDING_LINK', true, false],
      ['PENDING_LINK', false, true],
    ])
  })

  it('без проблем — ничего не пишется', async () => {
    await flushIssues(sync.appDb, newIssues())
    expect(await issuesOf('7002')).toEqual([])
  })
})

// Обрыв между записью и её проблемой оставил бы запись без следа о том, чего ей не хватает.
describe('withIssues — проблемы в транзакции записи', () => {
  it('транзакция не зафиксирована — прежняя проблема открыта, новой нет; зафиксирована — вместе с записью', async () => {
    const { a } = sync.projects
    const key = (code: string) => ({
      entity: 'deal',
      pipedriveId: '7003',
      projectId: a.id,
      code,
    })
    await raiseIssue(sync.appDb, { ...key('PENDING_LINK'), blocking: true })
    const write = (commit: boolean) =>
      withSyncProject(sync.appDb, a.id, async (trx) => {
        const issues = newIssues()
        await withIssues(trx, issues, async () => {
          issues.resolve.push(key('PENDING_LINK'))
          issues.raise.push({ ...key('PENDING_LABEL'), blocking: false })
        })
        if (!commit) throw new Error('обрыв')
      })
    const open = async () =>
      (await issuesOf('7003')).filter((r) => r.resolved_at === null).map((r) => r.code)
    await expect(write(false)).rejects.toThrow('обрыв')
    expect(await open()).toEqual(['PENDING_LINK'])
    await write(true)
    expect(await open()).toEqual(['PENDING_LABEL'])
  })
})

// Отказ триггера о данных записи (тикет 21, долг 1): DL001, DL002, DP001 видны администратору
// проблемой проекта, а не только в итоге загрузки.
describe('отказ триггера — проблема проекта', () => {
  /** Ошибка базы с SQLSTATE — как её отдаёт драйвер pg. */
  const dbError = (code: string) => Object.assign(new Error('отказ триггера'), { code })

  it('коды проблем: DL001, DL002, DP001; другой SQLSTATE и не ошибка базы — null', () => {
    expect(REJECTED_ISSUES).toEqual({
      DL001: 'STAGE_DELETED',
      DL002: 'LOST_REASON_ARCHIVED',
      DP001: 'PRODUCT_ARCHIVED',
    })
    expect(rejectedIssueCode(dbError('DP001'))).toBe('PRODUCT_ARCHIVED')
    expect(rejectedIssueCode(dbError('23505'))).toBeNull()
    expect(rejectedIssueCode(dbError('toString'))).toBeNull()
    expect(rejectedIssueCode(new Error('сеть'))).toBeNull()
  })

  it('отказ — блокирующая проблема в проекте записи, ошибка идёт дальше; удачная запись закрывает', async () => {
    const { a, b } = sync.projects
    const key = { entity: 'deal_product', pipedriveId: '7010', projectId: a.id }
    const failure = dbError('DP001')
    await expect(
      withRejectedIssue(sync.appDb, key, async () => {
        throw failure
      }),
    ).rejects.toBe(failure)
    const open = () =>
      sync.owner
        .selectFrom('pipedrive_issue')
        .select(['project_id', 'code', 'blocking'])
        .where('pipedrive_id', '=', '7010')
        .where('resolved_at', 'is', null)
        .execute()
    expect(await open()).toEqual([{ project_id: a.id, code: 'PRODUCT_ARCHIVED', blocking: true }])

    // Другая ошибка — проблемы нет.
    const other = dbError('40P01')
    await expect(
      withRejectedIssue(sync.appDb, { ...key, pipedriveId: '7011' }, async () => {
        throw other
      }),
    ).rejects.toBe(other)
    expect(await issuesOf('7011')).toEqual([])

    // Запись в другом проекте проблему проекта A не закрывает; в проекте A — закрывает.
    await withSyncProject(sync.appDb, b.id, (trx) =>
      resolveRejected(trx, b.id, 'deal_product', '7010'),
    )
    expect(await open()).toHaveLength(1)
    await withSyncProject(sync.appDb, a.id, (trx) =>
      resolveRejected(trx, a.id, 'deal_product', '7010'),
    )
    expect(await open()).toEqual([])
  })

  it('закрытие с версией не закрывает проблему более новой версии', async () => {
    const { a } = sync.projects
    const key = {
      entity: 'deal',
      pipedriveId: '7012',
      projectId: a.id,
      version: new Date('2025-05-01T00:00:00Z'),
    }
    await expect(
      withRejectedIssue(sync.appDb, key, async () => {
        throw dbError('DL002')
      }),
    ).rejects.toThrow('отказ триггера')
    await withSyncProject(sync.appDb, a.id, (trx) =>
      resolveRejected(trx, a.id, 'deal', '7012', new Date('2025-04-01T00:00:00Z')),
    )
    expect((await issuesOf('7012')).map((r) => [r.code, r.resolved_at === null])).toEqual([
      ['LOST_REASON_ARCHIVED', true],
    ])
    await withSyncProject(sync.appDb, a.id, (trx) =>
      resolveRejected(trx, a.id, 'deal', '7012', new Date('2025-05-01T00:00:00Z')),
    )
    expect((await issuesOf('7012'))[0]?.resolved_at).not.toBeNull()
  })
})
