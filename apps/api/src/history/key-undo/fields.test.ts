import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import {
  fullPermissions,
  type UndoPreview,
  type UndoPreviewField,
  type UndoReportItem,
} from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import { recordChanges } from '../../change-log/record.ts'
import type { PipelineAggregates } from '../../deals/board.ts'
import type { DealView } from '../../deals/store.ts'
import { DUPLICATE_SCAN_QUEUE } from '../../duplicates/queue.ts'
import type { SearchResponse } from '../../search/search.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import { closeOperation, describeOperation } from '../operation.ts'
import type { UndoProgress } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import { previewUndo, type UndoStarted } from '../undo/engine.ts'
import type { UndoEntityHandler } from '../undo/registry.ts'

// Отмена изменений ключа API возвращает название, сумму и валюту сделки, имя и фамилию контакта
// (тикет crm-history/15) — через маршруты, исполнитель массовых операций и общий реестр отката, на
// настоящем PostgreSQL ролью приложения; проверки — служебным подключением. Имена и названия —
// выдуманные. У каждого теста свой ключ: периоды не смешиваются.

type Entity = 'deal' | 'contact'

/** Поле: столбец, значение до ключа, два значения ключа и значение человека. */
interface Case {
  entity: Entity
  field: string
  column: string
  base: string | number
  keyed: [string | number, string | number]
  human: string | number
}

const CASES: Case[] = [
  {
    entity: 'deal',
    field: 'title',
    column: 'title',
    base: 'Курс для Олени',
    keyed: ['Збій 1', 'Збій 2'],
    human: 'Курс для Марії',
  },
  {
    entity: 'deal',
    field: 'amount',
    column: 'amount',
    base: 100.5,
    keyed: [200, 300],
    human: 400,
  },
  {
    entity: 'deal',
    field: 'currency',
    column: 'currency',
    base: 'EUR',
    keyed: ['UAH', 'USD'],
    human: 'USD',
  },
  {
    entity: 'contact',
    field: 'firstName',
    column: 'first_name',
    base: 'Олена',
    keyed: ['Збій', 'Помилка'],
    human: 'Марія',
  },
  {
    entity: 'contact',
    field: 'lastName',
    column: 'last_name',
    base: 'Вигадана',
    keyed: ['Збійна', 'Помилкова'],
    human: 'Вигаданенко',
  },
]

describe('отмена изменений ключа: название и сумма сделки, имена контакта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: { id: string; stage: string }
  let role: string
  let product: string
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_key_undo_fields')
    actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions,
        enqueue: async (_trx, message) => {
          queued.push(message)
        },
      },
    })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Поля')).id
    role = await createRole(h, project, fullPermissions())
    pipeline = await createPipeline()
    product = (
      await h.owner
        .insertInto('product')
        .values({ project_id: project, name: 'Курс вигаданий', price_eur: 50 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline() {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `f${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  /** Сделка и её контакт служебным подключением: операций не оставляют. */
  async function seed(place = pipeline): Promise<Record<Entity, string>> {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: 'Олена', last_name: 'Вигадана' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: 'Курс для Олени',
        amount: 100.5,
        currency: 'EUR',
        pipeline_id: place.id,
        stage_id: place.stage,
        owner_id: admin.id,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { deal: deal.id, contact: contact.id }
  }

  const newKey = () => createApiKey(h, admin, project, role)

  async function patch(
    who: KeyClient | SignedInUser,
    entity: Entity,
    id: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const res = await who.call(app, 'PATCH', `/v1/${entity}s/${id}`, { project, body })
    expect(res.status, await res.text()).toBe(200)
  }

  const row = async (entity: Entity, id: string): Promise<Record<string, unknown>> => {
    const { rows } = await sql<Record<string, unknown>>`
      select * from ${sql.table(entity)} where id = ${id}
    `.execute(h.owner)
    const found = rows[0] ?? {}
    return 'amount' in found ? { ...found, amount: Number(found.amount) } : found
  }

  const started = () => new Date(Date.now() - 1000)
  const later = () => new Date(Date.now() + 60_000)
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

  const undoCall = (key: KeyClient, from: Date, to: Date, path: 'undo' | 'undo/preview') =>
    admin.call(app, 'POST', `/v1/api-keys/${key.id}/${path}`, {
      project,
      body: { from: from.toISOString(), to: to.toISOString() },
    })

  const preview = async (key: KeyClient, from: Date, to: Date = later()) =>
    json<UndoPreview>(await undoCall(key, from, to, 'undo/preview'))

  const start = async (key: KeyClient, from: Date, to: Date = later()) =>
    json<UndoStarted>(await undoCall(key, from, to, 'undo'), 202)

  async function run(job: UndoStarted): Promise<UndoProgress> {
    const message = queued.find((m) => m.bulkJobId === job.bulkJobId)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 10 })
    return json<UndoProgress>(
      await admin.call(app, 'GET', `/v1/history/undos/${job.undoId}?limit=200`, { project }),
    )
  }

  const undo = async (key: KeyClient, from: Date, to: Date = later()) =>
    run(await start(key, from, to))

  const itemOf = (items: readonly UndoReportItem[], id: string, field: string | null) =>
    items.find((item) => item.entityId === id && item.field === field)

  const changeOf = (counts: UndoPreview, id: string, field: string) =>
    counts.changes?.rows.find((r) => r.entityId === id && r.field === field) as UndoPreviewField

  const historyOf = (id: string, field: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['before', 'after', 'actor_id', 'actor_api_key_id', 'operation_id'])
      .where('entity_id', '=', id)
      .where('field', '=', field)
      .orderBy('recorded_at')
      .execute()

  describe.each(CASES)('$entity.$field', ({ entity, field, column, base, keyed, human }) => {
    it('ключ менял дважды — вернулось значение до первого изменения; предпросмотр «было — станет»; в истории — кто отменил; повтор ничего не меняет', async () => {
      const key = await newKey()
      const id = (await seed())[entity]
      const from = started()
      await patch(key, entity, id, { [field]: keyed[0] })
      await patch(key, entity, id, { [field]: keyed[1] })

      const counts = await preview(key, from)
      expect((await row(entity, id))[column]).toBe(keyed[1])
      expect(counts.fields).toEqual({ reverted: 1, skipped: 0 })
      expect(counts.changes).toEqual({
        total: 1,
        rows: [
          expect.objectContaining({
            entityType: entity,
            entityId: id,
            field,
            outcome: 'reverted',
            reason: null,
            title: expect.any(String),
            change: { from: keyed[1], to: base },
          }),
        ],
      })

      const job = await start(key, from)
      const report = await run(job)
      expect((await row(entity, id))[column]).toBe(base)
      expect(itemOf(report.items, id, field)).toMatchObject({ outcome: 'reverted', reason: null })
      expect(report.counts.fields).toEqual({ reverted: 1, skipped: 0 })
      const history = await historyOf(id, field)
      expect(history).toHaveLength(3)
      expect(history.at(-1)).toEqual({
        before: keyed[1],
        after: base,
        actor_id: admin.id,
        actor_api_key_id: null,
        operation_id: job.undoId,
      })

      // Второй запуск — нечего; повтор той же задачи — без новых записей.
      const again = await undoCall(key, from, later(), 'undo')
      expect((await json<{ code: string }>(again, 409)).code).toBe('NOTHING_TO_UNDO')
      await run(job)
      expect(await historyOf(id, field)).toEqual(history)
      expect((await row(entity, id))[column]).toBe(base)
    })

    it('после ключа (и между его изменениями) меняли человек, другой ключ, он же вне периода — не тронуто, «змінено пізніше» в предпросмотре и отчёте', async () => {
      const key = await newKey()
      const other = await newKey()
      const [byHuman, byOther, between, bySelf] = [
        (await seed())[entity],
        (await seed())[entity],
        (await seed())[entity],
        (await seed())[entity],
      ]
      const from = started()
      for (const id of [byHuman, byOther, between, bySelf]) {
        await patch(key, entity, id, { [field]: keyed[0] })
      }
      await patch(admin, entity, byHuman, { [field]: human })
      await patch(other, entity, byOther, { [field]: human })
      await patch(admin, entity, between, { [field]: human })
      await patch(key, entity, between, { [field]: keyed[0] })
      await pause()
      const to = new Date()
      await pause()
      await patch(key, entity, bySelf, { [field]: keyed[1] })

      const counts = await preview(key, from, to)
      const report = await undo(key, from, to)

      const expected = [
        { id: byHuman, value: human, edit: { actorId: admin.id, apiKeyId: null } },
        { id: byOther, value: human, edit: { actorId: null, apiKeyId: other.id } },
        { id: between, value: keyed[0], edit: { actorId: admin.id, apiKeyId: null } },
        { id: bySelf, value: keyed[1], edit: { actorId: null, apiKeyId: key.id } },
      ]
      expect(counts.skipped.CHANGED_AFTER).toBe(4)
      expect(report.counts.fields).toEqual({ reverted: 0, skipped: 4 })
      for (const { id, value, edit } of expected) {
        expect((await row(entity, id))[column]).toBe(value)
        const skipped = {
          outcome: 'skipped',
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining(edit),
        }
        expect(changeOf(counts, id, field)).toMatchObject({ ...skipped, change: null })
        expect(itemOf(report.items, id, field)).toMatchObject(skipped)
      }
    })

    it('запись в корзине и запись вне прав не тронуты; в зеркале Pipedrive — 409 на предпросмотр и запуск', async () => {
      const key = await newKey()
      const [trashed, denied] = [(await seed())[entity], (await seed())[entity]]
      const from = started()
      await patch(key, entity, trashed, { [field]: keyed[0] })
      await patch(key, entity, denied, { [field]: keyed[0] })

      const mirror = (on: boolean) =>
        h.owner
          .updateTable('project')
          .set({ pipedrive_mirror: on })
          .where('id', '=', project)
          .execute()
      await mirror(true)
      try {
        for (const path of ['undo/preview', 'undo'] as const) {
          const res = await undoCall(key, from, later(), path)
          expect((await json<{ code: string }>(res, 409)).code).toBe('PROJECT_MIRROR_READ_ONLY')
        }
      } finally {
        await mirror(false)
      }

      await sql`update ${sql.table(entity)} set deleted_at = now() where id = ${trashed}`.execute(
        h.owner,
      )
      // Право отняли после запуска: администратор стал менеджером, запись — не его.
      const second = await h.signIn('user')
      await h.addMember(project, second.id, 'admin')
      const job = await json<UndoStarted>(
        await second.call(app, 'POST', `/v1/api-keys/${key.id}/undo`, {
          project,
          body: { from: from.toISOString(), to: later().toISOString() },
        }),
        202,
      )
      expect(job.preview.skipped.TRASHED_AFTER).toBe(1)
      await h.owner
        .updateTable('project_member')
        .set({
          role_id: h.owner
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project)
            .where('template_key', '=', 'manager'),
        })
        .where('user_id', '=', second.id)
        .execute()
      const report = await run(job)

      expect(itemOf(report.items, denied, null)).toMatchObject({ reason: 'NO_PERMISSION' })
      for (const id of [trashed, denied]) {
        expect((await row(entity, id))[column]).toBe(keyed[0])
        expect(await historyOf(id, field)).toHaveLength(1)
      }
    })
  })

  it('в корзине — «видалено після операції», без значений в предпросмотре', async () => {
    const key = await newKey()
    const { deal, contact } = await seed()
    const from = started()
    await patch(key, 'deal', deal, { title: 'Збій' })
    await patch(key, 'contact', contact, { firstName: 'Збій' })
    for (const [table, id] of [
      ['deal', deal],
      ['contact', contact],
    ] as const) {
      await sql`update ${sql.table(table)} set deleted_at = now() where id = ${id}`.execute(h.owner)
    }
    const counts = await preview(key, from)
    expect(counts.changes).toBeUndefined()
    const report = await undo(key, from)
    expect(itemOf(report.items, deal, null)).toMatchObject({ reason: 'TRASHED_AFTER' })
    expect(itemOf(report.items, contact, null)).toMatchObject({ reason: 'TRASHED_AFTER' })
    expect((await row('deal', deal)).title).toBe('Збій')
  })

  describe('сумма и валюта — одна пара', () => {
    it('ключ менял обе — вернулись обе; одну из них потом менял человек — обе как есть, даже если вторую ключ не менял', async () => {
      const key = await newKey()
      const [both, amountLater, currencyLater] = [
        (await seed()).deal,
        (await seed()).deal,
        (await seed()).deal,
      ]
      const from = started()
      await patch(key, 'deal', both, { amount: 900, currency: 'UAH' })
      await patch(key, 'deal', amountLater, { amount: 900, currency: 'UAH', title: 'Збій' })
      await patch(key, 'deal', currencyLater, { amount: 900 })
      await patch(admin, 'deal', amountLater, { amount: 950 })
      await patch(admin, 'deal', currencyLater, { currency: 'USD' })

      const counts = await preview(key, from)
      const report = await undo(key, from)

      expect(await row('deal', both)).toMatchObject({ amount: 100.5, currency: 'EUR' })
      expect(await row('deal', amountLater)).toMatchObject({
        amount: 950,
        currency: 'UAH',
        title: 'Курс для Олени',
      })
      expect(await row('deal', currencyLater)).toMatchObject({ amount: 900, currency: 'USD' })
      for (const [id, field] of [
        [amountLater, 'amount'],
        [amountLater, 'currency'],
        [currencyLater, 'amount'],
      ] as const) {
        const skipped = {
          reason: 'CHANGED_AFTER',
          laterEdit: expect.objectContaining({ actorId: admin.id }),
        }
        expect(changeOf(counts, id, field)).toMatchObject(skipped)
        expect(itemOf(report.items, id, field)).toMatchObject(skipped)
      }
      expect(report.counts.fields).toEqual(counts.fields)
    })

    it('человек между изменениями ключа вернул паре прежние значения — вернулись обе; прежнюю сумму, но другую валюту — обе как есть', async () => {
      const key = await newKey()
      const [back, partly, untouched] = [
        (await seed()).deal,
        (await seed()).deal,
        (await seed()).deal,
      ]
      const from = started()
      for (const id of [back, partly]) {
        await patch(key, 'deal', id, { amount: 900, currency: 'UAH' })
      }
      await patch(admin, 'deal', back, { amount: 100.5, currency: 'EUR' })
      await patch(key, 'deal', back, { currency: 'USD' })
      await patch(admin, 'deal', partly, { amount: 100.5, currency: 'USD' })
      await patch(key, 'deal', partly, { amount: 800 })
      // Валюту человек сменил раньше, чем её тронул ключ, а потом вернул ту, что была до ключа.
      await patch(key, 'deal', untouched, { amount: 900 })
      await patch(admin, 'deal', untouched, { currency: 'USD' })
      await patch(key, 'deal', untouched, { currency: 'UAH' })
      await patch(admin, 'deal', untouched, { currency: 'EUR' })
      await patch(key, 'deal', untouched, { currency: 'UAH' })

      const report = await undo(key, from)

      for (const id of [back, untouched]) {
        expect(await row('deal', id)).toMatchObject({ amount: 100.5, currency: 'EUR' })
      }
      expect(await row('deal', partly)).toMatchObject({ amount: 800, currency: 'USD' })
      for (const field of ['amount', 'currency']) {
        expect(itemOf(report.items, partly, field)).toMatchObject({ reason: 'CHANGED_AFTER' })
      }
    })

    it('одну из пары записали мимо истории — не тронуты обе', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { amount: 900, currency: 'UAH' })
      await sql`update deal set currency = 'USD' where id = ${deal}`.execute(h.owner)
      const report = await undo(key, from)
      expect(await row('deal', deal)).toMatchObject({ amount: 900, currency: 'USD' })
      for (const field of ['amount', 'currency']) {
        expect(itemOf(report.items, deal, field)).toMatchObject({
          reason: 'CHANGED_AFTER',
          laterEdit: null,
        })
      }
    })

    it('ключ вернул сумму сам, а валюту оставил: валюта вернулась, сумма — вернувшаяся без записи', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { amount: 900, currency: 'UAH' })
      await patch(key, 'deal', deal, { amount: 100.5 })
      const report = await undo(key, from)
      expect(await row('deal', deal)).toMatchObject({ amount: 100.5, currency: 'EUR' })
      expect(report.counts.fields).toEqual({ reverted: 2, skipped: 0 })
      expect(await historyOf(deal, 'amount')).toHaveLength(2)
    })

    it('у сделки есть строки товаров — сумма и валюта пропущены с причиной, название вернулось; строка самого ключа убрана — сумма вернулась', async () => {
      const key = await newKey()
      const [kept, removed] = [(await seed()).deal, (await seed()).deal]
      const addLine = async (who: KeyClient | SignedInUser, deal: string) =>
        json<DealView>(
          await who.call(app, 'POST', `/v1/deals/${deal}/products`, {
            project,
            body: { productId: product, quantity: 2 },
          }),
          201,
        )
      await addLine(admin, kept)
      const from = started()
      await patch(key, 'deal', kept, { title: 'Збій', amount: 900 })
      await addLine(key, removed)
      await patch(key, 'deal', removed, { amount: 900, currency: 'UAH' })

      const counts = await preview(key, from)
      const report = await undo(key, from)

      expect(await row('deal', kept)).toMatchObject({ title: 'Курс для Олени', amount: 900 })
      const refused = { outcome: 'skipped', reason: 'REFUSED', detail: 'DEAL_HAS_PRODUCTS' }
      expect(changeOf(counts, kept, 'amount')).toMatchObject({ ...refused, change: null })
      expect(itemOf(report.items, kept, 'amount')).toMatchObject(refused)
      expect(await row('deal', removed)).toMatchObject({ amount: 100.5, currency: 'EUR' })
      expect(changeOf(counts, removed, 'amount')).toMatchObject({
        change: { from: 900, to: 100.5 },
      })
      expect(report.counts.fields).toEqual(counts.fields)
    })

    /** Удаление строк сделки `deal` ломается: `body` — что делает триггер базы; ответ — убрать его. */
    async function breakLineDelete(deal: string, body: string): Promise<() => Promise<void>> {
      const name = `break_line_${++counter}`
      await sql
        .raw(`create function ${name}() returns trigger language plpgsql as $$ begin
          if old.deal_id = '${deal}' then ${body}; end if; return old; end $$`)
        .execute(h.owner)
      await sql
        .raw(`create trigger ${name} before delete on deal_product
          for each row execute function ${name}()`)
        .execute(h.owner)
      return async () => {
        await sql.raw(`drop function ${name}() cascade`).execute(h.owner)
      }
    }
    const REFUSAL = "raise exception 'отказ базы' using errcode = '23514'"

    /** Ключ добавил в сделку строку товара; id строки. */
    async function keyLine(key: KeyClient, deal: string): Promise<string> {
      const res = await key.call(app, 'POST', `/v1/deals/${deal}/products`, {
        project,
        body: { productId: product, quantity: 1 },
      })
      return (await json<DealView>(res, 201)).products[0]?.id ?? ''
    }

    it('удаление строки ключа получило отказ базы: строка осталась — сумма и валюта не тронуты с причиной, повторный запуск — 409', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      const line = await keyLine(key, deal)
      await patch(key, 'deal', deal, { title: 'Збій', amount: 900, currency: 'UAH' })
      const repair = await breakLineDelete(deal, REFUSAL)
      let report: UndoProgress
      try {
        report = await undo(key, from)
      } finally {
        await repair()
      }

      expect(itemOf(report.items, line, null)).toMatchObject({
        reason: 'REFUSED',
        detail: 'DB_23514',
      })
      for (const field of ['amount', 'currency']) {
        expect(itemOf(report.items, deal, field)).toMatchObject({
          outcome: 'skipped',
          reason: 'REFUSED',
          detail: 'DEAL_HAS_PRODUCTS',
        })
        expect(await historyOf(deal, field)).toHaveLength(1)
      }
      const kept = { title: 'Курс для Олени', amount: 900, currency: 'UAH' }
      expect(await row('deal', deal)).toMatchObject(kept)

      const again = await undoCall(key, from, later(), 'undo')
      expect((await json<{ code: string }>(again, 409)).code).toBe('NOTHING_TO_UNDO')
      expect(await row('deal', deal)).toMatchObject(kept)
    })

    it('отмена оборвалась на удалении строки и продолжена: строка убрана со второго раза — сумма и валюта вернулись', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      const line = await keyLine(key, deal)
      await patch(key, 'deal', deal, { amount: 900, currency: 'UAH' })
      const job = await start(key, from)
      const repair = await breakLineDelete(deal, 'perform pg_terminate_backend(pg_backend_pid())')
      try {
        await expect(run(job)).rejects.toThrow()
      } finally {
        await repair()
      }
      expect(await row('deal', deal)).toMatchObject({ amount: 900, currency: 'UAH' })

      const report = await run(job)
      expect(itemOf(report.items, line, null)).toMatchObject({ outcome: 'reverted' })
      expect(report.counts.fields).toMatchObject({ reverted: 2 })
      expect(await row('deal', deal)).toMatchObject({ amount: 100.5, currency: 'EUR' })
    })

    it('строка ключа осталась после отказа в одной отмене; её убрали — следующая отмена, за период суммы, сумму возвращает', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      const line = await keyLine(key, deal)
      await pause()
      const middle = new Date()
      await pause()
      await patch(key, 'deal', deal, { amount: 900 })
      const repair = await breakLineDelete(deal, REFUSAL)
      try {
        const report = await undo(key, from, middle)
        expect(itemOf(report.items, line, null)).toMatchObject({ detail: 'DB_23514' })
      } finally {
        await repair()
      }
      expect(changeOf(await preview(key, middle), deal, 'amount')).toMatchObject({
        detail: 'DEAL_HAS_PRODUCTS',
      })

      const removed = await admin.call(app, 'DELETE', `/v1/deals/${deal}/products/${line}`, {
        project,
      })
      expect(removed.status).toBe(204)
      const report = await undo(key, middle)
      expect(itemOf(report.items, deal, 'amount')).toMatchObject({ outcome: 'reverted' })
      expect((await row('deal', deal)).amount).toBe(100.5)
    })

    it('ключ менял только сумму, а валюту записали мимо истории: разошлась со своей последней строкой — сумма не тронута; совпала — вернулась', async () => {
      const key = await newKey()
      const [silent, same] = [(await seed()).deal, (await seed()).deal]
      for (const id of [silent, same]) {
        await patch(admin, 'deal', id, { currency: 'USD' })
        await patch(admin, 'deal', id, { currency: 'UAH' })
      }
      const from = started()
      await pause()
      for (const id of [silent, same]) await patch(key, 'deal', id, { amount: 900 })
      await sql`update deal set currency = 'USD' where id = ${silent}`.execute(h.owner)

      const counts = await preview(key, from)
      const report = await undo(key, from)

      const skipped = { reason: 'CHANGED_AFTER', laterEdit: null }
      expect(changeOf(counts, silent, 'amount')).toMatchObject({ ...skipped, change: null })
      expect(itemOf(report.items, silent, 'amount')).toMatchObject(skipped)
      expect(itemOf(report.items, silent, 'currency')).toBeUndefined()
      expect(await row('deal', silent)).toMatchObject({ amount: 900, currency: 'USD' })
      expect(await row('deal', same)).toMatchObject({ amount: 100.5, currency: 'UAH' })
    })

    it('строку ключа потом правил человек: она остаётся, и сумма не возвращается — в предпросмотре и в отчёте', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      const view = await json<DealView>(
        await key.call(app, 'POST', `/v1/deals/${deal}/products`, {
          project,
          body: { productId: product, quantity: 1 },
        }),
        201,
      )
      await patch(key, 'deal', deal, { amount: 900 })
      const line = view.products[0]?.id ?? ''
      const edited = await admin.call(app, 'PUT', `/v1/deals/${deal}/products/${line}`, {
        project,
        body: { quantity: 3 },
      })
      expect(edited.status, await edited.text()).toBe(200)
      const counts = await preview(key, from)
      const report = await undo(key, from)
      expect(changeOf(counts, deal, 'amount')).toMatchObject({ detail: 'DEAL_HAS_PRODUCTS' })
      expect(itemOf(report.items, deal, 'amount')).toMatchObject({ detail: 'DEAL_HAS_PRODUCTS' })
      expect((await row('deal', deal)).amount).toBe(900)
    })
  })

  describe('история и значения', () => {
    it('прежнего значения в истории нет или оно не годится — поле не тронуто с причиной; значение, записанное мимо истории, — «змінено пізніше» без автора', async () => {
      const key = await newKey()
      const [lost, invalid, silent] = [
        (await seed()).deal,
        (await seed()).deal,
        (await seed()).deal,
      ]
      const { contact } = await seed()
      const from = started()
      for (const id of [lost, invalid, silent]) await patch(key, 'deal', id, { title: 'Збій' })
      await patch(key, 'contact', contact, { lastName: 'Збій' })
      await sql`update change_log set before = null where entity_id in (${lost}, ${contact})`.execute(
        h.owner,
      )
      await sql`update change_log set before = '""'::jsonb where entity_id = ${invalid}`.execute(
        h.owner,
      )
      await sql`update deal set title = 'Із синхронізації' where id = ${silent}`.execute(h.owner)

      const counts = await preview(key, from)
      const report = await undo(key, from)

      for (const source of [counts.changes?.rows ?? [], report.items]) {
        expect(itemOf(source, lost, 'title')).toMatchObject({ reason: 'NOT_UNDOABLE' })
        expect(itemOf(source, contact, 'lastName')).toMatchObject({ reason: 'NOT_UNDOABLE' })
        expect(itemOf(source, invalid, 'title')).toMatchObject({
          reason: 'REFUSED',
          detail: 'INVALID_VALUE',
        })
        expect(itemOf(source, silent, 'title')).toMatchObject({
          reason: 'CHANGED_AFTER',
          laterEdit: null,
        })
      }
      expect((await row('deal', lost)).title).toBe('Збій')
      expect((await row('contact', contact)).last_name).toBe('Збій')
      expect((await row('deal', silent)).title).toBe('Із синхронізації')
    })

    it('пустая фамилия возвращается пустой', async () => {
      const key = await newKey()
      const { contact } = await seed()
      await patch(admin, 'contact', contact, { lastName: null })
      const from = started()
      await patch(key, 'contact', contact, { lastName: 'Збій' })
      const counts = await preview(key, from)
      expect(changeOf(counts, contact, 'lastName').change).toEqual({ from: 'Збій', to: null })
      await undo(key, from)
      expect((await row('contact', contact)).last_name).toBeNull()
    })
  })

  describe('производное', () => {
    it('поиск, суммы колонок, время обновления и поиск дублей — по возвращённому; название сделки, которого ключ не менял, не тронуто', async () => {
      const key = await newKey()
      const place = await createPipeline()
      const { deal, contact } = await seed(place)
      const own = `Курс Яровини ${++counter}`
      await patch(admin, 'deal', deal, { title: own })
      const from = started()
      await patch(key, 'deal', deal, { amount: 900, currency: 'UAH' })
      await patch(key, 'contact', contact, { firstName: 'Жоржета', lastName: 'Щупакевич' })
      // Название ставили ключом у второй сделки.
      const second = (await seed(place)).deal
      await patch(key, 'deal', second, { title: 'Ґудзикова фабрика' })
      await sql`update deal set updated_at = '2020-01-01' where id = ${deal}`.execute(h.owner)
      await sql`delete from pgboss.job where name = ${DUPLICATE_SCAN_QUEUE}`.execute(h.owner)

      const job = await start(key, from)
      await run(job)

      const board = await json<PipelineAggregates>(
        await admin.call(app, 'GET', `/v1/pipelines/${place.id}/aggregates`, { project }),
      )
      expect(board.stages[0]?.sums).toEqual({ EUR: 201 })
      expect((await row('deal', deal)).title).toBe(own)
      expect(await historyOf(deal, 'title')).toHaveLength(1)
      expect(new Date(String((await row('deal', deal)).updated_at)).getFullYear()).toBeGreaterThan(
        2020,
      )
      const search = async (q: string) =>
        json<SearchResponse>(
          await admin.call(app, 'GET', `/v1/search?q=${encodeURIComponent(q)}`, { project }),
        )
      expect((await search('Щупакевич')).contacts.items).toEqual([])
      expect((await search('Ґудзикова')).deals.items).toEqual([])
      const jobs = await sql<{ entity: string; id: string }>`
        select data ->> 'entity' as entity, data ->> 'id' as id from pgboss.job
        where name = ${DUPLICATE_SCAN_QUEUE}
      `.execute(h.owner)
      expect(jobs.rows).toEqual([{ entity: 'contact', id: contact }])
    })
  })

  describe('одновременные изменения', () => {
    /** Ждать, пока чей-то запрос не встанет в ожидание блокировки. */
    async function waitForLock(): Promise<void> {
      for (let i = 0; i < 500; i++) {
        const { rows } = await sql<{ n: number }>`
          select count(*)::int as n from pg_stat_activity
          where wait_event_type = 'Lock' and datname = current_database()
        `.execute(h.owner)
        if ((rows[0]?.n ?? 0) > 0) return
        await pause()
      }
      throw new Error('никто не ждёт блокировку')
    }

    it('человек правит сделку между предпросмотром и отменой, и отмена ждёт его строку: правка осталась', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { title: 'Збій' })
      const counts = await preview(key, from)
      expect(counts.fields.reverted).toBe(1)
      const job = await start(key, from)

      let undone: Promise<UndoProgress> | undefined
      await withProject(h.appDb, project, async (trx) => {
        await trx.updateTable('deal').set({ title: 'Людина' }).where('id', '=', deal).execute()
        undone = run(job)
        await waitForLock()
        await recordChanges(
          { db: trx, projectId: project, actorId: admin.id },
          { type: 'deal', id: deal },
          [{ field: 'title', before: 'Збій', after: 'Людина' }],
        )
      })
      const report = await undone

      expect((await row('deal', deal)).title).toBe('Людина')
      expect(itemOf(report?.items ?? [], deal, 'title')).toMatchObject({ reason: 'CHANGED_AFTER' })
    })

    it('слияние держит контакт и ждёт его сделку: отмена не держит сделку, пока ждёт контакт, — обе записи вернулись', async () => {
      const key = await newKey()
      const { deal, contact } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { title: 'Збій' })
      await patch(key, 'contact', contact, { firstName: 'Збій' })
      const job = await start(key, from)

      let undone: Promise<UndoProgress> | undefined
      await withProject(h.appDb, project, async (trx) => {
        const lock = (table: Entity, id: string) =>
          sql`select id from ${sql.table(table)} where id = ${id} for update`.execute(trx)
        await lock('contact', contact)
        undone = run(job)
        await waitForLock()
        await lock('deal', deal)
      })
      const report = await undone

      expect(report?.counts.fields).toEqual({ reverted: 2, skipped: 0 })
      expect((await row('deal', deal)).title).toBe('Курс для Олени')
      expect((await row('contact', contact)).first_name).toBe('Олена')
    })
  })

  describe('предпросмотр: чужое не раскрыто', () => {
    /** Операция инициатора `actorId`, которая сменила название сделки: предпросмотр не администратора. */
    async function bulkTitle(actorId: string, deal: string): Promise<string> {
      const id = randomUUID()
      const job = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: project,
          initiator_id: actorId,
          action: 'deals.archive',
          selection: JSON.stringify({ ids: [] }),
          status: 'done',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await withProject(h.appDb, project, async (trx: Transaction<Database>) => {
        await describeOperation(trx, { kind: 'bulk', id, bulkJobId: job.id, actorId })
        await trx.updateTable('deal').set({ title: 'Після' }).where('id', '=', deal).execute()
        await recordChanges({ db: trx, projectId: project, actorId }, { type: 'deal', id: deal }, [
          { field: 'title', before: 'Курс для Олени', after: 'Після' },
        ])
        await closeOperation(trx, { id })
      })
      return id
    }

    it('поле, которое обработчик назвал скрытым, — вернётся, но без значений', async () => {
      const key = await newKey()
      const { deal } = await seed()
      const from = started()
      await patch(key, 'deal', deal, { title: 'Збій', amount: 900 })
      const handler = UNDO_REGISTRY.get('deal') as UndoEntityHandler
      const hiding: UndoEntityHandler = {
        ...handler,
        async inspect(trx, records, ctx, ids, options) {
          const states = new Map(
            (await handler.inspect?.(trx, records, ctx, ids, options))?.get(deal),
          )
          states.set('title', { current: states.get('title')?.current, hidden: true })
          return new Map([[deal, states]])
        },
      }
      const result = await withProject(h.appDb, project, (trx) =>
        previewUndo(trx, new Map([...UNDO_REGISTRY, ['deal', hiding]]), {
          actorId: admin.id,
          target: { apiKeyId: key.id, from, to: later() },
        }),
      )
      expect(result.ok && result.value.changes).toEqual([
        expect.objectContaining({ field: 'amount', change: { from: 900, to: 100.5 } }),
        expect.objectContaining({ field: 'title', outcome: 'reverted', change: null }),
      ])
      expect(JSON.stringify(result)).not.toMatch(/Збій|Курс для Олени/)
    })

    it('запись вне охвата чтения — строка без названия и значений; в охвате — со значениями', async () => {
      const permissions = fullPermissions()
      permissions.scopes.deals = { read: 'own', write: 'all' }
      const user = await h.signIn('user')
      await h.owner
        .insertInto('project_member')
        .values({
          project_id: project,
          user_id: user.id,
          role_id: await createRole(h, project, permissions),
        })
        .execute()
      const [foreign, mine] = [(await seed()).deal, (await seed()).deal]
      await h.owner.updateTable('deal').set({ owner_id: user.id }).where('id', '=', mine).execute()

      const previewAs = async (deal: string) =>
        json<UndoPreview>(
          await user.call(
            app,
            'POST',
            `/v1/history/operations/${await bulkTitle(user.id, deal)}/undo/preview`,
            { project },
          ),
        )
      const hidden = await previewAs(foreign)
      const shown = await previewAs(mine)

      expect(hidden.fields.reverted).toBe(1)
      expect(changeOf(hidden, foreign, 'title')).toMatchObject({ title: null, change: null })
      expect(JSON.stringify(hidden)).not.toMatch(/Курс для Олени|Після/)
      expect(changeOf(shown, mine, 'title')).toMatchObject({
        title: 'Після',
        change: { from: 'Після', to: 'Курс для Олени' },
      })
    })
  })
})
