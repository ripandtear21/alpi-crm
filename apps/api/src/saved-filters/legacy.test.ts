import { fullPermissions, type SavedFilterResponse, type SavedFilterSummary } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Старый путь /v1/saved-filters (экраны до тикета crm-filters/08) после тикета crm-filters/04:
// прежний контракт (entity, filter, canDelete), но видимость и права — те же, что у /v1/filters
// (store.ts). Встроенный фильтр не удаляется и администратором; личный фильтр ключа API в списке
// сессии не виден; фильтр ключа с видимостью «проект» и встроенный отдаются в прежнем контракте
// (ownerId — строка: автора-пользователя у них нет). Остальные проверки старого пути — в
// apps/api/src/filters/lists.test.ts и custom-fields.test.ts. Имена — выдуманные.

const OPEN = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

describe('старый путь /v1/saved-filters', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let key: KeyClient
  let system: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  const legacyList = async () =>
    json<SavedFilterSummary[]>(
      await admin.api('GET', '/v1/saved-filters?entity=deals', { project: projectA }),
    )

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filters_legacy')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Старий шлях')).id
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    // Встроенный фильтр сделок, первый по названию: четыре встроенных проект получил триггером
    // миграции 0042_builtin_filters.
    system = (
      await h.owner
        .selectFrom('saved_filter')
        .select('id')
        .where('project_id', '=', projectA)
        .where('entity', '=', 'deals')
        .where('builtin_key', 'is not', null)
        .orderBy('name')
        .orderBy('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('встроенный фильтр старым путём не удаляется и администратором — 403', async () => {
    const res = await admin.api('DELETE', `/v1/saved-filters/${system}`, { project: projectA })
    expect(res.status).toBe(403)
    expect(await problemOf(res)).toMatchObject({ code: 'BUILTIN_FILTER_READONLY' })
    const row = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('id', '=', system)
      .executeTakeFirst()
    expect(row?.id).toBe(system)
  })

  it('личный фильтр ключа в старом списке не виден; удалить его старым путём — 404', async () => {
    const own = await json<SavedFilterResponse>(
      await key.api('POST', '/v1/filters', {
        body: { type: 'deals', name: 'Особистий ключа', visibility: 'personal', conditions: OPEN },
      }),
      201,
    )
    expect((await legacyList()).map((f) => f.id)).not.toContain(own.id)
    expect(
      (await admin.api('DELETE', `/v1/saved-filters/${own.id}`, { project: projectA })).status,
    ).toBe(404)
  })

  it('фильтр ключа с видимостью «проект» и встроенный отдаются в прежнем контракте', async () => {
    const shared = await json<SavedFilterResponse>(
      await key.api('POST', '/v1/filters', {
        body: { type: 'deals', name: 'Проєкт ключа', visibility: 'project', conditions: OPEN },
      }),
      201,
    )
    const list = await legacyList()
    expect(list.find((f) => f.id === shared.id)).toEqual({
      id: shared.id,
      entity: 'deals',
      name: 'Проєкт ключа',
      visibility: 'project',
      teamId: null,
      ownerId: '',
      filter: OPEN,
      unavailableConditions: 0,
      // Администратор проекта меняет и удаляет любой видимый не встроенный фильтр.
      canDelete: true,
      createdAt: expect.any(String),
    })
    expect(list.find((f) => f.id === system)).toMatchObject({
      entity: 'deals',
      ownerId: '',
      canDelete: false,
    })
    // Встроенный — первым, как в /v1/filters.
    expect(list[0]?.id).toBe(system)
  })
})
