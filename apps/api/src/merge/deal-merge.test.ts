import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import { type EventType, eventBodyProblem } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { ContactView } from '../contacts/contacts.ts'
import type { DealHistoryEntry } from '../deals/deals.ts'
import type { DealView } from '../deals/store.ts'
import { SNIFF_BYTES } from '../files/sniff.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { CONTACT_PURGER, DEAL_PURGER } from '../trash/purgers.ts'
import type { DealMergeResult, DealUndoResult } from './deal-core.ts'
import type { DealMergePreview } from './deals.ts'

// Слияние сделок с откатом (тикет crm-intake/02; ADR 0005): изоляция проектов, права, что
// переходит, скрытие слитой сделки, история, откат, события и журнал — и три гонки транзакций,
// которые расширенная проверка PR #39 (слияние контактов) нашла в этом устройстве, — на
// настоящем PostgreSQL, API ходит ролью приложения. Имена, телефоны и суммы — вымышленные.

const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`

interface Pipeline {
  id: string
  stages: string[]
}

describe('слияние сделок', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let base: string
  /** Каталог хранилища файлов. */
  let root: string
  let admin: SignedInUser
  /** Сделки: смотреть все, менять свои. */
  let readAll: SignedInUser
  /** Сделки: только смотреть. */
  let viewer: SignedInUser
  let projectA: string
  let projectB: string
  let customCode: string
  let product: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_merge')
    base = await mkdtemp(path.join(tmpdir(), 'alpi-merge-'))
    root = path.join(base, 'storage')
    await mkdir(root)
    app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Злиття А')).id
    projectB = (await h.createProject(admin, 'Злиття Б')).id
    readAll = await h.signIn()
    viewer = await h.signIn()
    const role = async (name: string, permissions: unknown) =>
      (
        await h.owner
          .insertInto('role')
          .values({ project_id: projectA, name, permissions: JSON.stringify(permissions) })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    await h.owner
      .insertInto('project_member')
      .values([
        {
          project_id: projectA,
          user_id: readAll.id,
          role_id: await role('Бачить усе, змінює своє', {
            actions: { deals: ['view', 'create', 'edit'], contacts: ['view', 'create', 'edit'] },
            scopes: { deals: { read: 'all', write: 'own' } },
          }),
        },
        {
          project_id: projectA,
          user_id: viewer.id,
          role_id: await role('Лише перегляд', {
            actions: { deals: ['view'], contacts: ['view'] },
            scopes: { deals: { read: 'all', write: 'all' } },
          }),
        },
      ])
      .execute()
    const group = await json<{ id: string }>(
      await call(admin, 'POST', '/v1/field-groups', { entity: 'deal', nameUk: 'Злиття' }),
      201,
    )
    customCode = 'dzherelo'
    await json(
      await call(admin, 'POST', '/v1/fields', {
        groupId: group.id,
        nameUk: 'Джерело',
        code: customCode,
        type: 'text',
      }),
      201,
    )
    product = (
      await h.owner
        .insertInto('product')
        .values({ project_id: projectA, name: 'Курс', price_eur: 10, price_usd: 12 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
    if (base) await rm(base, { recursive: true, force: true })
  })

  // ---- Помощники ---------------------------------------------------------------------------

  function call(
    user: SignedInUser,
    method: Method,
    url: string,
    body?: unknown,
    project = projectA,
  ) {
    return user.call(app, method, url, { project, ...(body === undefined ? {} : { body }) })
  }

  async function json<T>(res: Response, status = 200): Promise<T> {
    const body = await res.json().catch(() => null)
    expect(res.status, JSON.stringify(body)).toBe(status)
    return body as T
  }

  async function createPipeline(projectId = projectA): Promise<Pipeline> {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `m${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const name of ['Новий', 'Переговори', 'Оплата']) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: stages.length + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  async function createContact(name: string, project = projectA, user = admin) {
    return json<ContactView>(
      await call(user, 'POST', '/v1/contacts', { firstName: name, phones: [fakePhone()] }, project),
      201,
    )
  }

  async function createDeal(body: Record<string, unknown>, project = projectA, user = admin) {
    return json<DealView>(
      await call(user, 'POST', '/v1/deals', { title: 'Угода', ...body }, project),
      201,
    )
  }

  /** Две открытые сделки разных контактов в одной воронке. */
  async function pair(extra: { survivor?: object; merged?: object } = {}) {
    const pipeline = await createPipeline()
    const survivor = await createDeal({
      pipelineId: pipeline.id,
      contactId: (await createContact('Ірина')).id,
      title: 'Оставшаяся',
      ...extra.survivor,
    })
    const merged = await createDeal({
      pipelineId: pipeline.id,
      contactId: (await createContact('Олег')).id,
      title: 'Слитая',
      ...extra.merged,
    })
    return { pipeline, survivor, merged }
  }

  const merge = (survivorId: string, mergedId: string, user = admin, project = projectA) =>
    call(user, 'POST', `/v1/deals/${survivorId}/merge`, { merge_deal_id: mergedId }, project)

  const undo = (mergeId: string, user = admin, project = projectA) =>
    call(user, 'POST', `/v1/merges/${mergeId}/undo`, undefined, project)

  async function addNote(dealId: string, text: string) {
    return json<{ id: string }>(
      await call(admin, 'POST', `/v1/deals/${dealId}/notes`, { text }),
      201,
    )
  }

  /** Файл без содержимого в хранилище: слиянию нужна только строка. */
  async function insertFile(dealId: string, name: string) {
    const id = randomUUID()
    await h.owner
      .insertInto('file')
      .values({
        id,
        project_id: projectA,
        deal_id: dealId,
        contact_id: null,
        organization_id: null,
        name,
        content_type: 'text/plain',
        size: 3,
        storage_key: `${projectA}/${id}`,
        author_id: admin.id,
      })
      .execute()
    return { id }
  }

  async function rowsOf(
    table: 'note' | 'file' | 'deal_product' | 'deal_participant',
    dealId: string,
  ): Promise<string[]> {
    const { rows } = await sql<{ id: string }>`
      select id from ${sql.table(table)} where deal_id = ${dealId} order by id
    `.execute(h.owner)
    return rows.map((row) => row.id)
  }

  async function events(type: EventType, dealId: string) {
    return h.owner
      .selectFrom('webhook_event')
      .select(['type', 'body'])
      .where('type', '=', type)
      .where('entity_id', '=', dealId)
      .execute()
  }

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

  /**
   * Служебная транзакция держит блокировку `lock`, пока не вызван `release` — запросы API,
   * которым она нужна, ждут.
   */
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
    return {
      async release() {
        release()
        await done
      },
    }
  }

  /** Файлы в хранилище — пути от его корня. */
  async function storedFiles(): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .sort()
  }

  /**
   * Загрузка файла, тело которой встаёт после первых SNIFF_BYTES байт, пока не вызван `resume`.
   * `reading` — обработчик прочёл начало и ждёт остаток: проверка записи на входе уже прошла.
   */
  function pausedUpload(dealId: string, name: string) {
    let resume = () => {}
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    let paused = () => {}
    const reading = new Promise<void>((resolve) => {
      paused = resolve
    })
    let step = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        step += 1
        // Первый pull — при создании потока; второй — когда обработчик забрал начало.
        if (step === 1) return controller.enqueue(new Uint8Array(SNIFF_BYTES).fill(0x61))
        paused()
        await resumed
        controller.enqueue(new Uint8Array(16).fill(0x62))
        controller.close()
      },
    })
    const target: Target = {
      request: (input, init) => {
        const headers = new Headers(init.headers)
        headers.set('content-type', 'application/octet-stream')
        // Тело-поток в Node требует duplex: 'half'.
        return app.request(input, { ...init, headers, body, duplex: 'half' } as RequestInit)
      },
    }
    const response = admin.call(target, 'POST', `/v1/deals/${dealId}/files?name=${name}`, {
      project: projectA,
    })
    return { response, reading, resume }
  }

  /** Ответ `pending` или null, если его нет дольше `ms`. */
  async function within(pending: Promise<Response>, ms: number): Promise<Response | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    })
    try {
      return await Promise.race([pending, late])
    } finally {
      clearTimeout(timer)
    }
  }

  // ---- Изоляция и права --------------------------------------------------------------------

  describe('изоляция проектов', () => {
    it('сделку A не слить со сделкой B; слияния A не видны в B без фильтра в коде', async () => {
      const { survivor, merged } = await pair()
      const pipelineB = await createPipeline(projectB)
      const dealB = await createDeal(
        { pipelineId: pipelineB.id, contactId: (await createContact('Чужий', projectB)).id },
        projectB,
      )
      const foreign = await merge(survivor.id, dealB.id)
      expect(foreign.status).toBe(404)
      expect(await problemOf(foreign)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect((await merge(dealB.id, survivor.id, admin, projectB)).status).toBe(404)

      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const seenB = await withProject(h.appDb, projectB, async (trx) => ({
        records: await trx.selectFrom('merge_record').select('id').execute(),
        items: await trx.selectFrom('merge_moved_item').select('id').execute(),
      }))
      expect(seenB).toEqual({ records: [], items: [] })
      const seenA = await withProject(h.appDb, projectA, (trx) =>
        trx.selectFrom('merge_record').select('id').where('id', '=', done.merge.id).execute(),
      )
      expect(seenA).toHaveLength(1)
      const fromB = await undo(done.merge.id, admin, projectB)
      expect(fromB.status).toBe(404)
      expect(await problemOf(fromB)).toEqual({ code: 'MERGE_NOT_FOUND' })
    })
  })

  describe('права', () => {
    it('без «сделки: изменять» — 403; «свои», одна сделка чужая — 403; откат — те же проверки', async () => {
      const pipeline = await createPipeline()
      const own = await createDeal(
        {
          pipelineId: pipeline.id,
          contactId: (await createContact('Своя', projectA, readAll)).id,
          ownerId: readAll.id,
        },
        projectA,
        readAll,
      )
      const foreign = await createDeal({
        pipelineId: pipeline.id,
        contactId: (await createContact('Чужа')).id,
      })
      for (const url of ['merge', 'merge/preview']) {
        const denied = await call(viewer, 'POST', `/v1/deals/${own.id}/${url}`, {
          merge_deal_id: foreign.id,
        })
        expect(denied.status).toBe(403)
        const outOfScope = await call(readAll, 'POST', `/v1/deals/${own.id}/${url}`, {
          merge_deal_id: foreign.id,
        })
        expect(outOfScope.status).toBe(403)
        expect(await problemOf(outOfScope)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      const done = await json<DealMergeResult>(await merge(own.id, foreign.id))
      expect((await undo(done.merge.id, viewer)).status).toBe(403)
      const undoOutOfScope = await undo(done.merge.id, readAll)
      expect(undoOutOfScope.status).toBe(403)
      expect(await problemOf(undoOutOfScope)).toEqual({ code: 'PERMISSION_DENIED' })
      // Отказы ничего не откатили.
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('undone_at')
          .where('id', '=', done.merge.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ undone_at: null })
    })

    it('сделку с самой собой, слитую или в корзине — нельзя', async () => {
      const { survivor, merged } = await pair()
      const same = await merge(survivor.id, survivor.id)
      expect(same.status).toBe(422)
      expect(await problemOf(same)).toEqual({ code: 'MERGE_SAME_DEAL' })
      await json(await merge(survivor.id, merged.id))
      const again = await merge(survivor.id, merged.id)
      expect(again.status).toBe(404)
      expect(await problemOf(again)).toMatchObject({
        code: 'DEAL_MERGED',
        details: { merged_into_id: survivor.id },
      })
      const third = await createDeal({
        pipelineId: (await createPipeline()).id,
        contactId: (await createContact('Кошик')).id,
      })
      expect((await call(admin, 'DELETE', `/v1/deals/${third.id}`)).status).toBe(204)
      expect((await merge(survivor.id, third.id)).status).toBe(404)
    })
  })

  // ---- Что переходит -----------------------------------------------------------------------

  describe('слияние', () => {
    it('этап, ответственный и заполненные поля — оставшейся; пустые — из второй; записи второй перешли', async () => {
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'Вигадана компанія' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { pipeline, survivor, merged } = await pair()
      // Оставшаяся: второй этап, 100 EUR, участник, своя строка товара.
      await json(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/stage`, {
          stageId: pipeline.stages[1],
        }),
      )
      await json(await call(admin, 'PUT', `/v1/deals/${survivor.id}`, { amount: 100 }))
      const keeper = await createContact('Залишається')
      await json(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/participants`, {
          contactId: keeper.id,
        }),
        201,
      )
      // Вторая: 500 USD, организация, дата, пользовательское поле, участник, строка, заметка, файл.
      await json(
        await call(admin, 'PUT', `/v1/deals/${merged.id}`, {
          amount: 500,
          currency: 'USD',
          organizationId: organization.id,
          expectedCloseDate: '2027-03-01',
          custom: { [customCode]: 'Виставка' },
        }),
      )
      const moving = await createContact('Переходить')
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/participants`, {
          contactId: moving.id,
        }),
        201,
      )
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/products`, {
          productId: product,
          quantity: 3,
        }),
        201,
      )
      const note = await addNote(merged.id, 'Нотатка другої угоди')
      const file = await insertFile(merged.id, 'договір.txt')
      const linesBefore = await rowsOf('deal_product', merged.id)

      const previewed = await json<DealMergePreview>(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge/preview`, {
          merge_deal_id: merged.id,
        }),
      )
      expect(previewed).toMatchObject({
        fields: expect.arrayContaining([
          { field: 'organizationId', value: organization.id },
          { field: 'expectedCloseDate', value: '2027-03-01' },
          { field: `custom.${customCode}`, value: 'Виставка' },
        ]),
        products: 1,
        convertedProducts: 1,
        participants: 1,
        primaryContactId: merged.primaryContactId,
        notes: 1,
        files: 1,
      })
      // Предпросмотр ничего не пишет.
      expect(await rowsOf('note', merged.id)).toEqual([note.id])

      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const after = done.deal
      expect(after).toMatchObject({
        id: survivor.id,
        title: 'Оставшаяся',
        stageId: pipeline.stages[1],
        ownerId: admin.id,
        status: 'open',
        primaryContactId: survivor.primaryContactId,
        amount: 100,
        currency: 'EUR',
        organizationId: organization.id,
        expectedCloseDate: '2027-03-01',
        custom: { [customCode]: 'Виставка' },
      })
      // Строка второй — в оставшейся, по цене товара в EUR (10, а не 12 USD); сумма не пересчитана.
      expect(after.products).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: linesBefore[0], unitPrice: 10, quantity: 3 }),
        ]),
      )
      expect(after.productsTotal).toBe(30)
      expect(after.amount).toBe(100)
      expect(after.participants.map((p) => p.contactId).sort()).toEqual(
        [keeper.id, moving.id, merged.primaryContactId].sort(),
      )
      expect(await rowsOf('note', survivor.id)).toEqual([note.id])
      expect(await rowsOf('file', survivor.id)).toEqual([file.id])
      expect(await rowsOf('note', merged.id)).toEqual([])
      expect(done.merge).toMatchObject({
        entityType: 'deal',
        survivorId: survivor.id,
        mergedId: merged.id,
        mergedBy: { id: admin.id },
        undoneAt: null,
      })
      const hidden = await h.owner
        .selectFrom('deal')
        .select(['merged_into_id', 'amount', 'currency', 'stage_id', 'status'])
        .where('id', '=', merged.id)
        .executeTakeFirstOrThrow()
      expect(hidden).toMatchObject({
        merged_into_id: survivor.id,
        currency: 'USD',
        stage_id: pipeline.stages[0],
        status: 'open',
      })
    })

    it('заметка в корзине: предпросмотр её не считает, но переходит и она (тикет crm-deals/30)', async () => {
      const { survivor, merged } = await pair()
      const notes = [await addNote(merged.id, 'Жива'), await addNote(merged.id, 'Видалена')]
      const path = `/v1/deals/${merged.id}/notes/${notes[1]?.id}`
      expect((await call(admin, 'DELETE', path)).status).toBe(204)
      const preview = await json<DealMergePreview>(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge/preview`, {
          merge_deal_id: merged.id,
        }),
      )
      expect(preview.notes).toBe(1)
      await json(await merge(survivor.id, merged.id))
      expect(await rowsOf('note', survivor.id)).toEqual(notes.map((note) => note.id).sort())
    })

    it('пустая сумма (0): сумма и валюта — из второй; строки второй в той же валюте не меняются', async () => {
      const { survivor, merged } = await pair({ merged: { amount: 250, currency: 'USD' } })
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/products`, {
          productId: product,
          quantity: 1,
          unitPrice: 15,
        }),
        201,
      )
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal).toMatchObject({ amount: 250, currency: 'USD' })
      expect(done.deal.products.map((p) => p.unitPrice)).toEqual([15])
      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.deal).toMatchObject({ amount: 0, currency: 'EUR', products: [] })
      expect(back.mergedDeal.products.map((p) => p.unitPrice)).toEqual([15])
      expect(back.skipped).toEqual([])
    })

    describe('скидка, налог, примечание и дробное количество строки (тикет crm-deals/22)', () => {
      const terms = {
        quantity: 2.5,
        tax: 20,
        taxMethod: 'exclusive',
        comment: 'Умова менеджера',
      }

      /** Пара сделок: у второй, в валюте `currency`, строка по 12 и со скидкой `discount`. */
      async function withLine(currency: string, discount: object) {
        const deals = await pair({ survivor: { amount: 100 }, merged: { amount: 500, currency } })
        const { products } = await json<DealView>(
          await call(admin, 'POST', `/v1/deals/${deals.merged.id}/products`, {
            productId: product,
            unitPrice: 12,
            ...terms,
            ...discount,
          }),
          201,
        )
        return { ...deals, line: products[0] }
      }

      it('та же валюта: строка переходит со всеми полями, откат возвращает её', async () => {
        const discount = { discount: 3, discountType: 'amount' }
        const { survivor, merged, line } = await withLine('EUR', discount)
        expect(line).toMatchObject({ ...terms, ...discount, total: 32.4 })
        const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
        expect(done.deal).toMatchObject({ amount: 100, productsTotal: 32.4, products: [line] })
        const back = await json<DealUndoResult>(await undo(done.merge.id))
        expect(back.deal.products).toEqual([])
        expect(back.mergedDeal.products).toEqual([line])
        expect(back.skipped).toEqual([])
      })

      it('другая валюта: скидка суммой меняется в доле цены (12 USD → 10 EUR, 3 → 2,50), откат возвращает', async () => {
        const { survivor, merged, line } = await withLine('USD', {
          discount: 3,
          discountType: 'amount',
        })
        const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
        // (2,5 × 10 − 2,5) × 1,2 = 27.
        const moved = { ...line, unitPrice: 10, discount: 2.5, total: 27 }
        expect(done.deal).toMatchObject({ amount: 100, productsTotal: 27, products: [moved] })
        const back = await json<DealUndoResult>(await undo(done.merge.id))
        expect(back.mergedDeal.products).toEqual([line])
        expect(back.skipped).toEqual([])
      })

      it('другая валюта: процент не меняется; скидку, поставленную слиянием, поменяли — откат строку не трогает', async () => {
        const percent = await withLine('USD', { discount: 10 })
        const first = await json<DealMergeResult>(
          await merge(percent.survivor.id, percent.merged.id),
        )
        expect(first.deal.products).toEqual([
          { ...percent.line, unitPrice: 10, discount: 10, total: 27 },
        ])

        const amount = await withLine('USD', { discount: 3, discountType: 'amount' })
        const second = await json<DealMergeResult>(
          await merge(amount.survivor.id, amount.merged.id),
        )
        const path = `/v1/deals/${amount.survivor.id}/products/${amount.line?.id}`
        await json(await call(admin, 'PUT', path, { discount: 1 }))
        const back = await json<DealUndoResult>(await undo(second.merge.id))
        expect(back.deal.products).toEqual([
          expect.objectContaining({ unitPrice: 10, discount: 1 }),
        ])
        expect(back.mergedDeal.products).toEqual([])
        expect(back.skipped).toEqual([expect.objectContaining({ reason: 'changed' })])
      })

      /** Слить пару, поправить строку в оставшейся (`change`) и откатить слияние. */
      async function undoAfter(deals: Awaited<ReturnType<typeof withLine>>, change: object | null) {
        const done = await json<DealMergeResult>(await merge(deals.survivor.id, deals.merged.id))
        const path = `/v1/deals/${deals.survivor.id}/products/${deals.line?.id}`
        if (change) await json(await call(admin, 'PUT', path, change))
        return json<DealUndoResult>(await undo(done.merge.id))
      }
      const CHANGED = [expect.objectContaining({ kind: 'deal_product', reason: 'changed' })]

      it.each([
        ['скидки не было', { quantity: 1, discount: 0 }],
        ['был процент', { quantity: 1, discount: 10 }],
        ['скидка суммой была нулём', { quantity: 1, discount: 0, discountType: 'amount' }],
      ])(
        'другая валюта, %s: после слияния поставили скидку суммой — откат строку не трогает',
        async (_name, was) => {
          const deals = await withLine('USD', was)
          const set = { discount: 9, discountType: 'amount' }
          const back = await undoAfter(deals, set)
          expect(back.deal.products).toEqual([expect.objectContaining({ unitPrice: 10, ...set })])
          expect(back.mergedDeal.products).toEqual([])
          expect(back.skipped).toEqual(CHANGED)
        },
      )

      it('слияние, записанное до скидок: без скидки строка возвращается, со скидкой суммой — нет', async () => {
        for (const change of [null, { discount: 9, discountType: 'amount' }]) {
          const deals = await withLine('USD', { quantity: 1 })
          const done = await json<DealMergeResult>(await merge(deals.survivor.id, deals.merged.id))
          // Такой вид записи был до тикета crm-deals/22: только цена до слияния и после.
          const old = JSON.stringify({ unitPrice: '12.00', convertedPrice: '10.00' })
          await sql`
            update merge_moved_item set value = ${old}::jsonb
            where merge_id = ${done.merge.id} and kind = 'deal_product'
          `.execute(h.owner)
          const path = `/v1/deals/${deals.survivor.id}/products/${deals.line?.id}`
          if (change) await json(await call(admin, 'PUT', path, change))
          const back = await json<DealUndoResult>(await undo(done.merge.id))
          expect(back.mergedDeal.products).toEqual(change ? [] : [deals.line])
          expect(back.skipped).toEqual(change ? CHANGED : [])
        }
      })

      it('другая валюта: поменяли количество — строка возвращается, только если прежняя скидка в неё помещается', async () => {
        const discount = { discount: 0.05, discountType: 'amount' }
        const fits = await undoAfter(await withLine('USD', discount), { quantity: 1 })
        expect(fits.mergedDeal.products).toEqual([
          expect.objectContaining({ quantity: 1, unitPrice: 12, ...discount }),
        ])
        expect(fits.skipped).toEqual([])
        // 0,05 USD → 0,04 EUR: в 0,004 × 10 EUR помещается, 0,05 в 0,004 × 12 USD — уже нет.
        const large = await undoAfter(await withLine('USD', discount), { quantity: 0.004 })
        expect(large.deal.products).toEqual([
          expect.objectContaining({ quantity: 0.004, unitPrice: 10, discount: 0.04 }),
        ])
        expect(large.mergedDeal.products).toEqual([])
        expect(large.skipped).toEqual(CHANGED)
      })

      it('другая валюта: скидка в копейку стала нулём, после слияния поставили процент — откат строку не трогает', async () => {
        const deals = await withLine('USD', { discount: 0.01, discountType: 'amount' })
        const percent = { discount: 10, discountType: 'percentage' }
        const back = await undoAfter(deals, percent)
        expect(back.deal.products).toEqual([expect.objectContaining({ unitPrice: 10, ...percent })])
        expect(back.mergedDeal.products).toEqual([])
        expect(back.skipped).toEqual(CHANGED)
      })

      it('скидка была больше строки ещё до слияния (цену снизил перенос) — откат возвращает строку как была', async () => {
        const deals = await withLine('USD', { discount: 3, discountType: 'amount' })
        await h.owner
          .updateTable('deal_product')
          .set({ discount: 40 })
          .where('id', '=', deals.line?.id ?? '')
          .execute()
        const back = await undoAfter(deals, null)
        expect(back.mergedDeal.products).toEqual([
          expect.objectContaining({ quantity: 2.5, unitPrice: 12, discount: 40 }),
        ])
        expect(back.skipped).toEqual([])
      })
    })
  })

  // ---- Сделка без контакта (тикет crm-deals/20) ------------------------------------------------

  describe('сделка без контакта', () => {
    const state = (deal: DealView) => ({
      primary: deal.primaryContactId,
      participants: deal.participants.map((p) => [p.contactId, p.role]),
    })

    it('пустой контакт берётся из слитой, она — без участника-двойника; откат возвращает пусто', async () => {
      const { survivor, merged } = await pair({ survivor: { contactId: null } })
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(state(done.deal)).toEqual({ primary: merged.primaryContactId, participants: [] })
      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([])
      expect(state(back.deal)).toEqual({ primary: null, participants: [] })
      expect(back.mergedDeal.primaryContactId).toBe(merged.primaryContactId)
    })

    it('контакт слитой уже участник оставшейся: становится основным, откат возвращает участие с ролью', async () => {
      const { survivor, merged } = await pair({ survivor: { contactId: null } })
      const person = { contactId: merged.primaryContactId, role: 'Платник' }
      await json(await call(admin, 'POST', `/v1/deals/${survivor.id}/participants`, person), 201)
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(state(done.deal)).toEqual({ primary: merged.primaryContactId, participants: [] })
      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([])
      expect(state(back.deal)).toEqual({
        primary: null,
        participants: [[merged.primaryContactId, 'Платник']],
      })
    })

    it('снятый участник после слияния сам слит в другой контакт: откат скрытый контакт не возвращает', async () => {
      const { survivor, merged } = await pair({ survivor: { contactId: null } })
      const contactId = merged.primaryContactId
      const person = { contactId, role: 'Платник' }
      await json(await call(admin, 'POST', `/v1/deals/${survivor.id}/participants`, person), 201)
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const kept = await createContact('Залишився')
      await json(
        await call(admin, 'POST', `/v1/contacts/${kept.id}/merge`, { merge_contact_id: contactId }),
      )
      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(state(back.deal)).toEqual({ primary: kept.id, participants: [] })
      expect(back.skipped.map((s) => [s.kind, s.reason])).toContainEqual([
        'survivor_participant',
        'changed',
      ])
    })

    it('слитая без контакта: контакт оставшейся как был; без контакта обе — без контакта', async () => {
      const one = await pair({ merged: { contactId: null } })
      const done = await json<DealMergeResult>(await merge(one.survivor.id, one.merged.id))
      expect(state(done.deal)).toEqual({
        primary: one.survivor.primaryContactId,
        participants: [],
      })
      const both = await pair({ survivor: { contactId: null }, merged: { contactId: null } })
      const none = await json<DealMergeResult>(await merge(both.survivor.id, both.merged.id))
      expect(none.deal.primaryContactId).toBeNull()
      const back = await json<DealUndoResult>(await undo(none.merge.id))
      expect([back.deal.primaryContactId, back.mergedDeal.primaryContactId]).toEqual([null, null])
    })

    it('контакт слитой в корзине в оставшуюся не попадает', async () => {
      const { survivor, merged } = await pair({ survivor: { contactId: null } })
      const contactId = merged.primaryContactId
      // Мимо API: он удалил бы сделку вместе с контактом или снял контакт.
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: new Date(), deleted_by: admin.id })
        .where('id', '=', contactId)
        .execute()
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(state(done.deal)).toEqual({ primary: null, participants: [] })
    })
  })

  // ---- Скрытие -----------------------------------------------------------------------------

  describe('скрытие', () => {
    it('слитой нет в канбане, списке, счётчике, поиске, корзине и агрегатах; GET — 404 DEAL_MERGED', async () => {
      const title = `Квазар ${randomInt(1e9)}`
      const { pipeline, survivor, merged } = await pair({
        survivor: { title: `${title} перша`, amount: 10 },
        merged: { title: `${title} друга`, amount: 40 },
      })
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))

      const list = await json<{ data: { id: string }[] }>(
        await call(admin, 'GET', `/v1/deals?pipeline=${pipeline.id}`),
      )
      expect(list.data.map((d) => d.id)).toEqual([survivor.id])
      const kanban = await json<{ data: { id: string }[] }>(
        await call(admin, 'GET', `/v1/deals?pipeline=${pipeline.id}&view=kanban`),
      )
      expect(kanban.data.map((d) => d.id)).toEqual([survivor.id])
      expect(
        await json<{ count: number }>(
          await call(admin, 'GET', `/v1/deals/count?pipeline=${pipeline.id}`),
        ),
      ).toMatchObject({ count: 1 })
      const aggregates = await json<{ stages: { count: number; sums: object }[] }>(
        await call(admin, 'GET', `/v1/pipelines/${pipeline.id}/aggregates`),
      )
      expect(aggregates.stages).toEqual([
        { stageId: pipeline.stages[0], count: 1, sums: { EUR: 10 } },
      ])
      const found = await json<{ deals: { items: { id: string }[] } }>(
        await call(admin, 'GET', `/v1/search?q=${encodeURIComponent(title)}`),
      )
      expect(found.deals.items.map((d) => d.id)).toEqual([survivor.id])

      const direct = await call(admin, 'GET', `/v1/deals/${merged.id}`)
      expect(direct.status).toBe(404)
      expect(await problemOf(direct)).toEqual({
        code: 'DEAL_MERGED',
        details: {
          merged_into_id: survivor.id,
          merge_id: done.merge.id,
          undo_until: done.merge.undoUntil,
        },
      })
      // Изменить, добавить заметку или строку к скрытой — как несуществующей.
      expect((await call(admin, 'PUT', `/v1/deals/${merged.id}`, { title: 'Ні' })).status).toBe(404)
      expect(
        (await call(admin, 'POST', `/v1/deals/${merged.id}/notes`, { text: 'Ні' })).status,
      ).toBe(404)

      // Корзина: даже с отметкой корзины (её ставят только в обход API) слитой там нет.
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: new Date() })
        .where('id', '=', merged.id)
        .execute()
      const trash = await json<{ data: { id: string }[] }>(
        await call(admin, 'GET', '/v1/trash?type=deal&limit=200'),
      )
      expect(trash.data.map((d) => d.id)).not.toContain(merged.id)
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: null })
        .where('id', '=', merged.id)
        .execute()
    })

    it('у контакта второй сделки до и после слияния можно открыть новую в той же воронке', async () => {
      const { pipeline, survivor, merged } = await pair()
      const twin = await call(admin, 'POST', '/v1/deals', {
        title: 'Друга відкрита',
        pipelineId: pipeline.id,
        contactId: merged.primaryContactId,
      })
      expect(twin.status).toBe(201)
      await json(await merge(survivor.id, merged.id))
      await createDeal({ pipelineId: pipeline.id, contactId: merged.primaryContactId })
    })

    it('цепочка: A слита в B, B в C — 404 с id C', async () => {
      const pipeline = await createPipeline()
      const [a, b, c] = await Promise.all(
        ['Ланка А', 'Ланка Б', 'Ланка В'].map(async (name) =>
          createDeal({ pipelineId: pipeline.id, contactId: (await createContact(name)).id }),
        ),
      )
      if (!a || !b || !c) throw new Error('сделок нет')
      await json(await merge(b.id, a.id))
      await json(await merge(c.id, b.id))
      expect(await problemOf(await call(admin, 'GET', `/v1/deals/${a.id}`))).toMatchObject({
        code: 'DEAL_MERGED',
        details: { merged_into_id: c.id },
      })
    })
  })

  // ---- Метки (тикет crm-pipedrive-look/42) --------------------------------------------------

  describe('метки', () => {
    async function createLabel(name: string): Promise<string> {
      return (
        await json<{ id: string }>(
          await call(admin, 'POST', '/v1/deal-labels', { name, color: 'blue' }),
          201,
        )
      ).id
    }

    /** Метки на сделке — служебным подключением, как их поставил бы администратор. */
    async function link(dealId: string, labelIds: readonly string[]) {
      if (labelIds.length === 0) return
      await h.owner
        .insertInto('deal_label_link')
        .values(
          labelIds.map((labelId) => ({
            project_id: projectA,
            deal_id: dealId,
            label_id: labelId,
            created_by: admin.id,
          })),
        )
        .execute()
    }

    /** Метки сделки в базе (и у скрытой) в порядке справочника. */
    const labelsOf = async (dealId: string) =>
      (
        await h.owner
          .selectFrom('deal_label_link as l')
          .innerJoin('deal_label as d', 'd.id', 'l.label_id')
          .select('l.label_id')
          .where('l.deal_id', '=', dealId)
          .orderBy('d.position')
          .orderBy('d.created_at')
          .orderBy('d.id')
          .execute()
      ).map((row) => row.label_id)

    /** Строки истории `labels` сделки — служебным подключением, по порядку записи. */
    const labelHistory = (dealId: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_id'])
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', dealId)
        .where('field', '=', 'labels')
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()

    /** `count` меток в обход API после уже созданных; id — по порядку справочника. */
    const seedLabels = async (name: string, count: number): Promise<string[]> => {
      const { last } = await h.owner
        .selectFrom('deal_label')
        .select((eb) => eb.fn.max('position').as('last'))
        .where('project_id', '=', projectA)
        .executeTakeFirstOrThrow()
      const rows = await h.owner
        .insertInto('deal_label')
        .values(
          Array.from({ length: count }, (_, i) => ({
            project_id: projectA,
            name: `${name} ${++counter}`,
            color: 'green' as const,
            position: Number(last ?? 0) + i + 1,
          })),
        )
        .returning(['id', 'position'])
        .execute()
      return rows.sort((a, b) => a.position - b.position).map((row) => row.id)
    }

    it('метки A и A, B — у оставшейся A, B; откат возвращает обеим их метки', async () => {
      const a = await createLabel(`Злиття А ${++counter}`)
      const b = await createLabel(`Злиття Б ${counter}`)
      const { survivor, merged } = await pair()
      await link(survivor.id, [a])
      await link(merged.id, [a, b])

      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal.labelIds).toEqual([a, b])
      expect(
        (await json<DealView>(await call(admin, 'GET', `/v1/deals/${survivor.id}`))).labelIds,
      ).toEqual([a, b])
      // У скрытой сделки метки остаются: оставшаяся получила свои строки.
      expect(await labelsOf(merged.id)).toEqual([a, b])
      const items = await h.owner
        .selectFrom('merge_moved_item')
        .select(['kind', 'item_id'])
        .where('merge_id', '=', done.merge.id)
        .where('kind', 'like', 'deal_label%')
        .execute()
      expect(items).toEqual([{ kind: 'deal_label', item_id: b }])
      expect(done.overLimitLabelIds).toEqual([])
      // История оставшейся: было [a] → стало [a, b] от имени сливающего; у слитой меток не меняли.
      expect(await labelHistory(survivor.id)).toEqual([
        { before: [a], after: [a, b], actor_id: admin.id },
      ])
      expect(await labelHistory(merged.id)).toEqual([])

      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([])
      expect(back.deal.labelIds).toEqual([a])
      expect(back.mergedDeal.labelIds).toEqual([a, b])
      expect(await labelsOf(survivor.id)).toEqual([a])
      expect(await labelsOf(merged.id)).toEqual([a, b])
      expect(await labelHistory(survivor.id)).toEqual([
        { before: [a], after: [a, b], actor_id: admin.id },
        { before: [a, b], after: [a], actor_id: admin.id },
      ])
      expect(await labelHistory(merged.id)).toEqual([])
    })

    it('по 60 меток у каждой, 20 общих: у оставшейся ровно 100, ни одна не потеряна; откат возвращает по 60', async () => {
      const all = await seedLabels('Шістдесят', 100)
      const { survivor, merged } = await pair()
      await link(survivor.id, all.slice(0, 60))
      await link(merged.id, all.slice(40))
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal.labelIds).toEqual(all)
      expect(done.overLimitLabelIds).toEqual([])
      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([])
      expect(back.deal.labelIds).toEqual(all.slice(0, 60))
      expect(back.mergedDeal.labelIds).toEqual(all.slice(40))
    })

    it('по 60 разных меток: у оставшейся 100, двадцать последних не перенесены и названы — в предпросмотре и в слиянии', async () => {
      const all = await seedLabels('Різні', 120)
      const { survivor, merged } = await pair()
      await link(survivor.id, all.slice(0, 60))
      await link(merged.id, all.slice(60))
      const preview = await json<DealMergePreview>(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge/preview`, {
          merge_deal_id: merged.id,
        }),
      )
      expect(preview.labels).toBe(40)
      expect(preview.overLimitLabelIds).toEqual(all.slice(100))
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal.labelIds).toEqual(all.slice(0, 100))
      expect(done.overLimitLabelIds).toEqual(all.slice(100))
    })

    it('больше 100 вместе: не поместившиеся метки второй (по порядку справочника) не переносятся и записаны в слияние', async () => {
      const own = await seedLabels('Своя', 99)
      const first = await createLabel(`Друга перша ${++counter}`)
      const second = await createLabel(`Друга друга ${counter}`)
      const third = await createLabel(`Друга третя ${counter}`)
      const { survivor, merged } = await pair()
      await link(survivor.id, own)
      await link(merged.id, [third, own[0] ?? '', second, first])

      // Предпросмотр называет то же, что слияние: перейдёт одна, две не поместятся.
      const preview = await json<DealMergePreview>(
        await call(admin, 'POST', `/v1/deals/${survivor.id}/merge/preview`, {
          merge_deal_id: merged.id,
        }),
      )
      expect(preview.labels).toBe(1)
      expect(preview.overLimitLabelIds).toEqual([second, third])

      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal.labelIds).toEqual([...own, first])
      expect(done.overLimitLabelIds).toEqual([second, third])
      const items = await h.owner
        .selectFrom('merge_moved_item')
        .select(['kind', 'item_id'])
        .where('merge_id', '=', done.merge.id)
        .where('kind', 'like', 'deal_label%')
        .execute()
      expect(items).toEqual(
        expect.arrayContaining([
          { kind: 'deal_label', item_id: first },
          { kind: 'deal_label_over_limit', item_id: second },
          { kind: 'deal_label_over_limit', item_id: third },
        ]),
      )
      expect(items).toHaveLength(3)

      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([])
      expect(back.deal.labelIds).toEqual(own)
      expect(back.mergedDeal.labelIds).toEqual([own[0], first, second, third])
    })

    it('метку, перенесённую слиянием, сняли с оставшейся — откат её пропускает (changed); удалили из справочника — gone', async () => {
      const removed = await createLabel(`Знята ${++counter}`)
      const deleted = await createLabel(`Видалена ${counter}`)
      const { survivor, merged } = await pair()
      await link(merged.id, [removed, deleted])
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect(done.deal.labelIds).toEqual([removed, deleted])

      await h.owner
        .deleteFrom('deal_label_link')
        .where('deal_id', '=', survivor.id)
        .where('label_id', '=', removed)
        .execute()
      await json(await call(admin, 'DELETE', `/v1/deal-labels/${deleted}`))

      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'deal_label', itemId: removed, reason: 'changed' }),
          expect.objectContaining({ kind: 'deal_label', itemId: deleted, reason: 'gone' }),
        ]),
      )
      expect(back.skipped).toHaveLength(2)
      expect(back.mergedDeal.labelIds).toEqual([removed])
    })
  })

  // ---- История -----------------------------------------------------------------------------

  describe('история', () => {
    it('лента и история оставшейся показывают записи второй с пометкой; после отката — только свои', async () => {
      const { survivor, merged } = await pair()
      await json(await call(admin, 'PUT', `/v1/deals/${merged.id}`, { title: 'Слитая нова' }))
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))

      const timeline = await json<TimelinePage>(
        await call(admin, 'GET', `/v1/deals/${survivor.id}/timeline?type=change&limit=200`),
      )
      const fromMerged = timeline.data.filter((item) => item.change?.mergedDealId === merged.id)
      expect(fromMerged.map((item) => item.change?.field)).toEqual(
        expect.arrayContaining(['title', 'mergedIntoId']),
      )
      expect(timeline.data.some((item) => item.change?.field === 'mergedDealId')).toBe(true)
      const history = await json<DealHistoryEntry[]>(
        await call(admin, 'GET', `/v1/deals/${survivor.id}/history?limit=200`),
      )
      expect(history.find((e) => e.field === 'title')).toMatchObject({
        mergedDealId: merged.id,
        after: 'Слитая нова',
      })
      expect(history.find((e) => e.field === 'mergedDealId')).toMatchObject({
        mergedDealId: null,
        after: merged.id,
      })
      // Строки change_log не копируются: у оставшейся своих записей о названии нет.
      const own = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('entity_id', '=', survivor.id)
        .where('field', '=', 'title')
        .execute()
      expect(own).toEqual([])

      await json(await undo(done.merge.id))
      const later = await json<TimelinePage>(
        await call(admin, 'GET', `/v1/deals/${survivor.id}/timeline?type=change&limit=200`),
      )
      expect(later.data.filter((item) => item.change?.mergedDealId !== undefined)).toEqual([])
      const laterHistory = await json<DealHistoryEntry[]>(
        await call(admin, 'GET', `/v1/deals/${survivor.id}/history?limit=200`),
      )
      expect(laterHistory.filter((e) => e.mergedDealId !== null)).toEqual([])
    })
  })

  // ---- Откат -------------------------------------------------------------------------------

  describe('откат', () => {
    it('возвращает ровно перешедшее; добавленное после слияния остаётся; вторая — с прежними этапом, статусом и архивом', async () => {
      const organization = await h.owner
        .insertInto('organization')
        .values({ project_id: projectA, name: 'Ще одна компанія' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const { pipeline, survivor, merged } = await pair({
        merged: { organizationId: organization.id, expectedCloseDate: '2027-05-05' },
      })
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/stage`, { stageId: pipeline.stages[2] }),
      )
      await json(await call(admin, 'POST', `/v1/deals/${merged.id}/win`, {}))
      await json(await call(admin, 'POST', `/v1/deals/${merged.id}/archive`, {}))
      const moving = await createContact('Учасник другої')
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/participants`, {
          contactId: moving.id,
        }),
        201,
      )
      await json(
        await call(admin, 'POST', `/v1/deals/${merged.id}/products`, {
          productId: product,
          quantity: 2,
          unitPrice: 9,
        }),
        201,
      )
      const note = await addNote(merged.id, 'Своя нотатка другої')
      const file = await insertFile(merged.id, 'рахунок.txt')
      const before = await json<DealView>(await call(admin, 'GET', `/v1/deals/${merged.id}`))

      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const laterNote = await addNote(survivor.id, 'Після злиття')
      // Дату, поставленную слиянием, поменяли после него: откат её не трогает.
      await json(
        await call(admin, 'PUT', `/v1/deals/${survivor.id}`, { expectedCloseDate: '2027-06-06' }),
      )

      const back = await json<DealUndoResult>(await undo(done.merge.id))
      expect(back.skipped).toEqual([
        expect.objectContaining({ kind: 'field', field: 'expectedCloseDate', reason: 'changed' }),
      ])
      expect(back.mergedDeal).toEqual({ ...before, updatedAt: expect.any(String) })
      expect(back.deal).toMatchObject({
        organizationId: null,
        expectedCloseDate: '2027-06-06',
        products: [],
        participants: [],
      })
      expect(await rowsOf('note', survivor.id)).toEqual([laterNote.id])
      expect(await rowsOf('note', merged.id)).toEqual([note.id])
      expect(await rowsOf('file', merged.id)).toEqual([file.id])
      expect(back.merge.undoneAt).toEqual(expect.any(String))
      expect((await json<DealView>(await call(admin, 'GET', `/v1/deals/${merged.id}`))).id).toBe(
        merged.id,
      )
      const twice = await undo(done.merge.id)
      expect(twice.status).toBe(409)
      expect(await problemOf(twice)).toEqual({ code: 'MERGE_ALREADY_UNDONE' })
    })

    it('откат, который даёт вторую открытую сделку контакта в воронке, проходит (тикет crm-deals/17)', async () => {
      const { pipeline, survivor, merged } = await pair()
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const fresh = await createDeal({
        pipelineId: pipeline.id,
        contactId: merged.primaryContactId,
      })
      await json(await undo(done.merge.id))
      const open = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('primary_contact_id', '=', merged.primaryContactId)
        .where('status', '=', 'open')
        .where('merged_into_id', 'is', null)
        .orderBy('id')
        .execute()
      expect(open.map((deal) => deal.id)).toEqual([merged.id, fresh.id].sort())
    })

    it('оставшаяся в корзине — 409; после восстановления откат проходит', async () => {
      const { survivor, merged } = await pair()
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      expect((await call(admin, 'DELETE', `/v1/deals/${survivor.id}`)).status).toBe(204)
      const refused = await undo(done.merge.id)
      expect(refused.status).toBe(409)
      expect(await problemOf(refused)).toEqual({ code: 'MERGE_UNDO_SURVIVOR_TRASHED' })
      await json(await call(admin, 'POST', `/v1/deals/${survivor.id}/restore`))
      await json(await undo(done.merge.id))
    })

    it('слияния в карточке оставшейся: можно откатить — в списке, откаченное — нет', async () => {
      const { survivor, merged } = await pair()
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const list = await json<{ id: string; mergedDeal: { id: string; title: string } }[]>(
        await call(admin, 'GET', `/v1/deals/${survivor.id}/merges`),
      )
      expect(list).toEqual([
        expect.objectContaining({
          id: done.merge.id,
          mergedDeal: { id: merged.id, title: 'Слитая' },
        }),
      ])
      await json(await undo(done.merge.id))
      expect(await json(await call(admin, 'GET', `/v1/deals/${survivor.id}/merges`))).toEqual([])
    })
  })

  // ---- События и журнал --------------------------------------------------------------------

  describe('события и журнал', () => {
    it('по одному deal.merged и deal.unmerged, тела проходят схему; журнал и история обеих сделок', async () => {
      const { survivor, merged } = await pair()
      const done = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      await json(await undo(done.merge.id))
      for (const type of ['deal.merged', 'deal.unmerged'] as const) {
        const rows = await events(type, survivor.id)
        expect(rows).toHaveLength(1)
        const body = rows[0]?.body as { data: Record<string, unknown> }
        expect(eventBodyProblem(body)).toBeNull()
        expect(body.data).toMatchObject({ deal_id: survivor.id, merged_deal_id: merged.id })
      }
      const audit = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'details'])
        .where('entity_id', '=', survivor.id)
        .orderBy('occurred_at')
        .execute()
      expect(audit.map((a) => a.action)).toEqual(['deal.merged', 'deal.unmerged'])
      expect(audit[0]).toMatchObject({
        actor_id: admin.id,
        details: { mergeId: done.merge.id, mergedDealId: merged.id },
      })
      const history = async (id: string) =>
        (
          await h.owner
            .selectFrom('change_log')
            .select(['field', 'before', 'after'])
            .where('entity_id', '=', id)
            .where('field', 'in', ['mergedDealId', 'mergedIntoId'])
            .orderBy('occurred_at')
            .orderBy('id')
            .execute()
        ).map(({ field, before, after }) => ({ field, before, after }))
      expect(await history(survivor.id)).toEqual([
        { field: 'mergedDealId', before: null, after: merged.id },
        { field: 'mergedDealId', before: merged.id, after: null },
      ])
      expect(await history(merged.id)).toEqual([
        { field: 'mergedIntoId', before: null, after: survivor.id },
        { field: 'mergedIntoId', before: survivor.id, after: null },
      ])
    })

    it('упавшее слияние не оставляет ни переноса, ни записи слияния, ни события', async () => {
      const { survivor, merged } = await pair()
      const note = await addNote(merged.id, 'Лишається')
      await sql`
        create function test_fail_merge() returns trigger language plpgsql as $$
        begin raise exception 'слияние сломано тестом'; end $$
      `.execute(h.owner)
      await sql`
        create trigger fail_merge before insert on merge_record
          for each row execute function test_fail_merge()
      `.execute(h.owner)
      try {
        expect((await merge(survivor.id, merged.id)).status).toBe(500)
      } finally {
        await sql`drop trigger fail_merge on merge_record`.execute(h.owner)
        await sql`drop function test_fail_merge()`.execute(h.owner)
      }
      expect(await rowsOf('note', merged.id)).toEqual([note.id])
      expect(
        await h.owner
          .selectFrom('deal')
          .select('merged_into_id')
          .where('id', '=', merged.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ merged_into_id: null })
      expect(await events('deal.merged', survivor.id)).toEqual([])
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('id')
          .where('survivor_id', '=', survivor.id)
          .execute(),
      ).toEqual([])
    })
  })

  // ---- Окончательное удаление --------------------------------------------------------------

  describe('корзина', () => {
    it('окончательное удаление оставшейся удаляет и слитые в неё сделки, их историю и записи слияний', async () => {
      const pipeline = await createPipeline()
      const [s, m, deeper] = await Promise.all(
        ['Корінь', 'Злита', 'Глибше'].map(async (name) =>
          createDeal({ pipelineId: pipeline.id, contactId: (await createContact(name)).id }),
        ),
      )
      if (!s || !m || !deeper) throw new Error('сделок нет')
      await json(await merge(m.id, deeper.id))
      await json(await merge(s.id, m.id))
      expect((await call(admin, 'DELETE', `/v1/deals/${s.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/deals/${s.id}/permanent`)).status).toBe(204)
      const ids = [s.id, m.id, deeper.id]
      expect(
        await h.owner.selectFrom('deal').select('id').where('id', 'in', ids).execute(),
      ).toEqual([])
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('id')
          .where('survivor_id', 'in', ids)
          .execute(),
      ).toEqual([])
      expect(
        await h.owner
          .selectFrom('change_log')
          .select('id')
          .where('entity_type', '=', 'deal')
          .where('entity_id', 'in', ids)
          .execute(),
      ).toEqual([])
    })

    /** Основной контакт сделок `ids`, прочитанный мимо API: id сделки → id контакта. */
    async function primaryOf(ids: readonly string[]) {
      const rows = await h.owner
        .selectFrom('deal')
        .select(['id', 'primary_contact_id'])
        .where('id', 'in', ids)
        .execute()
      return Object.fromEntries(rows.map((row) => [row.id, row.primary_contact_id]))
    }

    it('окончательное удаление контакта: его сделка в корзине и слитая в неё остаются без контакта — 204', async () => {
      const contact = await createContact('Обидві свої')
      // Две сделки одного контакта — в разных воронках: открытая в воронке у него одна.
      const s = await createDeal({ pipelineId: (await createPipeline()).id, contactId: contact.id })
      const m = await createDeal({ pipelineId: (await createPipeline()).id, contactId: contact.id })
      await json(await merge(s.id, m.id))
      expect((await call(admin, 'DELETE', `/v1/deals/${s.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/contacts/${contact.id}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/contacts/${contact.id}/permanent`)).status).toBe(204)
      expect(await primaryOf([s.id, m.id])).toEqual({ [s.id]: null, [m.id]: null })
      expect(
        await h.owner.selectFrom('contact').select('id').where('id', '=', contact.id).execute(),
      ).toEqual([])
    })

    it('окончательное удаление контакта не стирает его сделку, слитую в сделку другого контакта: слияние откатывается', async () => {
      const { survivor, merged } = await pair()
      const result = await json<DealMergeResult>(await merge(survivor.id, merged.id))
      const contactId = merged.primaryContactId
      expect((await call(admin, 'DELETE', `/v1/contacts/${contactId}`)).status).toBe(204)
      expect((await call(admin, 'DELETE', `/v1/contacts/${contactId}/permanent`)).status).toBe(204)
      expect(await primaryOf([merged.id])).toEqual({ [merged.id]: null })
      const undone = await json<DealUndoResult>(await undo(result.merge.id))
      expect(undone.deal.id).toBe(survivor.id)
      expect(undone.mergedDeal).toMatchObject({ id: merged.id, primaryContactId: null })
    })

    it('фоновая очистка корзины стирает контакт со скрытыми сделками, сделки остаются без него', async () => {
      // Отдельный проект: в корзине A лежат контакты и сделки других проверок.
      const project = (await h.createProject(admin, 'Злиття В')).id
      const contact = await createContact('Лише злиті', project)
      const other = await createContact('Інший', project)
      const deal = async (contactId: string) =>
        createDeal({ pipelineId: (await createPipeline(project)).id, contactId }, project)
      const survivor = await deal(other.id)
      // Две скрытые сделки контакта цепочкой: младшая по id слита в оставшуюся другого
      // контакта, старшая — в младшую.
      const [first, second] = [(await deal(contact.id)).id, (await deal(contact.id)).id].sort()
      if (!first || !second) throw new Error('сделок нет')
      await json(await merge(first, second, admin, project))
      await json(await merge(survivor.id, first, admin, project))
      expect(
        (await call(admin, 'DELETE', `/v1/contacts/${contact.id}`, undefined, project)).status,
      ).toBe(204)
      const deleted = await withProject(h.appDb, project, (trx) =>
        CONTACT_PURGER.purgeExpired(trx, new Date(Date.now() + 86_400_000)),
      )
      expect(deleted).toBe(1)
      expect(
        await h.owner.selectFrom('contact').select('id').where('id', '=', contact.id).execute(),
      ).toEqual([])
      expect(await primaryOf([first, second])).toEqual({ [first]: null, [second]: null })
      expect(
        (
          await json<DealView>(
            await call(admin, 'GET', `/v1/deals/${survivor.id}`, undefined, project),
          )
        ).id,
      ).toBe(survivor.id)
    })

    it('фоновая очистка корзины не ждёт видимую сделку контакта: она остаётся без него, с записью в истории', async () => {
      const project = (await h.createProject(admin, 'Злиття Г')).id
      const contact = await createContact('З угодою', project)
      const pipeline = await createPipeline(project)
      const live = await createDeal({ pipelineId: pipeline.id, contactId: contact.id }, project)
      // Контакт в корзине, а сделка — нет (данные до тикета crm-deals/20).
      expect(
        (
          await call(
            admin,
            'DELETE',
            `/v1/contacts/${contact.id}?confirm=${live.id}`,
            undefined,
            project,
          )
        ).status,
      ).toBe(204)
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: null })
        .where('id', '=', live.id)
        .execute()
      const deleted = await withProject(h.appDb, project, (trx) =>
        CONTACT_PURGER.purgeExpired(trx, new Date(Date.now() + 86_400_000)),
      )
      expect(deleted).toBe(1)
      expect(
        await h.owner.selectFrom('contact').select('id').where('id', '=', contact.id).execute(),
      ).toEqual([])
      expect(await primaryOf([live.id])).toEqual({ [live.id]: null })
      const logged = await h.owner
        .selectFrom('change_log')
        .select(['before', 'after', 'actor_id'])
        .where('entity_id', '=', live.id)
        .where('field', '=', 'primaryContactId')
        .execute()
      expect(logged).toEqual([{ before: contact.id, after: null, actor_id: null }])
    })

    it('скрытую сделку напрямую не стереть: API отвечает 404', async () => {
      const { survivor, merged } = await pair()
      await json(await merge(survivor.id, merged.id))
      expect((await call(admin, 'DELETE', `/v1/deals/${merged.id}/permanent`)).status).toBe(404)
      expect((await call(admin, 'DELETE', `/v1/deals/${merged.id}`)).status).toBe(404)
    })
  })

  // ---- Гонки транзакций (расширенная проверка PR #39) ----------------------------------------

  describe('гонки транзакций', () => {
    it('цепочка слияний: оставшаяся слита позже — откат первого слияния 409, время слияний по порядку записи', async () => {
      const pipeline = await createPipeline()
      const deals = await Promise.all(
        ['Гонка 1', 'Гонка 2', 'Гонка 3'].map(async (name) =>
          createDeal({ pipelineId: pipeline.id, contactId: (await createContact(name)).id }),
        ),
      )
      // T — с наименьшим id: слияние «S в T» блокирует T первым и ждёт его, уже начав транзакцию.
      const [t, s, m] = deals.map((d) => d.id).sort()
      if (!t || !s || !m) throw new Error('сделок нет')
      const held = await holdLock(sql`select id from deal where id = ${t} for update`)
      const later = merge(t, s)
      await waitForWaiters(1, 'слияние S в T ждёт T')
      // Первое слияние (M в S) начинается позже, но записывается раньше.
      const first = await json<DealMergeResult>(await merge(s, m))
      await held.release()
      const second = await json<DealMergeResult>(await later)

      const refused = await undo(first.merge.id)
      expect(refused.status).toBe(409)
      expect(await problemOf(refused)).toEqual({
        code: 'MERGE_UNDO_BLOCKED',
        details: { mergeId: second.merge.id },
      })
      expect(Date.parse(second.merge.mergedAt)).toBeGreaterThan(Date.parse(first.merge.mergedAt))
      // Сначала позднее, потом первое — проходит.
      await json(await undo(second.merge.id))
      await json(await undo(first.merge.id))
    })

    it('фоновая очистка корзины не стирает сделку, которую в тот же момент восстановили', async () => {
      // В проекте B: в корзине A лежат сделки других проверок.
      const deal = await createDeal(
        {
          pipelineId: (await createPipeline(projectB)).id,
          contactId: (await createContact('Відновлена', projectB)).id,
        },
        projectB,
      )
      const note = await json<{ id: string }>(
        await call(admin, 'POST', `/v1/deals/${deal.id}/notes`, { text: 'Має вціліти' }, projectB),
        201,
      )
      expect(
        (await call(admin, 'DELETE', `/v1/deals/${deal.id}`, undefined, projectB)).status,
      ).toBe(204)
      // Восстановление встаёт на запись истории (таблица заблокирована), уже держа строку сделки.
      const held = await holdLock(sql`lock table change_log in exclusive mode`)
      const restoring = call(admin, 'POST', `/v1/deals/${deal.id}/restore`, undefined, projectB)
      await waitForWaiters(1, 'восстановление ждёт историю')
      const purging = withProject(h.appDb, projectB, (trx) =>
        DEAL_PURGER.purgeExpired(trx, new Date(Date.now() + 86_400_000)),
      )
      await waitForWaiters(2, 'очистка ждёт строку сделки')
      await held.release()
      await json(await restoring)
      // Очистка пропускает её и доходит до конца. Прежний отказ функции базы (CL001) срывал всю
      // корзину проекта — отменено тикетом crm-deals/27.
      expect(await purging).toBe(0)
      expect(await rowsOf('note', deal.id)).toEqual([note.id])
      expect(
        (
          await json<DealView>(
            await call(admin, 'GET', `/v1/deals/${deal.id}`, undefined, projectB),
          )
        ).id,
      ).toBe(deal.id)
    })

    it('заметка, файл, строка товара и участник, добавленные ко второй сделке во время слияния, не остаются у скрытой', async () => {
      const { survivor, merged } = await pair()
      const participant = await createContact('Під час злиття')
      const storedBefore = await storedFiles()
      // Слияние встаёт на запись события (таблица заблокирована), уже держа обе сделки.
      const held = await holdLock(sql`lock table webhook_event in exclusive mode`)
      const merging = merge(survivor.id, merged.id)
      await waitForWaiters(1, 'слияние ждёт запись события')
      const uploader: Target = {
        request: (input, init) => {
          const headers = new Headers(init.headers)
          headers.set('content-type', 'application/octet-stream')
          return app.request(input, { ...init, headers, body: new TextEncoder().encode('abc') })
        },
      }
      const during = [
        call(admin, 'POST', `/v1/deals/${merged.id}/notes`, { text: 'Під час' }),
        admin.call(uploader, 'POST', `/v1/deals/${merged.id}/files?name=pid-chas.txt`, {
          project: projectA,
        }),
        call(admin, 'POST', `/v1/deals/${merged.id}/products`, { productId: product, quantity: 1 }),
        call(admin, 'POST', `/v1/deals/${merged.id}/participants`, {
          contactId: participant.id,
        }),
      ]
      await waitForWaiters(5, 'добавления ждут сделку')
      await held.release()
      await json(await merging)
      for (const res of await Promise.all(during)) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      }
      for (const table of ['note', 'file', 'deal_product', 'deal_participant'] as const) {
        expect(await rowsOf(table, merged.id)).toEqual([])
      }
      // Загрузка положила тело в хранилище до повторной проверки — после отказа его там нет.
      expect(await storedFiles()).toEqual(storedBefore)
    })

    it('правка сделки не ждёт загрузку файла, пока идёт тело: файл после правки — 201', async () => {
      const { merged: deal } = await pair()
      const upload = pausedUpload(deal.id, 'potik.txt')
      await upload.reading
      const edit = call(admin, 'PATCH', `/v1/deals/${deal.id}`, { title: 'Під час завантаження' })
      try {
        // Ранняя блокировка FOR SHARE держала бы правку (FOR UPDATE) до конца потока.
        const edited = await within(edit, 5_000)
        expect(edited, 'правка сделки ждала конца потока файла').not.toBeNull()
        expect((await json<DealView>(edited as Response)).title).toBe('Під час завантаження')
      } finally {
        upload.resume()
        await Promise.allSettled([edit, upload.response])
      }
      const file = await json<{ id: string; size: number }>(await upload.response, 201)
      expect(file.size).toBe(SNIFF_BYTES + 16)
      expect(await rowsOf('file', deal.id)).toEqual([file.id])
    })

    it('сделку убрали в корзину, пока шло тело файла: загрузка — 404, ни строки, ни файла в хранилище', async () => {
      const { merged: deal } = await pair()
      const storedBefore = await storedFiles()
      const upload = pausedUpload(deal.id, 'u-koshyk.txt')
      await upload.reading
      const trash = call(admin, 'DELETE', `/v1/deals/${deal.id}`)
      try {
        const trashed = await within(trash, 5_000)
        expect(trashed, 'корзина ждала конца потока файла').not.toBeNull()
        expect(trashed?.status).toBe(204)
      } finally {
        upload.resume()
        await Promise.allSettled([trash, upload.response])
      }
      const res = await upload.response
      expect(res.status).toBe(404)
      expect(await problemOf(res)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect(await rowsOf('file', deal.id)).toEqual([])
      expect(await storedFiles()).toEqual(storedBefore)
    })
  })
})
