import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  afterCommit,
  afterRollback,
  beforeCommit,
  createDb,
  type Database,
  withProject,
} from './index.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Действия вне базы после исхода транзакции проекта (тикет crm-build/28): удаление содержимого
// файла — только после фиксации, уборка лишнего — только после отката.

const PROJECT = '00000000-0000-4000-8000-000000000028'

describe('withProject: действия после транзакции', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    await sql`create table outcome_probe (id int primary key deferrable initially deferred)`.execute(
      db,
    )
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  const rows = async () =>
    (await sql<{ id: number }>`select id from outcome_probe order by id`.execute(db)).rows.map(
      (row) => row.id,
    )

  /** Записывает `ids` и называет выполненные действия; `fail` — ошибка внутри транзакции. */
  async function run(ids: number[], fail = false) {
    const done: string[] = []
    const result = withProject(db, PROJECT, async (trx) => {
      afterCommit(trx, async () => {
        done.push(`после фиксации: ${await rows()}`)
      })
      afterRollback(trx, async () => {
        done.push('после отката')
      })
      for (const id of ids) await sql`insert into outcome_probe values (${id})`.execute(trx)
      if (fail) throw new Error('обработчик упал')
      return 'готово'
    })
    return { done, result: await result.catch((error: Error) => error) }
  }

  it('фиксация — действия afterCommit, когда запись уже видна; откат — только afterRollback', async () => {
    expect(await run([1])).toEqual({ done: ['после фиксации: 1'], result: 'готово' })
    expect(await run([2], true)).toEqual({
      done: ['после отката'],
      result: new Error('обработчик упал'),
    })
    expect(await rows()).toEqual([1])
  })

  it('оборвалась сама фиксация — исход неизвестен, ничего не стирается', async () => {
    const { done, result } = await run([1])
    expect(result).toMatchObject({ code: '23505' })
    expect(done).toEqual([])
  })

  it('сбой действия — в журнал процесса: ответ прежний, остальные действия идут', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const done: string[] = []
      const result = await withProject(db, PROJECT, async (trx) => {
        afterCommit(trx, () => Promise.reject(new Error('хранилище не ответило')))
        afterCommit(trx, async () => {
          done.push('второе')
        })
        return 'готово'
      })
      expect({ result, done }).toEqual({ result: 'готово', done: ['второе'] })
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })

  it('не транзакция withProject — ошибка сразу, а не потерянное действие', () => {
    expect(() => afterCommit(db, async () => {})).toThrow('не транзакция withProject')
    expect(() => beforeCommit(db, async () => {})).toThrow('не транзакция withProject')
  })

  // Тикет crm-integrations-api/32: события об изменении пишутся последними, той же транзакцией.
  describe('beforeCommit: последнее в самой транзакции', () => {
    it('идёт после всего, что записала функция, по порядку, вместе с добавленным по ходу; запись фиксируется', async () => {
      const seen: string[] = []
      await withProject(db, PROJECT, async (trx) => {
        beforeCommit(trx, async () => {
          const { rows: inside } = await sql<{ id: number }>`
            select id from outcome_probe where id in (10, 11) order by id
          `.execute(trx)
          seen.push(`видит ${inside.map((row) => row.id)}`)
          beforeCommit(trx, async () => {
            await sql`insert into outcome_probe values (12)`.execute(trx)
            seen.push('добавленное')
          })
        })
        await sql`insert into outcome_probe values (10), (11)`.execute(trx)
        seen.push('функция')
      })
      expect(seen).toEqual(['функция', 'видит 10,11', 'добавленное'])
      expect(await rows()).toEqual(expect.arrayContaining([10, 11, 12]))
    })

    it('сбой действия откатывает транзакцию, и идёт afterRollback; функция упала — действие не идёт', async () => {
      const done: string[] = []
      const failing = withProject(db, PROJECT, async (trx) => {
        afterRollback(trx, async () => {
          done.push('после отката')
        })
        beforeCommit(trx, () => Promise.reject(new Error('событие не записалось')))
        await sql`insert into outcome_probe values (20)`.execute(trx)
      })
      await expect(failing).rejects.toThrow('событие не записалось')
      const failed = withProject(db, PROJECT, async (trx) => {
        beforeCommit(trx, async () => {
          done.push('не должно идти')
        })
        throw new Error('обработчик упал')
      })
      await expect(failed).rejects.toThrow('обработчик упал')
      expect(done).toEqual(['после отката'])
      expect(await rows()).not.toContain(20)
    })
  })
})
