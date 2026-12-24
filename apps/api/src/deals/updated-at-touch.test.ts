import { randomInt } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createMigrator, migrateToLatest, withProject } from '@alpi/db'
import { migrationsAfter } from '@alpi/db/testing'
import { type RawBuilder, sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { FileView } from '../files/files.ts'
import type { NoteView } from '../notes/notes.ts'
import { localDiskStorage } from '../storage/storage.ts'
import { TASK_BULK_REGISTRY } from '../tasks/bulk.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { bulkOperations } from '../testing/bulk.ts'
import type { DealView } from './store.ts'

// «Час оновлення» сделки — момент последней активности, как в Pipedrive (тикет crm-filters/21,
// миграция 0040_deal_touch; ADR 0003, дополнение): заметка, файл и выполненная задача сделки
// сдвигают deal.updated_at триггерами базы. Строки товаров сдвигают его кодом (lines.ts) —
// lines-touch.test.ts. Остальное — правка и удаление заметки, удаление
// файла, снятие отметки, невыполненная задача, записи контакта — его не трогает; сделка в
// корзине и сделка чужого проекта не меняются. Настоящий PostgreSQL, API ходит ролью
// приложения. Время сделки перед действием подменяется давним, ответ сравнивается с ним.
// Имена — вымышленные.

/** Подменённый «Час оновлення»: заведомо раньше любого now() теста. */
const OLD = '2020-01-01T00:00:00.000Z'

const text = (value: string) => new TextEncoder().encode(value)

describe('заметка, файл и выполненная задача сдвигают «Час оновлення» сделки', () => {
  let h: ApiHarness
  let app: Target
  /** Каталог, внутри которого — только каталог хранилища. */
  let base: string
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let stageA: { pipeline: string; stage: string }
  let stageB: { pipeline: string; stage: string }
  let typeA: string

  async function createStage(projectId: string) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `t${randomInt(1e9)}`, name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { pipeline: pipeline.id, stage: stage.id }
  }

  /** Сделка с основным контактом прямо в базе; «Час оновлення» — подменённый OLD. */
  async function createDeal(projectId = projectA, stage = stageA) {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${randomInt(1e9)}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: 'Курс',
        pipeline_id: stage.pipeline,
        stage_id: stage.stage,
        primary_contact_id: contact.id,
        owner_id: admin.id,
        updated_at: OLD,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { deal: deal.id, contact: contact.id }
  }

  /** Возвращает сделке давний «Час оновлення» — после подготовки, перед проверяемым действием. */
  async function makeOld(dealId: string) {
    await h.owner.updateTable('deal').set({ updated_at: OLD }).where('id', '=', dealId).execute()
  }

  const call = (method: Method, url: string, body?: unknown, project = projectA) =>
    admin.call(app, method, url, { project, body })

  /** Массовое «виконано» задач `ids`. */
  const completeAll = (ids: readonly string[]) =>
    bulkOperations(h, TASK_BULK_REGISTRY, projectA).bulk(admin, 'tasks.complete', ids)

  async function json<T>(res: Response, status: number): Promise<T> {
    expect(res.status, await res.clone().text()).toBe(status)
    return (await res.json()) as T
  }

  /** `updatedAt` сделки так, как его отдаёт `GET /v1/deals/:id`. */
  async function updatedAt(dealId: string): Promise<string> {
    return (await json<DealView>(await call('GET', `/v1/deals/${dealId}`), 200)).updatedAt
  }

  /** `updated_at` прямо из базы — для сделки в корзине и сделки чужого проекта. */
  async function storedUpdatedAt(dealId: string): Promise<string> {
    const row = await h.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', dealId)
      .executeTakeFirstOrThrow()
    return new Date(row.updated_at).toISOString()
  }

  /** Загрузка: тело — сами байты файла, как fetch(url, { body: file }). */
  function upload(url: string, content: Uint8Array) {
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        return app.request(input, { ...init, headers, body: content })
      },
    }
    return admin.call(target, 'POST', url, { project: projectA })
  }

  async function createTask(dealId: string | null): Promise<string> {
    const body = { typeId: typeA, startDate: '2026-12-10', ...(dealId ? { dealId } : {}) }
    return (await json<{ id: string }>(await call('POST', '/v1/tasks', body), 201)).id
  }

  /** Заметка ролью приложения в контексте проекта `context` — мимо проверок API. */
  function insertNote(context: string, values: { project_id: string; deal_id: string }) {
    return withProject(h.appDb, context, (trx) =>
      trx
        .insertInto('note')
        .values({ ...values, text: 'Напряму', author_id: admin.id })
        .execute(),
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_touch')
    base = await mkdtemp(path.join(tmpdir(), 'alpi-touch-'))
    const root = path.join(base, 'storage')
    await mkdir(root)
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Активність А')).id
    projectB = (await h.createProject(admin, 'Активність Б')).id
    stageA = await createStage(projectA)
    stageB = await createStage(projectB)
    const type = await h.owner
      .insertInto('task_type')
      .values({ project_id: projectA, name: 'Дзвінок активності', icon: 'call' })
      .returning('id')
      .executeTakeFirstOrThrow()
    typeA = type.id
  })

  afterAll(async () => {
    await h?.stop()
    if (base) await rm(base, { recursive: true, force: true })
  })

  describe('сдвигают', () => {
    it('заметка к сделке', async () => {
      const { deal } = await createDeal()
      expect(await updatedAt(deal)).toBe(OLD)
      await json<NoteView>(await call('POST', `/v1/deals/${deal}/notes`, { text: 'Дзвонив' }), 201)
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })

    it('файл к сделке', async () => {
      const { deal } = await createDeal()
      await json<FileView>(await upload(`/v1/deals/${deal}/files?name=a.txt`, text('договір')), 201)
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })

    it('отметка задачи сделки выполненной', async () => {
      const { deal } = await createDeal()
      const task = await createTask(deal)
      await makeOld(deal)
      await json(await call('POST', `/v1/tasks/${task}/complete`, {}), 200)
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })

    it('массовая отметка «виконано»: каждая сделка выполненных задач', async () => {
      const first = await createDeal()
      const second = await createDeal()
      const untouched = await createDeal()
      const ids = [
        await createTask(first.deal),
        await createTask(first.deal),
        await createTask(second.deal),
      ]
      await createTask(untouched.deal)
      for (const { deal } of [first, second, untouched]) await makeOld(deal)
      expect(await completeAll(ids)).toMatchObject({ status: 'done', processed: 3, failed: 0 })
      expect((await updatedAt(first.deal)) > OLD).toBe(true)
      expect((await updatedAt(second.deal)) > OLD).toBe(true)
      expect(await updatedAt(untouched.deal)).toBe(OLD)
    })

    it('ни событие deal.updated, ни строка истории сделки не пишутся', async () => {
      const { deal } = await createDeal()
      const task = await createTask(deal)
      await json(await call('POST', `/v1/deals/${deal}/notes`, { text: 'Тиша' }), 201)
      await json(await call('POST', `/v1/tasks/${task}/complete`, {}), 200)
      expect((await updatedAt(deal)) > OLD).toBe(true)
      const events = await h.owner
        .selectFrom('webhook_event')
        .select('type')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', deal)
        .execute()
      expect(events).toEqual([])
      const history = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', deal)
        .execute()
      expect(history).toEqual([])
    })
  })

  describe('не сдвигают', () => {
    it('правка и удаление заметки сделки', async () => {
      const { deal } = await createDeal()
      const note = await json<NoteView>(
        await call('POST', `/v1/deals/${deal}/notes`, { text: 'Перша' }),
        201,
      )
      await makeOld(deal)
      const url = `/v1/deals/${deal}/notes/${note.id}`
      await json(await call('PATCH', url, { text: 'Друга' }), 200)
      expect(await updatedAt(deal)).toBe(OLD)
      expect((await call('DELETE', url)).status).toBe(204)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('удаление файла сделки', async () => {
      const { deal } = await createDeal()
      const file = await json<FileView>(
        await upload(`/v1/deals/${deal}/files?name=b.txt`, text('рахунок')),
        201,
      )
      await makeOld(deal)
      expect((await call('DELETE', `/v1/deals/${deal}/files/${file.id}`)).status).toBe(204)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('снятие отметки «выполнена» и повторная отметка с другим результатом', async () => {
      const { deal } = await createDeal()
      const task = await createTask(deal)
      await json(await call('POST', `/v1/tasks/${task}/complete`, {}), 200)
      await makeOld(deal)
      await json(await call('POST', `/v1/tasks/${task}/complete`, { result: 'connected' }), 200)
      expect(await updatedAt(deal)).toBe(OLD)
      await json(await call('POST', `/v1/tasks/${task}/reopen`, {}), 200)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('новая невыполненная задача сделки и её правка', async () => {
      const { deal } = await createDeal()
      const task = await createTask(deal)
      expect(await updatedAt(deal)).toBe(OLD)
      await json(await call('PATCH', `/v1/tasks/${task}`, { subject: 'Передзвонити' }), 200)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('заметка и файл контакта сделки', async () => {
      const { deal, contact } = await createDeal()
      await json(await call('POST', `/v1/contacts/${contact}/notes`, { text: 'Контакт' }), 201)
      await json(await upload(`/v1/contacts/${contact}/files?name=c.txt`, text('паспорт')), 201)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('выполненная задача без сделки — и та, что раньше была у сделки', async () => {
      // Задачу сняли со сделки до выполнения: её выполнение — уже не активность этой сделки.
      const { deal } = await createDeal()
      const task = await createTask(deal)
      await json(await call('PATCH', `/v1/tasks/${task}`, { dealId: null }), 200)
      await makeOld(deal)
      await json(await call('POST', `/v1/tasks/${task}/complete`, {}), 200)
      expect(await updatedAt(deal)).toBe(OLD)
      const loose = await createTask(null)
      await json(await call('POST', `/v1/tasks/${loose}/complete`, {}), 200)
      expect(await updatedAt(deal)).toBe(OLD)
    })

    it('сделка в корзине', async () => {
      const { deal } = await createDeal()
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: new Date(), updated_at: OLD })
        .where('id', '=', deal)
        .execute()
      await insertNote(projectA, { project_id: projectA, deal_id: deal })
      expect(await storedUpdatedAt(deal)).toBe(OLD)
    })
  })

  // Порядок и режим блокировок сделки (по образцу merge/lock-order.test.ts). Служебная
  // транзакция держит сделки, пока запросы API не встанут на них внутри триггера, уже взяв свои
  // блокировки; потом отпускает — запросы идут дальше одновременно. Сцепление (40P01) — 500.
  describe('параллельные вызовы', () => {
    const heldLocks: Array<{ release(): Promise<void> }> = []

    // Упавшая проверка не должна оставить служебную транзакцию открытой: иначе ждущие запросы
    // и остановка базы в afterAll висят до таймаута хука.
    afterEach(async () => {
      await Promise.all(heldLocks.splice(0).map((held) => held.release()))
    })

    /** Сколько запросов к базе сейчас ждут блокировку. */
    async function lockWaiters(): Promise<number> {
      const { rows } = await sql<{ n: string }>`
        select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(h.owner)
      return Number(rows[0]?.n ?? 0)
    }

    async function waitForWaiters(n: number, what: string) {
      for (let i = 0; i < 500; i++) {
        if ((await lockWaiters()) >= n) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`не дождались ${n} ожидающих блокировку: ${what}`)
    }

    /** Служебная транзакция держит блокировку `lock`, пока не вызван `release`. */
    async function holdLock(lock: RawBuilder<unknown>) {
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let locked = () => {}
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve
      })
      const done = h.owner.transaction().execute(async (trx) => {
        await lock.execute(trx)
        locked()
        await released
      })
      await isLocked
      const held = {
        async release() {
          release()
          await done
        },
      }
      heldLocks.push(held)
      return held
    }

    it('две заметки к одной сделке одновременно — без 500', async () => {
      // Оба запроса ждут сделку в entityFor (timeline/entity.ts). Возьми он её for share, оба
      // держали бы её так и потом ждали бы друг друга в триггере (40P01).
      const { deal } = await createDeal()
      const held = await holdLock(sql`select id from deal where id = ${deal} for no key update`)
      const first = call('POST', `/v1/deals/${deal}/notes`, { text: 'Перша' })
      const second = call('POST', `/v1/deals/${deal}/notes`, { text: 'Друга' })
      await waitForWaiters(2, 'обе заметки ждут сделку')
      await held.release()
      const statuses = (await Promise.all([first, second])).map((res) => res.status)
      expect(statuses).toEqual([201, 201])
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })

    it('две вставки заметок к одной сделке ролью приложения мимо API — обе проходят', async () => {
      // Без блокировки сделки в маршруте: каждая вставка держит на сделке только for key share
      // (внешний ключ) и ждёт её в триггере. Режим блокировки триггера — for no key update,
      // который с for key share не конфликтует; for update сцепил бы их (40P01).
      const { deal } = await createDeal()
      const held = await holdLock(sql`select id from deal where id = ${deal} for no key update`)
      const inserts = [1, 2].map(() =>
        insertNote(projectA, { project_id: projectA, deal_id: deal }).then(
          () => 'ok',
          (error: unknown) => String(error),
        ),
      )
      await waitForWaiters(2, 'обе вставки ждут сделку в триггере')
      await held.release()
      expect(await Promise.all(inserts)).toEqual(['ok', 'ok'])
      expect((await updatedAt(deal)) > OLD).toBe(true)
    })

    it('два массовых «виконано» с задачами одних и тех же сделок в обратном порядке: оба проходят', async () => {
      // Задачи созданы так, что первое действие встречает сделку x раньше y, второе — наоборот.
      const x = await createDeal()
      const y = await createDeal()
      const one = [await createTask(x.deal), await createTask(y.deal)]
      const two = [await createTask(y.deal), await createTask(x.deal)]
      await makeOld(x.deal)
      await makeOld(y.deal)
      const held = await holdLock(
        sql`select id from deal where id in (${x.deal}, ${y.deal}) order by id for no key update`,
      )
      const both = Promise.all([completeAll(one), completeAll(two)])
      await waitForWaiters(2, 'оба действия ждут сделки')
      await held.release()
      for (const job of await both) expect(job).toMatchObject({ status: 'done', failed: 0 })
      expect((await updatedAt(x.deal)) > OLD).toBe(true)
      expect((await updatedAt(y.deal)) > OLD).toBe(true)
    })
  })

  it('изоляция: заметка в контексте проекта А на сделку проекта Б отклоняется, сделка Б не меняется', async () => {
    const { deal } = await createDeal(projectB, stageB)
    // Строка своего проекта со ссылкой на чужую сделку — составной внешний ключ (project_id,
    // deal_id); строка чужого проекта — RLS project_isolation.
    await expect(insertNote(projectA, { project_id: projectA, deal_id: deal })).rejects.toThrow(
      /note_deal_fkey/,
    )
    await expect(insertNote(projectA, { project_id: projectB, deal_id: deal })).rejects.toThrow(
      /row-level security/,
    )
    expect(await storedUpdatedAt(deal)).toBe(OLD)
  })

  // Последний: откатывает и снова применяет миграцию на базе с данными всех тестов выше.
  it('миграция 0040 откатывается и применяется снова на базе с данными', async () => {
    const { deal } = await createDeal()
    const down = await createMigrator(h.owner).migrateTo('0039_saved_filter_model')
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
      [...(await migrationsAfter(h.owner, '0039_saved_filter_model'))]
        .reverse()
        .map((name) => [name, 'Down', 'Success']),
    )
    await insertNote(projectA, { project_id: projectA, deal_id: deal })
    // Прямо из базы: код API читает столбцы более поздних миграций (например, 0048), которых
    // после отката нет, — GET сделки здесь ответил бы 500.
    expect(await storedUpdatedAt(deal)).toBe(OLD)

    await migrateToLatest(h.owner)
    await insertNote(projectA, { project_id: projectA, deal_id: deal })
    expect((await updatedAt(deal)) > OLD).toBe(true)
  })
})
