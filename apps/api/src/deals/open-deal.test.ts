import { fullPermissions, type ListCount, type Scope } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'

// Открытая сделка контакта в воронке (тикет crm-integrations-api/05) на настоящем PostgreSQL, API
// ходит ролью приложения: параметр `primary_contact` у выдачи и счётчика (ключом и сессией), охват
// роли ключа, изоляция проектов, ответ 409 OPEN_DEAL_EXISTS и его описание OpenAPI. Имена —
// выдуманные.

interface Pipeline {
  id: string
  stage: string
}

describe('открытая сделка контакта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let pipelineA: Pipeline
  let pipelineB: Pipeline
  /** Ключи проекта A с охватом сделок «все» и «свои» (у ключа — только общая очередь). */
  let full: KeyClient
  let own: KeyClient
  /** Ключ проекта B со всеми правами. */
  let foreign: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `open${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  async function createContact(): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectA, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка проекта A в обход API; без `owner` — общая очередь. */
  async function seedDeal(options: {
    contact: string
    pipeline?: Pipeline
    owner?: string
    won?: boolean
    archived?: boolean
    participant?: string
  }): Promise<string> {
    const pipeline = options.pipeline ?? pipelineA
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectA,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        primary_contact_id: options.contact,
        owner_id: options.owner ?? null,
        status: options.won ? 'won' : 'open',
        won_at: options.won ? new Date() : null,
        archived_at: options.archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (options.participant !== undefined) {
      await h.owner
        .insertInto('deal_participant')
        .values({ project_id: projectA, deal_id: id, contact_id: options.participant })
        .execute()
    }
    return id
  }

  type Get = (path: string) => Promise<Response>
  const byKey =
    (key: KeyClient): Get =>
    (path) =>
      key.api('GET', path)
  const bySession: Get = (path) => admin.api('GET', path, { project: projectA })

  /** id сделок выдачи; счётчик с теми же параметрами обязан назвать то же число. */
  async function found(get: Get, query: string): Promise<string[]> {
    const page = await json<{ data: { id: string }[]; next_cursor: string | null }>(
      await get(`/v1/deals?${query}`),
    )
    expect(page.next_cursor).toBeNull()
    const count = await json<ListCount>(await get(`/v1/deals/count?${query}`))
    expect(count).toMatchObject({ count: page.data.length, approximate: false })
    return page.data.map((deal) => deal.id).sort()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_open_deal')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, manager.id)
    pipelineA = await createPipeline(projectA)
    pipelineB = await createPipeline(projectA)
    const key = async (projectId: string, scope: Scope) => {
      const permissions = fullPermissions()
      permissions.scopes.deals = { read: scope, write: scope }
      return createApiKey(h, admin, projectId, await createRole(h, projectId, permissions))
    }
    full = await key(projectA, 'all')
    own = await key(projectA, 'own')
    foreign = await key(projectB, 'all')
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('параметр primary_contact', () => {
    it('только сделки, где человек — основной контакт; contact= находит и участие (ключом и сессией)', async () => {
      const person = await createContact()
      const primary = await seedDeal({ contact: person, owner: manager.id })
      const participant = await seedDeal({
        contact: await createContact(),
        pipeline: pipelineB,
        participant: person,
      })
      for (const get of [byKey(full), bySession]) {
        expect(
          await found(get, `primary_contact=${person}&pipeline=${pipelineA.id}&status=open`),
        ).toEqual([primary])
        expect(await found(get, `primary_contact=${person}`)).toEqual([primary])
        expect(await found(get, `primary_contact=${person.toUpperCase()}`)).toEqual([primary])
        expect(
          await found(get, `primary_contact=${person}&pipeline=${pipelineB.id}&status=open`),
        ).toEqual([])
        expect(await found(get, `contact=${person}`)).toEqual([primary, participant].sort())
      }
    })

    it('рецепт: выигранная и архивная сделки того же человека в воронке не мешают — одна строка', async () => {
      const person = await createContact()
      const open = await seedDeal({ contact: person })
      const won = await seedDeal({ contact: person, won: true })
      await seedDeal({ contact: person, archived: true })
      const query = `primary_contact=${person}&pipeline=${pipelineA.id}`
      expect(await found(byKey(full), `${query}&status=open`)).toEqual([open])
      // Без status у ключа — любой статус (тикет crm-filters/37): рецепту нужен status=open.
      expect(await found(byKey(full), query)).toEqual([open, won].sort())
    })

    it('вместе с contact= — оба условия', async () => {
      const [person, partner] = [await createContact(), await createContact()]
      const both = await seedDeal({ contact: person, participant: partner })
      await seedDeal({ contact: person, pipeline: pipelineB })
      await seedDeal({ contact: partner })
      expect(await found(byKey(full), `primary_contact=${person}&contact=${partner}`)).toEqual([
        both,
      ])
    })

    it('охват ключа действует: сделка менеджера не видна ключу «свои», сделка общей очереди — видна', async () => {
      const person = await createContact()
      const taken = await seedDeal({ contact: person, owner: manager.id })
      const queued = await seedDeal({ contact: person, pipeline: pipelineB })
      expect(await found(byKey(full), `primary_contact=${person}`)).toEqual([taken, queued].sort())
      expect(await found(byKey(own), `primary_contact=${person}`)).toEqual([queued])
      expect(
        await found(byKey(own), `primary_contact=${person}&pipeline=${pipelineA.id}&status=open`),
      ).toEqual([])
    })

    it('контакт проекта A ключом проекта B — пустая страница', async () => {
      const person = await createContact()
      const deal = await seedDeal({ contact: person })
      expect(await found(byKey(full), `primary_contact=${person}`)).toEqual([deal])
      expect(
        await found(byKey(foreign), `primary_contact=${person}&status=any&archived=any`),
      ).toEqual([])
    })

    it('неверный uuid — 400 с путём к параметру', async () => {
      for (const get of [byKey(full), bySession]) {
        for (const path of ['/v1/deals', '/v1/deals/count']) {
          for (const value of ['abc', '']) {
            const res = await get(`${path}?primary_contact=${value}`)
            expect([path, res.status, await problemOf(res)]).toEqual([
              path,
              400,
              pathError('INVALID_DEAL', 'primary_contact'),
            ])
          }
        }
      }
    })
  })

  describe('вторая открытая сделка — 409 OPEN_DEAL_EXISTS', () => {
    const create = (key: KeyClient, contactId: string) =>
      key.api('POST', '/v1/deals', {
        body: { title: 'Повторна заявка', pipelineId: pipelineA.id, contactId },
      })

    it('охват «все»: details.dealId — та же сделка, что находит рецепт; её можно изменить', async () => {
      const person = await createContact()
      const open = await seedDeal({ contact: person, owner: manager.id })
      const res = await create(full, person)
      expect([res.status, await problemOf(res)]).toEqual([
        409,
        { code: 'OPEN_DEAL_EXISTS', details: { dealId: open } },
      ])
      expect(
        await found(byKey(full), `primary_contact=${person}&pipeline=${pipelineA.id}&status=open`),
      ).toEqual([open])
      const patched = await json<{ id: string; title: string }>(
        await full.api('PATCH', `/v1/deals/${open}`, { body: { title: 'Оновлена заявка' } }),
      )
      expect(patched).toMatchObject({ id: open, title: 'Оновлена заявка' })
    })

    it('охват «свои», сделка у менеджера: только details.managerName, без id сделки', async () => {
      const person = await createContact()
      const open = await seedDeal({ contact: person, owner: manager.id })
      const res = await create(own, person)
      const body = await problemOf(res)
      expect([res.status, body]).toEqual([
        409,
        { code: 'OPEN_DEAL_EXISTS', details: { managerName: 'Користувач' } },
      ])
      expect(JSON.stringify(body)).not.toContain(open)
    })
  })

  describe('описание OpenAPI', () => {
    interface Operation {
      description?: string
      parameters?: { name: string; description?: string; schema?: { format?: string } }[]
      responses: Record<
        string,
        { description: string; content?: Record<string, { schema?: unknown; examples?: unknown }> }
      >
    }
    interface Document {
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, unknown> }
    }
    const document = async () => json<Document>(await h.app.request('/v1/openapi.json', {}))

    it('primary_contact — у выдачи и счётчика; рецепт — в описании выдачи', async () => {
      const doc = await document()
      for (const path of ['/deals', '/deals/count']) {
        const parameter = doc.paths[path]?.get?.parameters?.find(
          (p) => p.name === 'primary_contact',
        )
        expect([path, parameter]).toEqual([
          path,
          expect.objectContaining({
            description: expect.stringMatching(/основной/i),
            schema: expect.objectContaining({ format: 'uuid' }),
          }),
        ])
      }
      const recipe = doc.paths['/deals']?.get?.description
      expect(recipe).toContain('GET /v1/contacts?phone=')
      expect(recipe).toMatch(/GET \/v1\/deals\?primary_contact=[^`]*&pipeline=[^`]*&status=open/)
    })

    it('details ответа 409 OPEN_DEAL_EXISTS — у создания, повторного открытия, возврата из архива и переноса', async () => {
      const doc = await document()
      for (const path of [
        '/deals',
        '/deals/{id}/reopen',
        '/deals/{id}/unarchive',
        '/deals/{id}/move',
      ]) {
        const conflict = doc.paths[path]?.post?.responses['409']
        expect([path, conflict?.description]).toEqual([
          path,
          expect.stringContaining('OPEN_DEAL_EXISTS'),
        ])
        // Остальные 409 (например, IDEMPOTENCY_IN_PROGRESS) — общий формат ошибки.
        expect([path, conflict?.content?.['application/problem+json']?.schema]).toEqual([
          path,
          {
            anyOf: [
              { $ref: '#/components/schemas/OpenDealExistsProblem' },
              { $ref: '#/components/schemas/Problem' },
            ],
          },
        ])
      }
      const schema = JSON.stringify(doc.components.schemas.OpenDealExistsProblem)
      expect(schema).toContain('"OPEN_DEAL_EXISTS"')
      expect(schema).toContain('"dealId"')
      expect(schema).toContain('"managerName"')
      // Действие, которое вторую открытую сделку не создаёт, этот ответ не обещает.
      expect(doc.paths['/deals/{id}/win']?.post?.responses['409']?.description).not.toContain(
        'OPEN_DEAL_EXISTS',
      )
    })
  })
})
