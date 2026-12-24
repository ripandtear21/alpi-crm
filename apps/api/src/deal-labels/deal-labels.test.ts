import { randomUUID } from 'node:crypto'
import { setPipedriveMirror, withProject } from '@alpi/db'
import {
  DEAL_LABEL_COLORS,
  type DealLabelDeleteResult,
  type DealLabelSummary,
  fullPermissions,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  type RolePermissions,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'

// Справочник меток сделок (тикет crm-pipedrive-look/41) — на настоящем PostgreSQL, API ходит
// ролью приложения. Сделки и метки на сделках (их API — тикет 42) тест заводит служебным
// подключением. Маршруты /v1/... — это /api/v1/... снаружи: префикс /api снимает прокси.
// Имена — выдуманные.

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

describe('метки сделок /v1/deal-labels', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_labels')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Мітки А')).id
    projectB = (await h.createProject(admin, 'Мітки Б')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  const as =
    (user: SignedInUser, project: string) => (method: Method, path: string, body?: unknown) =>
      user.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const list = async (project: string) =>
    json<DealLabelSummary[]>(await as(admin, project)('GET', '/deal-labels'))

  async function createLabel(project: string, name: string, color = 'green') {
    return json<DealLabelSummary>(
      await as(admin, project)('POST', '/deal-labels', { name, color }),
      201,
    )
  }

  /** Сделка проекта — служебным подключением: воронка, этап, контакт, сделка. */
  async function seedDeal(projectId: string): Promise<string> {
    const n = ++counter
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `dl${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${n}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${n}`,
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  /** Метка `labelId` на сделке `dealId` — служебным подключением (API меток на сделке — тикет 42). */
  async function link(projectId: string, dealId: string, labelId: string) {
    await h.owner
      .insertInto('deal_label_link')
      .values({ project_id: projectId, deal_id: dealId, label_id: labelId, created_by: admin.id })
      .execute()
  }

  const auditOf = (projectId: string, labelId: string) =>
    h.owner
      .selectFrom('audit_log')
      .select(['action', 'details', 'actor_id'])
      .where('project_id', '=', projectId)
      .where('entity_type', '=', 'deal_label')
      .where('entity_id', '=', labelId)
      .orderBy('occurred_at')
      .execute()

  describe('администратор ведёт справочник', () => {
    it('создаёт, переименовывает, меняет цвет — с записью в журнал', async () => {
      const call = as(admin, projectA)
      const created = await createLabel(projectA, '  Після зустрічі  ', 'blue')
      expect(created).toEqual({
        id: expect.any(String),
        name: 'Після зустрічі',
        color: 'blue',
        position: 1,
      })
      const second = await createLabel(projectA, 'Гаряча', 'red')
      expect(second.position).toBe(2)
      // Автор метки — пользователь сессии.
      const stored = await h.owner
        .selectFrom('deal_label')
        .select(['project_id', 'created_by'])
        .where('id', '=', created.id)
        .executeTakeFirstOrThrow()
      expect(stored).toEqual({ project_id: projectA, created_by: admin.id })

      const renamed = await json<DealLabelSummary>(
        await call('PATCH', `/deal-labels/${created.id}`, { name: 'Призначена зустріч' }),
      )
      expect(renamed).toEqual({ ...created, name: 'Призначена зустріч' })
      const recolored = await json<DealLabelSummary>(
        await call('PATCH', `/deal-labels/${created.id}`, { color: 'purple' }),
      )
      expect(recolored).toEqual({ ...created, name: 'Призначена зустріч', color: 'purple' })
      // Без изменений — ответ та же метка, записи в журнал нет.
      await json(await call('PATCH', `/deal-labels/${created.id}`, { color: 'purple' }))

      expect((await list(projectA)).map((l) => [l.name, l.color])).toEqual([
        ['Призначена зустріч', 'purple'],
        ['Гаряча', 'red'],
      ])
      const log = await auditOf(projectA, created.id)
      expect(log.map((r) => r.action)).toEqual([
        'deal_label.created',
        'deal_label.updated',
        'deal_label.updated',
      ])
      expect(log.every((r) => r.actor_id === admin.id)).toBe(true)
      expect(log[0]?.details).toMatchObject({ after: { name: 'Після зустрічі', color: 'blue' } })
      expect(log[1]?.details).toEqual({
        name: 'Призначена зустріч',
        before: { name: 'Після зустрічі' },
        after: { name: 'Призначена зустріч' },
      })
      expect(log[2]?.details).toEqual({
        name: 'Призначена зустріч',
        before: { color: 'blue' },
        after: { color: 'purple' },
      })
    })

    it('порядок: PUT /deal-labels/order переставляет все метки, неполный или чужой список — 400', async () => {
      const call = as(admin, projectB)
      for (const name of ['Перша', 'Друга', 'Третя']) await createLabel(projectB, name)
      const ids = (await list(projectB)).map((l) => l.id).reverse()
      const after = await json<DealLabelSummary[]>(await call('PUT', '/deal-labels/order', { ids }))
      expect(after.map((l) => l.id)).toEqual(ids)
      expect(after.map((l) => l.position)).toEqual([1, 2, 3])
      expect((await list(projectB)).map((l) => l.name)).toEqual(['Третя', 'Друга', 'Перша'])

      const partial = await call('PUT', '/deal-labels/order', { ids: ids.slice(1) })
      expect(partial.status).toBe(400)
      expect(await problemOf(partial)).toEqual({ code: 'INVALID_ORDER' })
      const foreign = (await list(projectA))[0]?.id ?? ''
      const withForeign = await call('PUT', '/deal-labels/order', {
        ids: [...ids.slice(1), foreign],
      })
      expect(withForeign.status).toBe(400)
      expect(await problemOf(withForeign)).toEqual({ code: 'INVALID_ORDER' })
      const bad = await call('PUT', '/deal-labels/order', { ids: 'все' })
      expect(bad.status).toBe(400)
      expect(await problemOf(bad)).toMatchObject({ code: 'INVALID_INPUT' })

      // Журнал: одна запись о новом порядке — только удачной перестановки.
      const log = await h.owner
        .selectFrom('audit_log')
        .select(['details', 'actor_id'])
        .where('project_id', '=', projectB)
        .where('action', '=', 'deal_label.reordered')
        .execute()
      expect(log).toEqual([{ details: { after: { ids } }, actor_id: admin.id }])
    })

    it('удаление настоящее: метка снята со всех сделок, ответ — их число, запись в журнал', async () => {
      const label = await createLabel(projectA, 'На видалення', 'yellow')
      const other = await createLabel(projectA, 'Залишається', 'gray')
      const deals = [await seedDeal(projectA), await seedDeal(projectA), await seedDeal(projectA)]
      for (const deal of deals.slice(0, 2)) await link(projectA, deal, label.id)
      await link(projectA, deals[0] ?? '', other.id)

      const result = await json<DealLabelDeleteResult>(
        await as(admin, projectA)('DELETE', `/deal-labels/${label.id}`),
      )
      expect(result).toEqual({ dealCount: 2 })
      expect((await list(projectA)).some((l) => l.id === label.id)).toBe(false)

      const stored = await h.owner
        .selectFrom('deal_label')
        .select('id')
        .where('id', '=', label.id)
        .execute()
      expect(stored).toEqual([])
      const links = await h.owner
        .selectFrom('deal_label_link')
        .select(['deal_id', 'label_id'])
        .where('deal_id', 'in', deals)
        .execute()
      expect(links).toEqual([{ deal_id: deals[0], label_id: other.id }])
      // Сами сделки остались.
      const left = await h.owner.selectFrom('deal').select('id').where('id', 'in', deals).execute()
      expect(left).toHaveLength(3)

      const log = await auditOf(projectA, label.id)
      expect(log.map((r) => r.action)).toEqual(['deal_label.created', 'deal_label.deleted'])
      expect(log[1]?.details).toEqual({
        before: { name: 'На видалення', color: 'yellow' },
        dealCount: 2,
      })

      // Повторное удаление — 404.
      const again = await as(admin, projectA)('DELETE', `/deal-labels/${label.id}`)
      expect(again.status).toBe(404)
      expect(await problemOf(again)).toEqual({ code: 'LABEL_NOT_FOUND' })
    })

    it('метка без сделок удаляется с ответом 0', async () => {
      const label = await createLabel(projectA, 'Без угод')
      expect(
        await json<DealLabelDeleteResult>(
          await as(admin, projectA)('DELETE', `/deal-labels/${label.id}`),
        ),
      ).toEqual({ dealCount: 0 })
    })
  })

  describe('отказы', () => {
    it('занятое название — 409 LABEL_NAME_TAKEN без учёта регистра, и при переименовании', async () => {
      const call = as(admin, projectA)
      const taken = await createLabel(projectA, 'VIP клієнт')
      const res = await call('POST', '/deal-labels', { name: 'vip КЛІЄНТ', color: 'red' })
      expect(res.status).toBe(409)
      expect(await problemOf(res)).toEqual({ code: 'LABEL_NAME_TAKEN' })

      const free = await createLabel(projectA, 'Інша')
      const rename = await call('PATCH', `/deal-labels/${free.id}`, { name: 'Vip Клієнт' })
      expect(rename.status).toBe(409)
      expect(await problemOf(rename)).toEqual({ code: 'LABEL_NAME_TAKEN' })
      // Свою же метку можно переписать другим регистром.
      expect(
        await json<DealLabelSummary>(
          await call('PATCH', `/deal-labels/${taken.id}`, { name: 'VIP Клієнт' }),
        ),
      ).toMatchObject({ name: 'VIP Клієнт' })
      // В другом проекте то же название свободно.
      await createLabel(projectB, 'VIP клієнт')
    })

    it('неверный ввод — 400 INVALID_INPUT с полем', async () => {
      const call = as(admin, projectA)
      const cases: [unknown, string][] = [
        [{ name: '', color: 'green' }, 'name'],
        [{ name: '   ', color: 'green' }, 'name'],
        [{ name: 'м'.repeat(51), color: 'green' }, 'name'],
        [{ name: 42, color: 'green' }, 'name'],
        [{ name: 'Без кольору' }, 'color'],
        [{ name: 'Бірюзова', color: 'teal' }, 'color'],
        [null, 'name'],
      ]
      for (const [body, path] of cases) {
        const res = await call('POST', '/deal-labels', body ?? undefined)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(await problemOf(res), JSON.stringify(body)).toMatchObject({
          code: 'INVALID_INPUT',
          details: { path },
        })
      }
      // Ровно 50 символов — можно.
      await createLabel(projectA, 'м'.repeat(50))

      const label = await createLabel(projectA, 'Для правки')
      for (const [body, path] of [
        [{ color: 'teal' }, 'color'],
        [{ name: '' }, 'name'],
      ] as const) {
        const res = await call('PATCH', `/deal-labels/${label.id}`, body)
        expect(res.status, JSON.stringify(body)).toBe(400)
        expect(await problemOf(res)).toMatchObject({ code: 'INVALID_INPUT', details: { path } })
      }
      const empty = await call('PATCH', `/deal-labels/${label.id}`, {})
      expect(empty.status).toBe(400)
      expect(await problemOf(empty)).toMatchObject({ code: 'INVALID_INPUT' })
    })

    it('нет метки — 404 LABEL_NOT_FOUND: неизвестный id и не uuid', async () => {
      const call = as(admin, projectA)
      for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
        for (const [method, body] of [
          ['PATCH', { name: 'Ніде' }],
          ['DELETE', undefined],
        ] as const) {
          const res = await call(method, `/deal-labels/${id}`, body)
          expect(res.status, `${method} ${id}`).toBe(404)
          expect(await problemOf(res)).toEqual({ code: 'LABEL_NOT_FOUND' })
        }
      }
    })

    it('1001-я метка проекта — 422 LABEL_LIMIT_REACHED; после удаления одной — снова можно', async () => {
      const limited = (await h.createProject(admin, 'Мітки ліміт')).id
      await h.owner
        .insertInto('deal_label')
        .values(
          Array.from({ length: 999 }, (_, i) => ({
            project_id: limited,
            name: `Мітка ${i + 1}`,
            color: DEAL_LABEL_COLORS[i % DEAL_LABEL_COLORS.length] ?? 'green',
            position: i + 1,
          })),
        )
        .execute()
      const last = await createLabel(limited, 'Тисячна')
      expect(last.position).toBe(1000)

      const call = as(admin, limited)
      const over = await call('POST', '/deal-labels', { name: 'Тисяча перша', color: 'red' })
      expect(over.status).toBe(422)
      expect(await problemOf(over)).toEqual({ code: 'LABEL_LIMIT_REACHED' })
      expect(await list(limited)).toHaveLength(1000)

      await json(await call('DELETE', `/deal-labels/${last.id}`))
      await createLabel(limited, 'Тисяча перша')
    })

    it('менеджер без права «воронки» — 403 на изменение; чтение — по праву «угоди: бачити»', async () => {
      const target = await createLabel(projectA, 'Не для менеджера')
      const manager = await h.signIn()
      await h.addMember(projectA, manager.id, 'manager')
      const call = as(manager, projectA)
      const labels = await json<DealLabelSummary[]>(await call('GET', '/deal-labels'))
      expect(labels.some((l) => l.id === target.id)).toBe(true)

      const attempts: [Method, string, unknown][] = [
        ['POST', '/deal-labels', { name: 'Від менеджера', color: 'green' }],
        ['PATCH', `/deal-labels/${target.id}`, { name: 'Перейменовано менеджером' }],
        ['PUT', '/deal-labels/order', { ids: labels.map((l) => l.id) }],
        ['DELETE', `/deal-labels/${target.id}`, undefined],
      ]
      for (const [method, path, body] of attempts) {
        const res = await call(method, path, body)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(await problemOf(res)).toMatchObject({ code: 'PERMISSION_DENIED' })
      }
      expect((await list(projectA)).find((l) => l.id === target.id)?.name).toBe('Не для менеджера')

      // Без права «угоди: бачити» — и чтение закрыто.
      const blind = await h.signIn()
      const permissions = fullPermissions()
      permissions.actions.deals = []
      const role = await createRole(h, projectA, permissions)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: blind.id, role_id: role })
        .execute()
      expect((await as(blind, projectA)('GET', '/deal-labels')).status).toBe(403)
    })
  })

  describe('ключ API', () => {
    /** Проект для правок ключом: метки `projectA` сверяют другие тесты. */
    let project: string
    let writer: KeyClient

    const keyWith = async (change: (p: RolePermissions) => void = () => {}) => {
      const p = fullPermissions()
      change(p)
      return createApiKey(h, admin, project, await createRole(h, project, p))
    }

    beforeAll(async () => {
      project = (await h.createProject(admin, 'Мітки ключа')).id
      writer = await keyWith()
    })

    const add = async (body: object, key = writer) =>
      json<DealLabelSummary>(await key.api('POST', '/v1/deal-labels', { body }), 201)

    it('ключ создаёт метку последней, меняет название и цвет; автор в истории и журнале — ключ', async () => {
      const last = Math.max(0, ...(await list(project)).map((label) => label.position))
      const created = await add({ name: 'Від ключа', color: 'green' })
      expect(created).toEqual({
        id: expect.any(String),
        name: 'Від ключа',
        color: 'green',
        position: last + 1,
      })
      const url = `/v1/deal-labels/${created.id}`
      const body = { name: 'Нова назва', color: 'blue' }
      expect(await json(await writer.api('PATCH', url, { body }))).toEqual({ ...created, ...body })
      expect((await list(project)).find((label) => label.id === created.id)).toEqual({
        ...created,
        ...body,
      })
      const author = { actor_id: null, actor_api_key_id: writer.id }
      const rows = await h.owner
        .selectFrom('change_log')
        .select(['actor_id', 'actor_api_key_id', 'field', 'before', 'after'])
        .where('entity_type', '=', 'deal_label')
        .where('entity_id', '=', created.id)
        .orderBy('occurred_at')
        .orderBy('field')
        .execute()
      expect(rows).toEqual([
        { ...author, field: 'created', before: false, after: true },
        { ...author, field: 'color', before: 'green', after: 'blue' },
        { ...author, field: 'name', before: 'Від ключа', after: 'Нова назва' },
      ])
      const audit = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'deal_label')
        .where('entity_id', '=', created.id)
        .execute()
      expect(audit.sort((a, b) => (a.action < b.action ? -1 : 1))).toEqual([
        { ...author, action: 'deal_label.created' },
        { ...author, action: 'deal_label.updated' },
      ])
    })

    it('нужны права «воронки: створювати» и «змінювати», каждое своё', async () => {
      const creator = await keyWith((p) => {
        p.actions.pipelines = ['view', 'create']
      })
      const editor = await keyWith((p) => {
        p.actions.pipelines = ['view', 'edit']
      })
      const label = await add({ name: 'Правами', color: 'red' }, creator)
      const url = `/v1/deal-labels/${label.id}`
      const denied = [
        await editor.api('POST', '/v1/deal-labels', { body: { name: 'Ні', color: 'red' } }),
        await creator.api('PATCH', url, { body: { color: 'blue' } }),
      ]
      for (const res of denied) {
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
      }
      expect((await editor.api('PATCH', url, { body: { color: 'blue' } })).status).toBe(200)
    })

    it('занятое название — 409, чужой проект — 404, неверное тело — 400', async () => {
      const taken = await add({ name: 'Зайнята', color: 'red' })
      const other = await add({ name: 'Інша', color: 'red' })
      const foreign = await createLabel(projectB, 'Чужа для ключа')
      const before = await list(project)
      for (const [method, url, body, status, problem] of [
        ['POST', '', { name: 'зайнята', color: 'red' }, 409, { code: 'LABEL_NAME_TAKEN' }],
        ['PATCH', `/${other.id}`, { name: 'ЗАЙНЯТА' }, 409, { code: 'LABEL_NAME_TAKEN' }],
        ['PATCH', `/${foreign.id}`, { name: 'Моя' }, 404, { code: 'LABEL_NOT_FOUND' }],
        ['PATCH', `/${taken.id}`, { color: 'black' }, 400, pathError('INVALID_INPUT', 'color')],
      ] as const) {
        const res = await writer.api(method, `/v1/deal-labels${url}`, { body })
        expect(res.status, `${method} ${url}`).toBe(status)
        expect(await problemOf(res)).toEqual(problem)
      }
      expect(await list(project)).toEqual(before)
      expect((await list(projectB)).find((label) => label.id === foreign.id)).toEqual(foreign)
    })

    it('повтор с тем же Idempotency-Key — тот же ответ: вторая метка и отказ «занято» не появляются', async () => {
      const options = {
        body: { name: 'Один раз', color: 'pink' },
        headers: { [IDEMPOTENCY_KEY_HEADER]: randomUUID() },
      }
      const first = await json(await writer.api('POST', '/v1/deal-labels', options), 201)
      const again = await writer.api('POST', '/v1/deal-labels', options)
      expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
      expect(await json(again, 201)).toEqual(first)
      expect((await list(project)).filter((label) => label.name === 'Один раз')).toEqual([first])
    })

    it('проект в зеркале: читать можно, создать и изменить — 409', async () => {
      const label = await add({ name: 'Дзеркало', color: 'gray' })
      const before = await list(project)
      await setPipedriveMirror(h.owner, project, true)
      try {
        for (const [method, url, body] of [
          ['POST', '/v1/deal-labels', { name: 'Не пройде', color: 'red' }],
          ['PATCH', `/v1/deal-labels/${label.id}`, { color: 'red' }],
        ] as const) {
          const res = await writer.api(method, url, { body })
          expect(res.status, method).toBe(409)
          expect(await problemOf(res)).toEqual({ code: 'PROJECT_MIRROR_READ_ONLY' })
        }
        expect(await json(await writer.api('GET', '/v1/deal-labels'))).toEqual(before)
      } finally {
        await setPipedriveMirror(h.owner, project, false)
      }
    })

    it('GET — 200 по порядку; порядок и удаление — 403 API_KEY_NOT_ALLOWED', async () => {
      const role = await createRole(h, projectA, fullPermissions())
      const key = await createApiKey(h, admin, projectA, role)
      const labels = await json<DealLabelSummary[]>(await key.api('GET', '/v1/deal-labels'))
      expect(labels).toEqual(await list(projectA))
      expect(labels.length).toBeGreaterThan(0)
      expect(labels.map((l) => l.position)).toEqual(
        [...labels.map((l) => l.position)].sort((x, y) => x - y),
      )

      const target = labels[0]?.id ?? ''
      const attempts: [Method, string, unknown][] = [
        ['PUT', '/v1/deal-labels/order', { ids: labels.map((l) => l.id) }],
        ['DELETE', `/v1/deal-labels/${target}`, undefined],
      ]
      for (const [method, path, body] of attempts) {
        const res = await key.api(method, path, body === undefined ? {} : { body })
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(await problemOf(res)).toEqual({ code: 'API_KEY_NOT_ALLOWED' })
      }
      expect(await list(projectA)).toEqual(labels)
    })

    it('ключ без права «угоди: бачити» — 403; ключ проекта B меток проекта A не видит', async () => {
      const permissions = fullPermissions()
      permissions.actions.deals = []
      const blind = await createApiKey(
        h,
        admin,
        projectA,
        await createRole(h, projectA, permissions),
      )
      expect((await blind.api('GET', '/v1/deal-labels')).status).toBe(403)

      const keyB = await createApiKey(
        h,
        admin,
        projectB,
        await createRole(h, projectB, fullPermissions()),
      )
      const seen = await json<DealLabelSummary[]>(await keyB.api('GET', '/v1/deal-labels'))
      const idsA = new Set((await list(projectA)).map((l) => l.id))
      expect(seen.length).toBeGreaterThan(0)
      expect(seen.some((l) => idsA.has(l.id))).toBe(false)
      expect(seen).toEqual(await list(projectB))
    })

    it('описание OpenAPI: список, создание и правка — с примерами, порядка и удаления нет', async () => {
      const doc = (await (await h.request('GET', '/v1/openapi.json')).json()) as {
        paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
      }
      expect(Object.keys(doc.paths['/deal-labels'] ?? {}).sort()).toEqual(['get', 'post'])
      expect(Object.keys(doc.paths['/deal-labels/{id}'] ?? {})).toEqual(['patch'])
      expect(JSON.stringify(doc.paths['/deal-labels']?.get?.responses['200'])).toContain('example')
      expect(doc.paths['/deal-labels/order']).toBeUndefined()
    })
  })

  describe('изоляция проектов', () => {
    it('метка проекта A не видна и не меняется из контекста B (404 LABEL_NOT_FOUND)', async () => {
      const labelOfA = await createLabel(projectA, 'Тільки в А', 'pink')
      const dealOfA = await seedDeal(projectA)
      await link(projectA, dealOfA, labelOfA.id)
      expect((await list(projectB)).some((l) => l.id === labelOfA.id)).toBe(false)

      const fromB = as(admin, projectB)
      for (const [method, body] of [
        ['PATCH', { name: 'Захоплено з Б' }],
        ['PATCH', { color: 'red' }],
        ['DELETE', undefined],
      ] as const) {
        const res = await fromB(method, `/deal-labels/${labelOfA.id}`, body)
        expect(res.status, `${method} ${JSON.stringify(body)}`).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'LABEL_NOT_FOUND' })
      }
      const stored = await h.owner
        .selectFrom('deal_label')
        .select(['project_id', 'name', 'color'])
        .where('id', '=', labelOfA.id)
        .executeTakeFirstOrThrow()
      expect(stored).toEqual({ project_id: projectA, name: 'Тільки в А', color: 'pink' })
      const links = await h.owner
        .selectFrom('deal_label_link')
        .select('deal_id')
        .where('label_id', '=', labelOfA.id)
        .execute()
      expect(links).toEqual([{ deal_id: dealOfA }])

      // Политика RLS: в контексте B строк A нет и без фильтра в коде.
      for (const table of ['deal_label', 'deal_label_link']) {
        const seen = await withProject(h.appDb, projectB, async (trx) =>
          sql<{ project_id: string }>`select project_id from ${sql.table(table)}`.execute(trx),
        )
        expect(
          seen.rows.every((r) => r.project_id === projectB),
          table,
        ).toBe(true)
      }
    })
  })
})
