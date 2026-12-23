import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, refuse } from '../contacts/http.ts'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'
import { BUSY_ATTEMPTS, retryBusy } from './busy-retry.ts'

// Повтор изменения, которому помешала одновременная транзакция (тикет crm-build/27), на настоящем
// PostgreSQL. Помеху изображает ошибка базы с тем же SQLSTATE: транзакция после неё — как после
// настоящей. Две сцепившиеся транзакции — в tasks/bulk.test.ts и deals/transfer-tasks.test.ts.

/** Предел, до которого попытки не доходят: их число не зависит от скорости компьютера. */
const UNHURRIED_MS = 60_000

describe('retryBusy', () => {
  let h: ApiHarness
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_busy_retry')
    const admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Повтор')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  beforeEach(async () => {
    await h.owner.deleteFrom('task_type').where('name', 'like', 'Спроба%').execute()
  })

  /** Ошибка базы с этим SQLSTATE: транзакция до отката к точке сохранения не работает. */
  const fail = (db: Kysely<Database>, state: string) =>
    sql`do ${sql.raw(`$$ begin raise exception 'помеха' using errcode = '${state}'; end $$`)}`.execute(
      db,
    )

  const write = (db: Kysely<Database>, attempt: number) =>
    db
      .insertInto('task_type')
      .values({ project_id: project, name: `Спроба ${attempt}`, icon: 'call', sort: 100 })
      .execute()

  const written = async () =>
    (
      await h.owner
        .selectFrom('task_type')
        .select('name')
        .where('name', 'like', 'Спроба%')
        .execute()
    ).map((row) => row.name)

  it.each(['40P01', '40001'])(
    '%s на всех попытках, кроме последней: успех, записана только она',
    async (state) => {
      let attempts = 0
      const outcome = await withProject(h.appDb, project, (trx) =>
        retryBusy(
          trx,
          async () => {
            await write(trx, ++attempts)
            if (attempts < BUSY_ATTEMPTS) await fail(trx, state)
            return ok(attempts)
          },
          UNHURRIED_MS,
        ),
      )
      expect(outcome).toEqual({ ok: true, value: BUSY_ATTEMPTS })
      expect(await written()).toEqual([`Спроба ${BUSY_ATTEMPTS}`])
    },
  )

  it('помеха на каждой попытке: 503 RECORDS_BUSY, не записано ничего, транзакция работает дальше', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let attempts = 0
      const outcome = await withProject(h.appDb, project, async (trx) => {
        const refused = await retryBusy(
          trx,
          async () => {
            await write(trx, ++attempts)
            await fail(trx, '40P01')
            return ok(null)
          },
          UNHURRIED_MS,
        )
        expect(await trx.selectFrom('task_type').select('id').limit(1).execute()).toHaveLength(1)
        return refused
      })
      expect(outcome).toEqual({ ok: false, status: 503, code: 'RECORDS_BUSY' })
      expect(attempts).toBe(BUSY_ATTEMPTS)
      expect(await written()).toEqual([])
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  // Часы подставные: каждая попытка «идёт» секунду, как у настоящей взаимной блокировки.
  it('рабочий предел: новые попытки не начинаются позже 2 с после первой помехи — всего три', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      let attempts = 0
      const outcome = await withProject(h.appDb, project, (trx) =>
        retryBusy(trx, async () => {
          attempts++
          clock += 1000
          await fail(trx, '40P01')
          return ok(null)
        }),
      )
      expect(outcome).toMatchObject({ code: 'RECORDS_BUSY' })
      expect(attempts).toBe(3)
    } finally {
      now.mockRestore()
      warn.mockRestore()
    }
  })

  it('отказ самого изменения и другая ошибка базы — без повтора', async () => {
    let attempts = 0
    const refused = await withProject(h.appDb, project, (trx) =>
      retryBusy(trx, async () => {
        attempts++
        return refuse(422, 'OWNER_NOT_MEMBER')
      }),
    )
    expect(refused).toEqual({ ok: false, status: 422, code: 'OWNER_NOT_MEMBER' })
    await expect(
      withProject(h.appDb, project, (trx) =>
        retryBusy(trx, async () => {
          attempts++
          await fail(trx, '23514')
          return ok(null)
        }),
      ),
    ).rejects.toMatchObject({ code: '23514' })
    expect(attempts).toBe(2)
  })
})
