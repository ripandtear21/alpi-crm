import { type FilterGroup, fullPermissions, type SavedFilterResponse } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'

// Отбор `pipedrive_id` в GET /v1/filters (тикет crm-integrations-api/12) на настоящем PostgreSQL,
// API ходит ролью приложения: перенесённый фильтр находится по id Pipedrive сессией и ключом API,
// видимость прежняя (store.ts), та же нумерация в другом проекте не мешает, неверное значение —
// 400, параметр — в описании OpenAPI. Названия и номера — выдуманные.

const OPEN: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

describe('GET /v1/filters?pipedrive_id=', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let teamlead: SignedInUser
  let manager: SignedInUser
  let stranger: SignedInUser
  let projectA: string
  let projectB: string
  let keyA: KeyClient
  let otherKeyA: KeyClient
  let keyB: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Фильтр автора `client`, помеченный перенесённым: id Pipedrive ставит служебное подключение. */
  async function imported(
    client: Pick<KeyClient, 'api'> | SignedInUser,
    pipedriveId: number,
    body: Record<string, unknown>,
    project = projectA,
  ): Promise<string> {
    const { id } = await json<SavedFilterResponse>(
      await client.api('POST', '/v1/filters', {
        project,
        body: { type: 'deals', conditions: OPEN, visibility: 'project', ...body },
      }),
      201,
    )
    await h.owner
      .updateTable('saved_filter')
      .set({ source_pipedrive_id: pipedriveId })
      .where('id', '=', id)
      .execute()
    return id
  }

  const bySession = (user: SignedInUser, query: string, project = projectA) =>
    user.api('GET', `/v1/filters?${query}`, { project })
  const byKey = (key: KeyClient, query: string) => key.api('GET', `/v1/filters?${query}`)
  const ids = async (res: Response) => (await json<SavedFilterResponse[]>(res)).map((f) => f.id)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filters_pipedrive_id')
    admin = await h.signIn('owner')
    teamlead = await h.signIn()
    manager = await h.signIn()
    stranger = await h.signIn()
    projectA = (await h.createProject(admin, 'Проєкт А')).id
    projectB = (await h.createProject(admin, 'Проєкт Б')).id
    await h.addMember(projectA, teamlead.id, 'teamlead')
    await h.addMember(projectA, manager.id, 'manager')
    await h.addMember(projectA, stranger.id, 'manager')
    await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectA, name: 'Команда', lead_user_id: teamlead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [teamlead.id, manager.id].map((userId) => ({
            project_id: projectA,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
    })
    const key = async (projectId: string) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, fullPermissions()))
    keyA = await key(projectA)
    otherKeyA = await key(projectA)
    keyB = await key(projectB)
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('перенесённый фильтр 735 находится сессией и ключом; в ответе sourcePipedriveId, без pipedriveId', async () => {
    const id = await imported(admin, 735, { name: 'Перенесений 735' })
    // Соседи: другой id Pipedrive и фильтр без него — в ответ не попадают.
    await imported(admin, 736, { name: 'Перенесений 736' })
    await json(
      await admin.api('POST', '/v1/filters', {
        project: projectA,
        body: { type: 'deals', name: 'Свій', visibility: 'project', conditions: OPEN },
      }),
      201,
    )
    for (const res of [
      await bySession(admin, 'type=deals&pipedrive_id=735'),
      await bySession(manager, 'type=deals&pipedrive_id=735'),
      await byKey(keyA, 'type=deals&pipedrive_id=735'),
    ]) {
      const found = await json<SavedFilterResponse[]>(res)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ id, name: 'Перенесений 735', sourcePipedriveId: 735 })
      expect(found[0]).not.toHaveProperty('pipedriveId')
    }
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=99999'))).toEqual([])
  })

  it('вместе с type и q — через «І»', async () => {
    const deals = await imported(admin, 740, { name: 'VIP угоди' })
    const contacts = await imported(admin, 740, {
      type: 'contacts',
      name: 'VIP контакти',
      conditions: { and: [] },
    })
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=740'))).toEqual([deals])
    expect(await ids(await byKey(keyA, 'type=contacts&pipedrive_id=740'))).toEqual([contacts])
    expect(await ids(await byKey(keyA, 'type=organizations&pipedrive_id=740'))).toEqual([])
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=740&q=vip'))).toEqual([deals])
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=740&q=735'))).toEqual([])
  })

  it('личный фильтр другого пользователя не находится ни сессией, ни ключом', async () => {
    const id = await imported(manager, 750, { name: 'Особистий', visibility: 'personal' })
    expect(await ids(await bySession(manager, 'type=deals&pipedrive_id=750'))).toEqual([id])
    // Чужой личный не видят коллега по команде, участник вне её, администратор и ключ.
    for (const user of [teamlead, stranger, admin]) {
      expect(await ids(await bySession(user, 'type=deals&pipedrive_id=750'))).toEqual([])
    }
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=750'))).toEqual([])
  })

  it('командный фильтр находит своя команда и администратор; чужой участник и ключ — нет', async () => {
    const id = await imported(teamlead, 751, { name: 'Командний', visibility: 'team' })
    for (const user of [teamlead, manager, admin]) {
      expect(await ids(await bySession(user, 'type=deals&pipedrive_id=751'))).toEqual([id])
    }
    expect(await ids(await bySession(stranger, 'type=deals&pipedrive_id=751'))).toEqual([])
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=751'))).toEqual([])
  })

  it('личный фильтр ключа находит только он сам', async () => {
    const id = await imported(keyA, 752, { name: 'Особистий ключа', visibility: 'personal' })
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=752'))).toEqual([id])
    expect(await ids(await byKey(otherKeyA, 'type=deals&pipedrive_id=752'))).toEqual([])
    expect(await ids(await bySession(admin, 'type=deals&pipedrive_id=752'))).toEqual([])
  })

  it('изоляция: фильтр проекта A не находится в проекте B, у B — свой с тем же id', async () => {
    const ofA = await imported(admin, 760, { name: 'Фільтр А' })
    expect(await ids(await byKey(keyB, 'type=deals&pipedrive_id=760'))).toEqual([])
    const ofB = await imported(admin, 760, { name: 'Фільтр Б' }, projectB)
    expect(await ids(await byKey(keyB, 'type=deals&pipedrive_id=760'))).toEqual([ofB])
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=760'))).toEqual([ofA])
    expect(await ids(await bySession(admin, 'type=deals&pipedrive_id=760', projectB))).toEqual([
      ofB,
    ])
  })

  it('без права смотреть список сущности — 403 и с pipedrive_id', async () => {
    const permissions = fullPermissions()
    permissions.actions.deals = []
    const blind = await createApiKey(h, admin, projectA, await createRole(h, projectA, permissions))
    const res = await byKey(blind, 'type=deals&pipedrive_id=735')
    expect(res.status).toBe(403)
    expect(await problemOf(res)).toEqual({ code: 'PERMISSION_DENIED' })
  })

  it('не целое, не больше нуля и больше integer базы — 400 с путём pipedrive_id', async () => {
    for (const value of [
      'abc',
      '',
      '0',
      '-1',
      '1.5',
      '12a',
      '2147483648',
      '9007199254740991',
      '9007199254740992',
      '99999999999999999999',
    ]) {
      const query = `type=deals&pipedrive_id=${value}`
      for (const res of [await byKey(keyA, query), await bySession(admin, query)]) {
        expect([value, res.status]).toEqual([value, 400])
        expect([value, await problemOf(res)]).toEqual([
          value,
          pathError('INVALID_FILTER', 'pipedrive_id'),
        ])
      }
    }
    // Наибольшее допустимое — 2^31 − 1: такого фильтра нет, пустой список.
    expect(await ids(await byKey(keyA, 'type=deals&pipedrive_id=2147483647'))).toEqual([])
  })

  it('OpenAPI описывает параметр pipedrive_id; поля pipedriveId у фильтра нет', async () => {
    const doc = await json<{
      paths: Record<string, { get?: { parameters?: { name: string; in: string }[] } }>
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    expect(doc.paths['/filters']?.get?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'pipedrive_id', in: 'query', required: false }),
      ]),
    )
    const properties = doc.components.schemas.SavedFilter?.properties
    expect(properties).toHaveProperty('sourcePipedriveId')
    expect(properties).not.toHaveProperty('pipedriveId')
  })
})
