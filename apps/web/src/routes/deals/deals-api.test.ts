import { describe, expect, it } from 'vitest'
import { createDealsApi, DealsApiError } from './deals-api.ts'

// Клиент канбана, окно «Нова угода» (тикет crm-pipedrive-look/22): создание сделки отправляет
// организацию, ожидаемую дату закрытия и метки; поиск и создание организации — `/v1/organizations`;
// отказ — DealsApiError с кодом и подробностями.

const PROJECT_ID = '00000000-0000-4000-9500-0000000000aa'
const ORGANIZATION_ID = '00000000-0000-4000-9500-0000000000bb'
const LABEL_ID = '00000000-0000-4000-9500-0000000000cc'

interface Sent {
  url: string
  method: string
  project: string | null
  key: string | null
  body: unknown
}

function stub(respond: (sent: Sent) => Response) {
  const sent: Sent[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    const entry = {
      url: String(input),
      method: init?.method ?? 'GET',
      project: headers.get('x-project-id'),
      key: headers.get('idempotency-key'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    sent.push(entry)
    return respond(entry)
  }
  return { sent, api: createDealsApi(fetchImpl) }
}

describe('клиент «Нова угода»', () => {
  it('create отправляет organizationId, expectedCloseDate, labelIds и Idempotency-Key в POST /v1/deals', async () => {
    const { sent, api } = stub(() => Response.json({ id: 'deal-1' }, { status: 201 }))
    const input = {
      title: 'Марко — курс',
      pipelineId: 'p',
      stageId: 's',
      amount: 0,
      currency: 'EUR' as const,
      ownerId: 'user-1',
      contactId: 'c',
      organizationId: ORGANIZATION_ID,
      expectedCloseDate: '2026-12-31',
      labelIds: [LABEL_ID],
    }
    expect(await api.create(PROJECT_ID, input, 'key-1')).toEqual({ id: 'deal-1' })
    expect(sent).toEqual([
      { url: '/api/v1/deals', method: 'POST', project: PROJECT_ID, key: 'key-1', body: input },
    ])
  })

  it('организация: по id, поиск и создание', async () => {
    const { sent, api } = stub(() => Response.json({ id: ORGANIZATION_ID, name: 'Школа' }))
    await api.organization(PROJECT_ID, ORGANIZATION_ID)
    await api.searchOrganizations(PROJECT_ID, 'Шко')
    expect(await api.createOrganization(PROJECT_ID, 'Школа')).toEqual({
      id: ORGANIZATION_ID,
      name: 'Школа',
    })
    expect(sent.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', `/api/v1/organizations/${ORGANIZATION_ID}`, undefined],
      ['GET', `/api/v1/organizations?q=${encodeURIComponent('Шко')}&limit=10`, undefined],
      ['POST', '/api/v1/organizations', { name: 'Школа' }],
    ])
    expect(new Set(sent.map((entry) => entry.project))).toEqual(new Set([PROJECT_ID]))
    expect(new Set(sent.map((entry) => entry.key))).toEqual(new Set([null]))
  })

  it.each([
    ['true', true],
    [null, false],
  ])('Idempotent-Replayed: %s — replayed отказа %s', async (header, replayed) => {
    const { api } = stub(() =>
      Response.json(
        { code: 'PERMISSION_DENIED' },
        { status: 403, headers: header === null ? {} : { 'Idempotent-Replayed': header } },
      ),
    )
    const failure = await api.pipelines(PROJECT_ID).catch((error: unknown) => error)
    expect(failure).toMatchObject({ status: 403, code: 'PERMISSION_DENIED', replayed })
  })

  it('отказ 422 — DealsApiError с кодом и подробностями', async () => {
    const { api } = stub(() =>
      Response.json({ code: 'DEAL_LABEL_LIMIT_REACHED', details: { limit: 100 } }, { status: 422 }),
    )
    const failure = await api
      .create(
        PROJECT_ID,
        {
          title: 'Угода',
          pipelineId: 'p',
          stageId: 's',
          amount: 0,
          currency: 'EUR',
          ownerId: 'user-1',
          contactId: 'c',
          labelIds: [LABEL_ID],
        },
        'key-1',
      )
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DealsApiError)
    expect(failure).toMatchObject({
      status: 422,
      code: 'DEAL_LABEL_LIMIT_REACHED',
      details: { limit: 100 },
    })
  })
})
