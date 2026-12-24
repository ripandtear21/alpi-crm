import {
  type DealLabelSummary,
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FieldOptionSummary,
  fullPermissions,
  type ListValue,
  type ProductSummary,
  type UndoPreview,
  VALUE_LIST_KEYS,
  VALUE_LIST_PATHS,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../../bulk/runner.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../../testing/api-key.ts'
import { UNDO_REGISTRY } from '../bulk-undo/registry.ts'
import type { UndoProgress } from '../routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../undo/action.ts'
import type { UndoStarted } from '../undo/engine.ts'

// «Скасувати зміни ключа» для справочников (тикет crm-integrations-api/31): товары каталога, варианты
// списков, метки, результаты задач и языки контакта (тикет crm-tasks/19) — в том числе когда запись
// после ключа менял человек. Правки — запросами ключа, отмена — через маршруты и исполнитель массовых
// операций, на настоящем PostgreSQL ролью приложения. У каждого теста свой ключ. Названия — выдуманные.

describe('отмена правок справочников ключом', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let admin: SignedInUser
  let project: string
  let role: string
  let field: FieldDefinitionSummary
  let actions: BulkActionRegistry
  let counter = 0
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_key_undo_directories')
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
    project = (await h.createProject(admin, 'Відміна довідників')).id
    role = await createRole(h, project, fullPermissions())
    field = await listField('format')
  })

  afterAll(async () => {
    await h?.stop()
  })

  const newKey = () => createApiKey(h, admin, project, role)

  /** Запрос ключа или администратора; ответ — успех. */
  async function send<T = unknown>(
    who: KeyClient | SignedInUser,
    method: Method,
    url: string,
    body?: unknown,
  ): Promise<T> {
    const res = await who.call(app, method, `/v1${url}`, { project, body })
    const text = await res.text()
    expect(res.status, `${method} ${url}: ${text}`).toBeLessThan(300)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  /** Поле-список сделки в своей группе. */
  async function listField(code: string) {
    const group = await send<FieldGroupSummary>(admin, 'POST', '/field-groups', {
      entity: 'deal',
      nameUk: `Група ${code}`,
    })
    return send<FieldDefinitionSummary>(admin, 'POST', '/fields', {
      groupId: group.id,
      nameUk: `Поле ${code}`,
      code,
      type: 'single_option',
      options: [{ nameUk: 'Групові' }],
    })
  }

  const newProduct = (who: KeyClient | SignedInUser, prices: object = { EUR: 50 }) =>
    send<ProductSummary>(who, 'POST', '/products', { name: `Товар ${++counter}`, prices })
  const newLabel = (who: KeyClient | SignedInUser) =>
    send<DealLabelSummary>(who, 'POST', '/deal-labels', {
      name: `Мітка ${++counter}`,
      color: 'green',
    })
  const newOption = (who: KeyClient | SignedInUser, of = field) =>
    send<FieldOptionSummary>(who, 'POST', `/fields/${of.id}/options`, {
      nameUk: `Варіант ${++counter}`,
      nameRu: 'Вариант',
    })
  const edit = {
    product: (who: KeyClient | SignedInUser, id: string, body: object) =>
      send<ProductSummary>(who, 'PUT', `/products/${id}`, body),
    label: (who: KeyClient | SignedInUser, id: string, body: object) =>
      send<DealLabelSummary>(who, 'PATCH', `/deal-labels/${id}`, body),
    option: (who: KeyClient | SignedInUser, id: string, body: object, of = field) =>
      send<FieldOptionSummary>(who, 'PUT', `/fields/${of.id}/options/${id}`, body),
  }

  const product = (id: string) => send<ProductSummary>(admin, 'GET', `/products/${id}`)
  const label = async (id: string) =>
    (await send<DealLabelSummary[]>(admin, 'GET', '/deal-labels')).find((item) => item.id === id)
  const option = async (id: string, of = field) =>
    (await send<FieldDefinitionSummary>(admin, 'GET', `/fields/${of.id}`)).options.find(
      (item) => item.id === id,
    )

  /** Сделка с меткой `labelId`. */
  async function labelled(labelId: string): Promise<string> {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `d${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${n}`,
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        owner_id: admin.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await send(admin, 'PUT', `/deals/${id}/labels/${labelId}`)
    return id
  }

  async function answer<T>(res: Response, status: number): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const request = (key: KeyClient, step: 'undo' | 'undo/preview', who = admin) =>
    who.call(app, 'POST', `/v1/api-keys/${key.id}/${step}`, {
      project,
      body: {
        from: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      },
    })

  /** Предпросмотр и отмена всего, что сделал ключ; итоги у обоих одинаковые. */
  async function undo(key: KeyClient): Promise<UndoProgress> {
    const preview = await answer<UndoPreview>(await request(key, 'undo/preview'), 200)
    const { changes: _, ...counts } = preview
    const job = await answer<UndoStarted>(await request(key, 'undo'), 202)
    const message = queued.find((m) => m.bulkJobId === job.bulkJobId)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 10 })
    const report = await answer<UndoProgress>(
      await admin.call(app, 'GET', `/v1/history/undos/${job.undoId}?limit=200`, { project }),
      200,
    )
    expect(report.counts).toEqual(counts)
    return report
  }

  /** Итог отмены по записи `id`: поле → «вернулось» или причина. */
  const outcomes = (report: UndoProgress, id: string) =>
    Object.fromEntries(
      report.items
        .filter((item) => item.entityId === id)
        .map((item) => [item.field ?? 'запись', item.detail ?? item.reason ?? item.outcome]),
    )

  describe('товар каталога', () => {
    it('название, цены и архив — прежние, созданный ключом — в архив; в отчёте — названия', async () => {
      const key = await newKey()
      const before = await newProduct(admin, { EUR: 50, UAH: 2100.5 })
      const archived = await newProduct(admin)
      await edit.product(admin, archived.id, { archived: true })
      await edit.product(key, before.id, { name: 'Від ключа', prices: { EUR: 70, UAH: null } })
      await edit.product(key, before.id, { prices: { USD: 9.99 }, archived: true })
      await edit.product(key, archived.id, { archived: false })
      const created = await newProduct(key)

      const report = await undo(key)
      expect(await product(before.id)).toEqual(before)
      expect((await product(archived.id)).archivedAt).toEqual(expect.any(String))
      expect(await product(created.id)).toEqual({ ...created, archivedAt: expect.any(String) })
      expect(outcomes(report, before.id)).toEqual({
        name: 'reverted',
        priceEur: 'reverted',
        priceUah: 'reverted',
        priceUsd: 'reverted',
        archivedAt: 'reverted',
      })
      expect(report.items.find((item) => item.entityId === created.id)).toMatchObject({
        entityType: 'product',
        title: created.name,
      })
    })

    it('цену потом сменил человек — она остаётся, название возвращается', async () => {
      const key = await newKey()
      const { id, name } = await newProduct(admin)
      await edit.product(key, id, { name: 'Від ключа', prices: { EUR: 70 } })
      await edit.product(admin, id, { prices: { EUR: 80 } })
      const report = await undo(key)
      expect(outcomes(report, id)).toEqual({ name: 'reverted', priceEur: 'CHANGED_AFTER' })
      expect(await product(id)).toMatchObject({ name, prices: { EUR: 80 } })
    })

    it('созданный ключом товар потом правил человек — остаётся в каталоге', async () => {
      const key = await newKey()
      const { id } = await newProduct(key)
      await edit.product(admin, id, { prices: { EUR: 55 } })
      const report = await undo(key)
      expect(outcomes(report, id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect((await product(id)).archivedAt).toBeNull()
    })
  })

  describe('вариант списка', () => {
    it('названия и архив — прежние, созданный ключом — в архив', async () => {
      const key = await newKey()
      const before = await newOption(admin)
      await edit.option(key, before.id, { nameUk: 'Від ключа', nameRu: null })
      await edit.option(key, before.id, { archived: true })
      const created = await newOption(key)

      const report = await undo(key)
      expect(await option(before.id)).toEqual(before)
      expect(await option(created.id)).toEqual({ ...created, archivedAt: expect.any(String) })
      expect(outcomes(report, before.id)).toEqual({
        nameUk: 'reverted',
        nameRu: 'reverted',
        archivedAt: 'reverted',
      })
      expect(report.items.find((item) => item.entityId === created.id)).toMatchObject({
        entityType: 'field_option',
        title: created.nameUk,
      })
    })

    it('потом менял человек: название остаётся его, созданный вариант — в списке', async () => {
      const key = await newKey()
      const renamed = await newOption(admin)
      await edit.option(key, renamed.id, { nameUk: 'Від ключа', archived: true })
      await edit.option(admin, renamed.id, { nameUk: 'Від людини' })
      const created = await newOption(key)
      await edit.option(admin, created.id, { nameUk: 'Людина залишила' })

      const report = await undo(key)
      expect(outcomes(report, renamed.id)).toEqual({
        nameUk: 'CHANGED_AFTER',
        archivedAt: 'reverted',
      })
      expect(await option(renamed.id)).toMatchObject({ nameUk: 'Від людини', archivedAt: null })
      expect(outcomes(report, created.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect((await option(created.id))?.archivedAt).toBeNull()
    })

    it('поле ждёт окончательного удаления — варианты не меняются, созданный ключом — тоже, причина названа', async () => {
      const key = await newKey()
      const doomed = await listField('doomed')
      const renamed = await newOption(admin, doomed)
      await edit.option(key, renamed.id, { nameUk: 'Від ключа' }, doomed)
      const created = await newOption(key, doomed)
      await h.owner
        .updateTable('field_definition')
        .set({ archived_at: new Date(), purge_requested_at: new Date() })
        .where('id', '=', doomed.id)
        .execute()
      const report = await undo(key)
      expect(outcomes(report, renamed.id)).toEqual({ nameUk: 'FIELD_PURGE_PENDING' })
      expect(outcomes(report, created.id)).toEqual({ запись: 'FIELD_PURGE_PENDING' })
      expect((await option(created.id, doomed))?.archivedAt).toBeNull()
    })
  })

  describe.each(VALUE_LIST_KEYS)('значение справочника %s', (list) => {
    const path = `/${VALUE_LIST_PATHS[list]}`
    const add = (who: KeyClient | SignedInUser) =>
      send<ListValue>(who, 'POST', path, { nameUk: `Значення ${++counter}`, nameRu: 'Значение' })
    const change = (who: KeyClient | SignedInUser, id: string, body: object) =>
      send<ListValue>(who, 'PUT', `${path}/${id}`, body)
    const value = async (id: string) =>
      (await send<ListValue[]>(admin, 'GET', `${path}?archived=true`)).find(
        (item) => item.id === id,
      )

    it('названия и архив — прежние, созданное ключом — в архив; в отчёте — название', async () => {
      const key = await newKey()
      const before = await add(admin)
      await change(key, before.id, { nameUk: 'Від ключа', nameRu: null })
      await change(key, before.id, { archived: true })
      const created = await add(key)

      const report = await undo(key)
      expect(await value(before.id)).toEqual(before)
      expect(await value(created.id)).toEqual({ ...created, archivedAt: expect.any(String) })
      expect(outcomes(report, before.id)).toEqual({
        nameUk: 'reverted',
        nameRu: 'reverted',
        archivedAt: 'reverted',
      })
      expect(report.items.find((item) => item.entityId === created.id)).toMatchObject({
        title: created.nameUk,
      })
    })

    it('потом менял человек — его название и созданное ключом значение остаются', async () => {
      const key = await newKey()
      const renamed = await add(admin)
      await change(key, renamed.id, { nameUk: 'Від ключа' })
      await change(admin, renamed.id, { nameUk: 'Від людини' })
      const created = await add(key)
      await change(admin, created.id, { nameUk: 'Людина залишила' })

      const report = await undo(key)
      expect(outcomes(report, renamed.id)).toEqual({ nameUk: 'CHANGED_AFTER' })
      expect(await value(renamed.id)).toMatchObject({ nameUk: 'Від людини' })
      expect(outcomes(report, created.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect((await value(created.id))?.archivedAt).toBeNull()
    })

    it('у откатывающего уже нет права «настройки проекта» — ничего не меняется, в отчёте NO_PERMISSION', async () => {
      const key = await newKey()
      const created = await add(key)
      const second = await h.signIn('user')
      await h.addMember(project, second.id, 'admin')
      const job = await answer<UndoStarted>(await request(key, 'undo', second), 202)
      const limited = await createRole(h, project, { ...fullPermissions(), standalone: [] })
      await h.owner
        .updateTable('project_member')
        .set({ role_id: limited })
        .where('project_id', '=', project)
        .where('user_id', '=', second.id)
        .execute()
      const message = queued.find((m) => m.bulkJobId === job.bulkJobId)
      await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 10 })

      expect(await value(created.id)).toEqual(created)
      const report = await answer<UndoProgress>(
        await second.call(app, 'GET', `/v1/history/undos/${job.undoId}?limit=200`, { project }),
        200,
      )
      expect(outcomes(report, created.id)).toEqual({ запись: 'NO_PERMISSION' })
    })
  })

  describe('метка', () => {
    it('название и цвет — прежние, созданная ключом и нигде не стоящая удаляется', async () => {
      const key = await newKey()
      const before = await newLabel(admin)
      await edit.label(key, before.id, { name: 'Від ключа', color: 'red' })
      const created = await newLabel(key)
      const report = await undo(key)
      expect(await label(before.id)).toEqual(before)
      expect(await label(created.id)).toBeUndefined()
      expect(outcomes(report, before.id)).toEqual({ name: 'reverted', color: 'reverted' })
    })

    it('созданная ключом метка уже стоит у сделки — остаётся, предпросмотр говорит то же', async () => {
      const key = await newKey()
      const created = await newLabel(key)
      const deal = await labelled(created.id)
      const report = await undo(key)
      expect(outcomes(report, created.id)).toEqual({ запись: 'LABEL_IN_USE' })
      expect(await label(created.id)).toEqual(created)
      const { labelIds } = await send<{ labelIds: string[] }>(admin, 'GET', `/deals/${deal}`)
      expect(labelIds).toEqual([created.id])
    })

    it('потом менял человек: цвет остаётся его, созданная метка — тоже', async () => {
      const key = await newKey()
      const { id, name } = await newLabel(admin)
      await edit.label(key, id, { name: 'Від ключа 2', color: 'red' })
      await edit.label(admin, id, { color: 'blue' })
      const created = await newLabel(key)
      await edit.label(admin, created.id, { color: 'pink' })
      const report = await undo(key)
      expect(outcomes(report, id)).toEqual({ name: 'reverted', color: 'CHANGED_AFTER' })
      expect(await label(id)).toMatchObject({ name, color: 'blue' })
      expect(outcomes(report, created.id)).toEqual({ запись: 'CHANGED_AFTER_CREATE' })
      expect(await label(created.id)).toMatchObject({ color: 'pink' })
    })

    it('прежнее название заняла другая метка — не возвращается, цвет возвращается', async () => {
      const key = await newKey()
      const { id, name } = await newLabel(admin)
      await edit.label(key, id, { name: 'Від ключа 3', color: 'red' })
      await send(admin, 'POST', '/deal-labels', { name: name.toUpperCase(), color: 'gray' })
      const report = await undo(key)
      expect(outcomes(report, id)).toEqual({ name: 'LABEL_NAME_TAKEN', color: 'reverted' })
      expect(await label(id)).toMatchObject({ name: 'Від ключа 3', color: 'green' })
    })

    describe.each([
      { order: 'раньше', digit: '0' },
      { order: 'позже', digit: 'f' },
    ])('id прежней метки $order остальных', ({ digit }) => {
      /** Метка с id в начале или в конце порядка отмены. */
      async function placedLabel(): Promise<{ id: string; name: string }> {
        const n = String(++counter)
        const id = `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${n.padStart(12, digit)}`
        const name = `Мітка ${n}`
        await h.owner
          .insertInto('deal_label')
          .values({ id, project_id: project, name, color: 'green', position: 1000 + counter })
          .execute()
        return { id, name }
      }

      it.each([{ used: false }, { used: true }])(
        'ключ переименовал метку и создал новую с её названием (стоит у сделки: $used)',
        async ({ used }) => {
          const key = await newKey()
          const { id, name } = await placedLabel()
          await edit.label(key, id, { name: `${name} від ключа` })
          const created = await send<DealLabelSummary>(key, 'POST', '/deal-labels', {
            name: name.toUpperCase(),
            color: 'red',
          })
          if (used) await labelled(created.id)

          const report = await undo(key)
          expect(outcomes(report, id)).toEqual({ name: used ? 'LABEL_NAME_TAKEN' : 'reverted' })
          expect(outcomes(report, created.id)).toEqual({
            запись: used ? 'LABEL_IN_USE' : 'reverted',
          })
          expect(await label(id)).toMatchObject({ name: used ? `${name} від ключа` : name })
          expect(await label(created.id)).toEqual(used ? created : undefined)
        },
      )

      it('ключ передал название другой метке: предпросмотр равен итогу', async () => {
        const key = await newKey()
        const { id, name } = await placedLabel()
        const other = await newLabel(admin)
        await edit.label(key, id, { name: `${name} від ключа` })
        await edit.label(key, other.id, { name })
        const report = await undo(key)
        expect(outcomes(report, other.id)).toEqual({ name: 'reverted' })
        expect(outcomes(report, id)).toEqual({
          name: digit === '0' ? 'LABEL_NAME_TAKEN' : 'reverted',
        })
      })
    })

    it('метку удалил человек — отчёт говорит, что её нет', async () => {
      const key = await newKey()
      const { id } = await newLabel(admin)
      await edit.label(key, id, { color: 'red' })
      await send(admin, 'DELETE', `/deal-labels/${id}`)
      expect(outcomes(await undo(key), id)).toEqual({ запись: 'PURGED' })
    })
  })
})
