import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactSearchPage, ContactView } from '../contacts/contacts.ts'
import type { OrganizationView } from '../organizations/organizations.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { BoardDeal } from './board.ts'
import type { DealView } from './store.ts'

// Номер Pipedrive (тикет crm-pipedrive-sync/03, ADR 0008) на настоящем PostgreSQL, API ходит
// ролью приложения: поле `pipedriveId` в ответах сделки, контакта и организации из внешней
// ссылки `external_link` (`source = 'pipedrive'`), отбор `pipedrive_id` ключом API и сессией —
// изоляция проектов (та же ссылка в другом проекте не находится), охват роли, отказы 400,
// описание OpenAPI. Названия, имена и номера — выдуманные.

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

type Entity = 'deal' | 'contact' | 'organization'

interface Page<T> {
  data: T[]
  next_cursor: string | null
}

describe('номер Pipedrive: ответы и отбор pipedrive_id', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  const stages = new Map<string, { pipeline: string; stage: string }>()
  /** Ключи проекта A: все права; охват сделок и контактов «свои». Ключ проекта B. */
  let full: KeyClient
  let own: KeyClient
  let keyB: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createStage(projectId: string) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: 'main', name: 'Продаж', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    stages.set(projectId, { pipeline: pipeline.id, stage: stage.id })
  }

  async function contact(projectId = projectA, createdBy: string | null = null): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}`, created_by: createdBy })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function organization(projectId = projectA): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name: `Організація ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка в обход API: по умолчанию открытая, в общей очереди, с новым контактом. */
  async function deal(
    options: {
      projectId?: string
      owner?: string | null
      status?: 'open' | 'won'
      archived?: boolean
      title?: string
    } = {},
  ): Promise<string> {
    const projectId = options.projectId ?? projectA
    const where = stages.get(projectId)
    if (!where) throw new Error('нет воронки проекта')
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: options.title ?? `Угода ${++counter}`,
        pipeline_id: where.pipeline,
        stage_id: where.stage,
        primary_contact_id: await contact(projectId, options.owner ?? null),
        owner_id: options.owner ?? null,
        status: options.status ?? 'open',
        won_at: options.status === 'won' ? new Date() : null,
        archived_at: options.archived ? new Date() : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Ссылка Pipedrive записи `entityId` проекта `projectId` — служебным подключением. */
  async function link(
    projectId: string,
    entity: Entity,
    entityId: string,
    pipedriveId: number,
    createdAt?: Date,
  ) {
    await h.owner
      .insertInto('external_link')
      .values({
        project_id: projectId,
        entity_type: entity,
        entity_id: entityId,
        source: 'pipedrive',
        external_id: String(pipedriveId),
        ...(createdAt ? { created_at: createdAt } : {}),
      })
      .execute()
  }

  const byPipedrive = (key: KeyClient, list: string, value: string, extra = '') =>
    key.api('GET', `/v1/${list}?pipedrive_id=${encodeURIComponent(value)}${extra}`)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_pipedrive_id')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, manager.id)
    await createStage(projectA)
    await createStage(projectB)
    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    own = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
        p.scopes.contacts = { read: 'own', write: 'own' }
      }),
    )
    keyB = await key(projectB, permissions())
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe('поле pipedriveId в ответах', () => {
    it('сделка, контакт и организация со ссылкой 12345 — pipedriveId 12345; без ссылки — null', async () => {
      const linkedDeal = await deal()
      const plainDeal = await deal()
      const linkedContact = await contact()
      const plainContact = await contact()
      const linkedOrganization = await organization()
      const plainOrganization = await organization()
      await link(projectA, 'deal', linkedDeal, 12345)
      await link(projectA, 'contact', linkedContact, 12345)
      await link(projectA, 'organization', linkedOrganization, 12345)

      const one = async <T>(path: string) => json<T>(await full.api('GET', path))
      expect((await one<DealView>(`/v1/deals/${linkedDeal}`)).pipedriveId).toBe(12345)
      expect((await one<DealView>(`/v1/deals/${plainDeal}`)).pipedriveId).toBeNull()
      expect((await one<ContactView>(`/v1/contacts/${linkedContact}`)).pipedriveId).toBe(12345)
      expect((await one<ContactView>(`/v1/contacts/${plainContact}`)).pipedriveId).toBeNull()
      expect(
        (await one<OrganizationView>(`/v1/organizations/${linkedOrganization}`)).pipedriveId,
      ).toBe(12345)
      expect(
        (await one<OrganizationView>(`/v1/organizations/${plainOrganization}`)).pipedriveId,
      ).toBeNull()

      // Строки списка сделок — тоже, одним запросом на страницу.
      const page = await one<Page<BoardDeal>>('/v1/deals?limit=200')
      const row = (id: string) => page.data.find((item) => item.id === id)?.pipedriveId
      expect([row(linkedDeal), row(plainDeal)]).toEqual([12345, null])

      // Сессия видит то же, что ключ.
      const session = await json<DealView>(
        await admin.api('GET', `/v1/deals/${linkedDeal}`, { project: projectA }),
      )
      expect(session.pipedriveId).toBe(12345)
    })
  })

  describe('отбор pipedrive_id', () => {
    let dealA: string
    let contactA: string
    let organizationA: string
    let dealB: string
    let contactB: string
    let organizationB: string

    beforeAll(async () => {
      dealA = await deal()
      contactA = await contact()
      organizationA = await organization()
      await link(projectA, 'deal', dealA, 70001)
      await link(projectA, 'contact', contactA, 70001)
      await link(projectA, 'organization', organizationA, 70001)
      // Тот же номер в проекте B: ключ проекта A его не находит.
      dealB = await deal({ projectId: projectB })
      contactB = await contact(projectB)
      organizationB = await organization(projectB)
      await link(projectB, 'deal', dealB, 70001)
      await link(projectB, 'contact', contactB, 70001)
      await link(projectB, 'organization', organizationB, 70001)
      // Только в проекте B.
      const onlyB = await deal({ projectId: projectB })
      await link(projectB, 'deal', onlyB, 70002)
      await link(projectB, 'contact', await contact(projectB), 70002)
      await link(projectB, 'organization', await organization(projectB), 70002)
    })

    it('ключ находит сделку, контакт и организацию своего проекта по номеру', async () => {
      const deals = await json<Page<BoardDeal>>(await byPipedrive(full, 'deals', '70001'))
      expect(deals.data.map((d) => [d.id, d.pipedriveId])).toEqual([[dealA, 70001]])
      const contacts = await json<ContactSearchPage>(await byPipedrive(full, 'contacts', '70001'))
      expect(contacts).toMatchObject({ next_cursor: null, outOfScope: null })
      expect(contacts.data.map((c) => [c.id, c.pipedriveId])).toEqual([[contactA, 70001]])
      const organizations = await json<Page<OrganizationView>>(
        await byPipedrive(full, 'organizations', '70001'),
      )
      expect(organizations.next_cursor).toBeNull()
      expect(organizations.data.map((o) => [o.id, o.pipedriveId])).toEqual([[organizationA, 70001]])
    })

    it('ключ проекта B находит только свои записи с тем же номером', async () => {
      const ids = async (list: string) =>
        (await json<Page<{ id: string }>>(await byPipedrive(keyB, list, '70001'))).data.map(
          (item) => item.id,
        )
      expect(await ids('deals')).toEqual([dealB])
      expect(await ids('contacts')).toEqual([contactB])
      expect(await ids('organizations')).toEqual([organizationB])
    })

    it('номер, который есть только в другом проекте, и несуществующий — пустой список', async () => {
      for (const value of ['70002', '99999999']) {
        for (const list of ['deals', 'contacts', 'organizations']) {
          const res = await byPipedrive(full, list, value)
          const text = await res.text()
          expect([list, value, res.status], text).toEqual([list, value, 200])
          const page = JSON.parse(text) as Page<unknown> & { outOfScope?: unknown }
          expect([list, value, page.data, page.outOfScope ?? null]).toEqual([list, value, [], null])
        }
      }
    })

    it('сессия отбирает так же, как ключ', async () => {
      const get = async (list: string) =>
        (
          await json<Page<{ id: string }>>(
            await admin.api('GET', `/v1/${list}?pipedrive_id=70001`, { project: projectA }),
          )
        ).data.map((item) => item.id)
      expect(await get('deals')).toEqual([dealA])
      expect(await get('contacts')).toEqual([contactA])
      expect(await get('organizations')).toEqual([organizationA])
    })

    it('без status и archived находится и выигранная сделка в архиве; переданные — действуют', async () => {
      const closed = await deal({ status: 'won', archived: true })
      await link(projectA, 'deal', closed, 70003)
      const ids = async (extra: string) =>
        (await json<Page<BoardDeal>>(await byPipedrive(full, 'deals', '70003', extra))).data.map(
          (d) => d.id,
        )
      expect(await ids('')).toEqual([closed])
      expect(await ids('&status=open')).toEqual([])
      expect(await ids('&archived=false')).toEqual([])
      const session = await json<Page<BoardDeal>>(
        await admin.api('GET', '/v1/deals?pipedrive_id=70003', { project: projectA }),
      )
      expect(session.data.map((d) => d.id)).toEqual([closed])
    })

    it('сделка, контакт и организация в корзине и слитые сделка и контакт не находятся', async () => {
      const trashedDeal = await deal()
      const mergedDeal = await deal()
      const survivorDeal = await deal()
      const trashedContact = await contact()
      const mergedContact = await contact()
      const survivorContact = await contact()
      const trashedOrganization = await organization()
      await link(projectA, 'deal', trashedDeal, 70004)
      await link(projectA, 'deal', mergedDeal, 70005)
      await link(projectA, 'contact', trashedContact, 70004)
      await link(projectA, 'contact', mergedContact, 70005)
      await link(projectA, 'organization', trashedOrganization, 70004)
      const now = new Date()
      await h.owner
        .updateTable('deal')
        .set({ deleted_at: now })
        .where('id', '=', trashedDeal)
        .execute()
      await h.owner
        .updateTable('deal')
        .set({ merged_into_id: survivorDeal, merged_at: now })
        .where('id', '=', mergedDeal)
        .execute()
      await h.owner
        .updateTable('contact')
        .set({ deleted_at: now })
        .where('id', '=', trashedContact)
        .execute()
      await h.owner
        .updateTable('contact')
        .set({ merged_into_id: survivorContact, merged_at: now })
        .where('id', '=', mergedContact)
        .execute()
      await h.owner
        .updateTable('organization')
        .set({ deleted_at: now })
        .where('id', '=', trashedOrganization)
        .execute()
      for (const [list, value] of [
        ['deals', '70004'],
        ['deals', '70005'],
        ['contacts', '70004'],
        ['contacts', '70005'],
        ['organizations', '70004'],
      ] as const) {
        const page = await json<Page<{ id: string }>>(await byPipedrive(full, list, value))
        expect([list, value, page.data]).toEqual([list, value, []])
      }
    })

    it('счётчик сделок принимает pipedrive_id', async () => {
      const count = await json<{ count: number }>(
        await full.api('GET', '/v1/deals/count?pipedrive_id=70001'),
      )
      expect(count.count).toBe(1)
      const none = await json<{ count: number }>(
        await full.api('GET', '/v1/deals/count?pipedrive_id=99999999'),
      )
      expect(none.count).toBe(0)
    })
  })

  describe('две ссылки у одной записи (объединение в Pipedrive)', () => {
    it('pipedriveId — самая ранняя по времени создания ссылка, при равенстве — меньший номер', async () => {
      const early = new Date('2026-12-01T10:00:00Z')
      const late = new Date('2026-12-05T10:00:00Z')
      // Победитель — своя ссылка 90020 раньше переведённой 90010 (номер проигравшей меньше).
      const winner = await deal()
      await link(projectA, 'deal', winner, 90020, early)
      await link(projectA, 'deal', winner, 90010, late)
      // Время создания одинаковое — меньший номер.
      const tie = await deal()
      await link(projectA, 'deal', tie, 90031, early)
      await link(projectA, 'deal', tie, 90030, early)
      // Контакт и организация — по тому же правилу.
      const contactWinner = await contact()
      await link(projectA, 'contact', contactWinner, 90020, early)
      await link(projectA, 'contact', contactWinner, 90010, late)
      const organizationWinner = await organization()
      await link(projectA, 'organization', organizationWinner, 90020, early)
      await link(projectA, 'organization', organizationWinner, 90010, late)

      const one = async <T>(path: string) => json<T>(await full.api('GET', path))
      expect((await one<DealView>(`/v1/deals/${winner}`)).pipedriveId).toBe(90020)
      expect((await one<DealView>(`/v1/deals/${tie}`)).pipedriveId).toBe(90030)
      const page = await one<Page<BoardDeal>>('/v1/deals?limit=200')
      const row = (id: string) => page.data.find((item) => item.id === id)?.pipedriveId
      expect([row(winner), row(tie)]).toEqual([90020, 90030])
      expect((await one<ContactView>(`/v1/contacts/${contactWinner}`)).pipedriveId).toBe(90020)
      expect(
        (await one<OrganizationView>(`/v1/organizations/${organizationWinner}`)).pipedriveId,
      ).toBe(90020)

      // Номер проигравшей находит победителя — ссылка ведёт на него.
      const ids = async (list: string, value: string) =>
        (await json<Page<{ id: string }>>(await byPipedrive(full, list, value))).data.map(
          (item) => item.id,
        )
      expect(await ids('deals', '90010')).toEqual([winner])
      expect(await ids('deals', '90020')).toEqual([winner])
      expect(await ids('contacts', '90010')).toEqual([contactWinner])
      expect(await ids('organizations', '90010')).toEqual([organizationWinner])
    })
  })

  describe('охват роли', () => {
    it('сделка вне охвата ключа не отдаётся; сделка общей очереди — да', async () => {
      const foreign = await deal({ owner: manager.id })
      const queue = await deal()
      await link(projectA, 'deal', foreign, 80001)
      await link(projectA, 'deal', queue, 80002)
      const res = await byPipedrive(own, 'deals', '80001')
      const text = await res.text()
      expect(res.status, text).toBe(200)
      expect(JSON.parse(text)).toMatchObject({ data: [], next_cursor: null })
      expect(text).not.toContain(foreign)
      const shared = await json<Page<BoardDeal>>(await byPipedrive(own, 'deals', '80002'))
      expect(shared.data.map((d) => d.id)).toEqual([queue])
    })

    it('контакт вне охвата ключа — outOfScope без его данных', async () => {
      const foreign = await contact(projectA, manager.id)
      await link(projectA, 'contact', foreign, 80003)
      const res = await byPipedrive(own, 'contacts', '80003')
      const text = await res.text()
      expect(res.status, text).toBe(200)
      expect(JSON.parse(text)).toEqual({
        data: [],
        next_cursor: null,
        outOfScope: { managerName: null },
        possibleMatches: [],
      })
      expect(text).not.toContain(foreign)
      // Ключ со всеми правами видит его как обычно.
      const visible = await json<ContactSearchPage>(await byPipedrive(full, 'contacts', '80003'))
      expect(visible.data.map((c) => c.id)).toEqual([foreign])
    })
  })

  describe('отказы', () => {
    it('pipedrive_id вместе с phone, email, filter_id или name — 400', async () => {
      const filterId = '00000000-0000-4000-8000-000000000001'
      for (const extra of [
        '&phone=0671234567',
        '&email=a@example.test',
        `&filter_id=${filterId}`,
      ]) {
        const res = await byPipedrive(full, 'contacts', '12345', extra)
        expect([extra, res.status]).toEqual([extra, 400])
        expect(await problemOf(res)).toMatchObject({
          code: 'INVALID_CONTACT',
          details: { path: 'pipedrive_id' },
        })
      }
      for (const extra of ['&name=Тест', `&filter_id=${filterId}`]) {
        const res = await byPipedrive(full, 'organizations', '12345', extra)
        expect([extra, res.status]).toEqual([extra, 400])
        expect(await problemOf(res)).toMatchObject({
          code: 'INVALID_ORGANIZATION',
          details: { path: 'pipedrive_id' },
        })
      }
    })

    it('не число, ноль, дробь, минус и больше 2^53 − 1 — 400 с путём pipedrive_id', async () => {
      const codes = {
        deals: 'INVALID_DEAL',
        contacts: 'INVALID_CONTACT',
        organizations: 'INVALID_ORGANIZATION',
      } as const
      for (const value of ['abc', '', '0', '1.5', '-1', '12a', '9007199254740992']) {
        for (const [list, code] of Object.entries(codes)) {
          const res = await byPipedrive(full, list, value)
          expect([list, value, res.status]).toEqual([list, value, 400])
          expect([list, value, await problemOf(res)]).toEqual([
            list,
            value,
            pathError(code, 'pipedrive_id'),
          ])
        }
      }
      // Наибольшее допустимое — 2^53 − 1: ссылки нет, пустой список.
      const max = await byPipedrive(full, 'deals', '9007199254740991')
      expect(max.status).toBe(200)
    })
  })

  it('OpenAPI описывает поле pipedriveId и параметр pipedrive_id трёх списков', async () => {
    type Operation = { parameters?: { name: string; in: string }[] }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    for (const schema of ['Deal', 'DealListItem', 'Contact', 'Organization']) {
      expect([schema, doc.components.schemas[schema]?.properties?.pipedriveId]).toEqual([
        schema,
        expect.anything(),
      ])
    }
    for (const path of ['/deals', '/contacts', '/organizations']) {
      const names = (doc.paths[path]?.get?.parameters ?? [])
        .filter((p) => p.in === 'query')
        .map((p) => p.name)
      expect([path, names]).toEqual([path, expect.arrayContaining(['pipedrive_id'])])
    }
  })
})
