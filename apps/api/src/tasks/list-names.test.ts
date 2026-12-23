import { ROLE_TEMPLATES, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { TaskListItem } from './list.ts'

// Названия связей в списке задач, `GET /v1/tasks?include=names` (тикет crm-build/24): экран
// «Задачі» получает их вместе с задачами, а не карточкой на запись. Правило проверяется против
// самих карточек: название есть ровно у той записи, чью карточку тот же человек (или ключ) может
// открыть, и оно то же; остальное — null. Имена и названия — выдуманные.

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

type Kind = 'deals' | 'contacts' | 'organizations'
type Client = Pick<KeyClient, 'api'>

describe('GET /v1/tasks?include=names', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let blind: SignedInUser
  let projectA: string
  let projectB: string
  let key: KeyClient
  let ownKey: KeyClient
  /** Все связи задач проекта А: вид → id записей. */
  const linked: Record<Kind, string[]> = { deals: [], contacts: [], organizations: [] }

  /**
   * Проект с сотней записей, связанных с задачами менеджера: свои и чужие, в корзине, слитые;
   * у каждой задачи — сделка, организация и двое людей.
   */
  async function fill(projectId: string, note: string) {
    const typeId = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectId, name: 'Дзвінок (назви)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: 'names', name: 'Воронка', position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const contact = async (n: string, fields: object = {}) =>
      (
        await h.owner
          .insertInto('contact')
          .values({
            project_id: projectId,
            first_name: 'Клієнт',
            last_name: `${note} ${n}`,
            ...fields,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    // Основной контакт сделок и цель слияний — не связан ни с одной задачей.
    const base = await contact('основний')
    const deal = async (n: string, fields: object = {}) =>
      (
        await h.owner
          .insertInto('deal')
          .values({
            project_id: projectId,
            title: `Угода ${note} ${n}`,
            pipeline_id: pipeline.id,
            stage_id: stage.id,
            // Выиграна: открытая сделка у контакта может быть только одна.
            status: 'won',
            won_at: new Date(),
            amount: 0,
            primary_contact_id: base,
            ...fields,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const survivor = await deal('основна')
    const now = new Date()
    const states = [{}, { deleted_at: now }, { merged: true }, {}] as {
      deleted_at?: Date
      merged?: boolean
    }[]
    for (let i = 0; i < 25; i++) {
      const { merged, ...state } = states[i % 4] as (typeof states)[number]
      const mergedInto = (id: string) => (merged ? { merged_into_id: id, merged_at: now } : {})
      const owner = [manager.id, admin.id, null][i % 3] ?? null
      const dealId = await deal(String(i), { owner_id: owner, ...state, ...mergedInto(survivor) })
      const contacts = [
        await contact(`${i}а`, { created_by: owner, ...state, ...mergedInto(base) }),
        await contact(`${i}б`, { created_by: admin.id }),
      ]
      // Второй человек — участник сделки: виден тому, кому видна она.
      if (i % 2 === 0) {
        await h.owner
          .insertInto('deal_participant')
          .values({ project_id: projectId, deal_id: dealId, contact_id: contacts[1] as string })
          .execute()
      }
      const organizationId = (
        await h.owner
          .insertInto('organization')
          .values({ project_id: projectId, name: `ТОВ ${note} ${i}`, deleted_at: state.deleted_at })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
      const { id } = await h.owner
        .insertInto('task')
        .values({
          project_id: projectId,
          type_id: typeId,
          subject: `Задача ${i}`,
          created_by: manager.id,
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          owner_id: manager.id,
          deal_id: dealId,
          organization_id: organizationId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('task_contact')
        .values(contacts.map((contact_id) => ({ project_id: projectId, task_id: id, contact_id })))
        .execute()
      if (projectId === projectA) {
        linked.deals.push(dealId)
        linked.contacts.push(...contacts)
        linked.organizations.push(organizationId)
      }
    }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_list_names')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    blind = await h.signIn()
    projectA = (await h.createProject(admin, 'Назви А')).id
    projectB = (await h.createProject(admin, 'Назви Б')).id
    for (const id of [projectA, projectB]) await h.addMember(id, manager.id, 'manager')
    await h.addMember(projectA, blind.id, 'manager')
    // Видит все задачи, но ни сделок, ни людей, ни организаций смотреть не может.
    const role = await createRole(h, projectA, {
      ...MANAGER,
      actions: { ...MANAGER.actions, deals: [], contacts: [], organizations: [] },
      scopes: { ...MANAGER.scopes, tasks: { read: 'all', write: 'own' } },
    })
    await h.owner
      .updateTable('project_member')
      .set({ role_id: role })
      .where('project_id', '=', projectA)
      .where('user_id', '=', blind.id)
      .execute()
    await fill(projectA, 'А')
    await fill(projectB, 'Б')
    const keyFor = async (scope: 'all' | 'own') =>
      createApiKey(
        h,
        admin,
        projectA,
        await createRole(h, projectA, {
          ...MANAGER,
          scopes: {
            ...MANAGER.scopes,
            tasks: { read: 'all', write: 'all' },
            deals: { read: scope, write: scope },
            contacts: { read: scope, write: scope },
          },
        }),
      )
    key = await keyFor('all')
    ownKey = await keyFor('own')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function list(client: Client, query: string, project = projectA): Promise<TaskListItem[]> {
    const res = await client.api('GET', `/v1/tasks?limit=200&${query}`, { project })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    return (JSON.parse(text) as { data: TaskListItem[] }).data
  }

  /** Название записи по её карточке; null — карточка не открывается. */
  async function cardName(client: Client, kind: Kind, id: string): Promise<string | null> {
    const res = await client.api('GET', `/v1/${kind}/${id}`, { project: projectA })
    if (!res.ok) {
      expect([403, 404]).toContain(res.status)
      return null
    }
    const body = (await res.json()) as Record<'title' | 'name' | 'firstName' | 'lastName', string>
    if (kind === 'deals') return body.title
    return kind === 'contacts' ? `${body.firstName} ${body.lastName}` : body.name
  }

  it('сотня связей одним запросом: название — ровно у тех, чью карточку можно открыть', async () => {
    const seen: Record<string, number> = {}
    const clients: Record<string, Client> = { admin, manager, blind, key, ownKey }
    for (const [who, client] of Object.entries(clients)) {
      const cards = new Map<string, string | null>()
      for (const kind of ['deals', 'contacts', 'organizations'] as const) {
        for (const id of linked[kind]) cards.set(id, await cardName(client, kind, id))
      }
      expect(cards.size).toBe(100)
      const rows = await list(client, 'include=names')
      expect(rows, who).toHaveLength(25)
      for (const row of rows) {
        expect(row.names, `${who}, ${row.subject}`).toEqual({
          deal: cards.get(row.dealId as string),
          organization: cards.get(row.organizationId as string),
          contacts: row.contactIds.map((id) => cards.get(id)),
        })
      }
      seen[who] = [...cards.values()].filter((name) => name !== null).length
    }
    // Проверка не пустая: у каждого — свой набор, у роли без прав — ничего.
    expect(seen.blind).toBe(0)
    expect(seen.manager).toBeGreaterThan(20)
    expect(seen.manager).toBeLessThan(seen.admin as number)
    expect(seen.ownKey).toBeLessThan(seen.key as number)
    expect(seen.admin).toBeLessThan(100)
  })

  it('закрытого названия нет нигде в ответе', async () => {
    const res = await blind.api('GET', '/v1/tasks?limit=200&include=names', { project: projectA })
    const text = await res.text()
    expect(text).toContain('"names"')
    expect(text).not.toContain('Угода')
    expect(text).not.toContain('Клієнт')
    expect(text).not.toContain('ТОВ')
  })

  it('без include названий в ответе нет; неизвестное значение — 400', async () => {
    for (const row of await list(manager, 'done=all')) expect(row).not.toHaveProperty('names')
    const bad = await manager.api('GET', '/v1/tasks?include=other', { project: projectA })
    expect(bad.status).toBe(400)
    expect((await problemOf(bad)).code).toBe('INVALID_TASK')
  })

  it('другой проект — только свои названия', async () => {
    const rows = await list(manager, 'include=names', projectB)
    expect(rows).toHaveLength(25)
    const text = JSON.stringify(rows)
    expect(text).toContain('Угода Б')
    expect(text).not.toMatch(/ А \d/)
    // Ключ — только в своём проекте: с чужим в заголовке — отказ.
    const denied = await key.api('GET', '/v1/tasks?include=names', { project: projectB })
    expect(denied.ok).toBe(false)
  })
})
