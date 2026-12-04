import type { SavedFilterResponse } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'

// Старый путь /v1/saved-filters снят (тикет crm-filters/08): экраны читают и сохраняют фильтры
// через /v1/filters. Старый путь отвечает 404 на любой метод; /v1/filters работает. Имена —
// выдуманные.

const OPEN = { and: [{ field: 'status', op: 'eq', value: 'open' }] }

describe('старый путь /v1/saved-filters', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_saved_filters_gone')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Без старого шляху')).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('GET, POST и DELETE старым путём — 404; тот же фильтр через /v1/filters — 201 и в списке', async () => {
    const created = await admin.api('POST', '/v1/filters', {
      project,
      body: { type: 'deals', name: 'Відкриті', visibility: 'personal', conditions: OPEN },
    })
    expect(created.status).toBe(201)
    const filter = (await created.json()) as SavedFilterResponse

    expect((await admin.api('GET', '/v1/saved-filters?entity=deals', { project })).status).toBe(404)
    expect(
      (
        await admin.api('POST', '/v1/saved-filters', {
          project,
          body: { entity: 'deals', name: 'Старий', visibility: 'personal', filter: OPEN },
        })
      ).status,
    ).toBe(404)
    expect((await admin.api('DELETE', `/v1/saved-filters/${filter.id}`, { project })).status).toBe(
      404,
    )

    const list = await admin.api('GET', '/v1/filters?type=deals', { project })
    expect(list.status).toBe(200)
    expect(((await list.json()) as SavedFilterResponse[]).map((f) => f.id)).toContain(filter.id)
  })
})
