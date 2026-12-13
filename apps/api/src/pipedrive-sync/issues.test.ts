import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { flushIssues, newIssues } from './issues.ts'
import { raiseIssue } from './links.ts'
import { type SyncDatabase, startSyncDatabase } from './test-db.ts'

// Проблемы прохода записи (тикет crm-pipedrive-sync/29): после транзакции записи сначала
// закрываются, потом открываются. Ролью приложения; данные выдуманные.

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
