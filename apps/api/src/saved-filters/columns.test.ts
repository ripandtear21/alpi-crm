import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FilterGroup,
  fullPermissions,
  type SavedFilterResponse,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Столбцы, сохранённые с фильтром (тикет crm-filters/23; .scratch/crm-filters/spec.md, «Модель
// данных», «API»), на настоящем PostgreSQL, API ходит ролью приложения: `columns` в POST, PATCH
// и ответе GET в том же порядке; PATCH с null снимает; незнакомый ключ, столбец другой
// сущности, больше 50 — 400 INVALID_FILTER с путём; поле другой сущности — 422
// CUSTOM_FIELD_UNKNOWN; столбец поля в архиве в ответе пропущен; ключ API задаёт столбцы так
// же. Имена — выдуманные.

const OPEN: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

describe('API /v1/filters: столбцы фильтра', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let score: FieldDefinitionSummary
  let city: FieldDefinitionSummary
  let key: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const create = (body: Record<string, unknown>) =>
    admin.api('POST', '/v1/filters', {
      project: projectA,
      body: {
        type: 'deals',
        name: 'Зі стовпцями',
        visibility: 'personal',
        conditions: OPEN,
        ...body,
      },
    })

  const patch = (id: string, body: Record<string, unknown>) =>
    admin.api('PATCH', `/v1/filters/${id}`, { project: projectA, body })

  const get = async (id: string) =>
    json<SavedFilterResponse>(await admin.api('GET', `/v1/filters/${id}`, { project: projectA }))

  async function field(entity: 'deal' | 'contact', code: string) {
    const group = await json<FieldGroupSummary>(
      await admin.api('POST', '/v1/field-groups', {
        project: projectA,
        body: { entity, nameUk: `Група ${code}` },
      }),
      201,
    )
    return json<FieldDefinitionSummary>(
      await admin.api('POST', '/v1/fields', {
        project: projectA,
        body: { groupId: group.id, nameUk: `Поле ${code}`, code, type: 'number' },
      }),
      201,
    )
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filter_columns')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Стовпці фільтрів')).id
    score = await field('deal', 'score')
    city = await field('contact', 'city')
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('POST с columns сохраняет, GET отдаёт их в том же порядке; код поля — как custom.<id>', async () => {
    const created = await json<SavedFilterResponse>(
      await create({ columns: ['amount', 'custom.score', 'title', 'stage'] }),
      201,
    )
    const expected = ['amount', `custom.${score.id}`, 'title', 'stage']
    expect(created.columns).toEqual(expected)
    expect((await get(created.id)).columns).toEqual(expected)
    const listed = await json<SavedFilterResponse[]>(
      await admin.api('GET', '/v1/filters?type=deals', { project: projectA }),
    )
    expect(listed.find((f) => f.id === created.id)?.columns).toEqual(expected)
  })

  it('без columns и с null — фильтр без столбцов', async () => {
    const plain = await json<SavedFilterResponse>(await create({}), 201)
    expect(plain.columns).toBeNull()
    const empty = await json<SavedFilterResponse>(await create({ columns: null }), 201)
    expect((await get(empty.id)).columns).toBeNull()
  })

  it('PATCH меняет столбцы, PATCH с null снимает, без columns — не трогает', async () => {
    const created = await json<SavedFilterResponse>(await create({ columns: ['title'] }), 201)
    const changed = await json<SavedFilterResponse>(
      await patch(created.id, { columns: ['owner', 'title'] }),
    )
    expect(changed.columns).toEqual(['owner', 'title'])
    const renamed = await json<SavedFilterResponse>(await patch(created.id, { name: 'Нова назва' }))
    expect(renamed.columns).toEqual(['owner', 'title'])
    const cleared = await json<SavedFilterResponse>(await patch(created.id, { columns: null }))
    expect(cleared.columns).toBeNull()
    expect((await get(created.id)).columns).toBeNull()
  })

  it('незнакомый ключ и столбец контактов у фильтра сделок — 400 с path', async () => {
    let res = await create({ columns: ['title', 'nope'] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({
      code: 'INVALID_FILTER',
      details: { path: 'columns.1' },
    })
    res = await create({ columns: ['phone'] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({
      code: 'INVALID_FILTER',
      details: { path: 'columns.0' },
    })
    // Столбец сделок у фильтра задач — тоже чужой.
    res = await create({ type: 'tasks', conditions: { and: [] }, columns: ['subject', 'amount'] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({ details: { path: 'columns.1' } })
    const created = await json<SavedFilterResponse>(await create({ columns: ['title'] }), 201)
    res = await patch(created.id, { columns: ['title', 'email'] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({ details: { path: 'columns.1' } })
    expect((await get(created.id)).columns).toEqual(['title'])
  })

  it('51 столбец — 400; пустой набор и повтор — 400', async () => {
    const fiftyOne = Array.from({ length: 51 }, () => 'title')
    let res = await create({ columns: fiftyOne })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({
      code: 'INVALID_FILTER',
      details: { path: 'columns' },
    })
    res = await create({ columns: [] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({ details: { path: 'columns' } })
    res = await create({ columns: ['title', 'amount', 'title'] })
    expect(res.status).toBe(400)
    expect(await problemOf(res)).toMatchObject({ details: { path: 'columns.2' } })
  })

  it('код поля контакта у фильтра сделок — 422 CUSTOM_FIELD_UNKNOWN', async () => {
    for (const column of ['custom.city', `custom.${city.id}`, 'custom.missing']) {
      const res = await create({ columns: ['title', column] })
      expect(res.status, column).toBe(422)
      expect(await problemOf(res)).toMatchObject({ code: 'CUSTOM_FIELD_UNKNOWN' })
    }
    // У фильтра контактов то же поле — свой столбец.
    const contacts = await json<SavedFilterResponse>(
      await create({ type: 'contacts', conditions: { and: [] }, columns: ['name', 'custom.city'] }),
      201,
    )
    expect(contacts.columns).toEqual(['name', `custom.${city.id}`])
  })

  it('столбец поля, убранного в архив, в ответе пропущен', async () => {
    const extra = await field('deal', 'extra')
    const created = await json<SavedFilterResponse>(
      await create({ columns: ['title', `custom.${extra.id}`, 'amount'] }),
      201,
    )
    await h.owner
      .updateTable('field_definition')
      .set({ archived_at: new Date() })
      .where('id', '=', extra.id)
      .execute()
    expect((await get(created.id)).columns).toEqual(['title', 'amount'])
  })

  it('ключ API задаёт и снимает столбцы своего фильтра', async () => {
    const created = await json<SavedFilterResponse>(
      await key.api('POST', '/v1/filters', {
        body: {
          type: 'deals',
          name: 'Фільтр ключа',
          visibility: 'personal',
          conditions: OPEN,
          columns: ['title', 'custom.score'],
        },
      }),
      201,
    )
    expect(created.columns).toEqual(['title', `custom.${score.id}`])
    const cleared = await json<SavedFilterResponse>(
      await key.api('PATCH', `/v1/filters/${created.id}`, { body: { columns: null } }),
    )
    expect(cleared.columns).toBeNull()
  })
})
