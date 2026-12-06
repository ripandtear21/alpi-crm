import { describe, expect, it } from 'vitest'
import { createDealLabelsApi, DealLabelsApiError } from './deal-labels-api.tsx'

// Клиент меток (тикет crm-pipedrive-look/01): адреса и методы контракта тикетов 41 и 42,
// заголовок проекта, тело запроса, `labelIds` из ответа сделки и код отказа.

const PROJECT_ID = '00000000-0000-4000-9500-0000000000aa'
const DEAL_ID = '00000000-0000-4000-9500-0000000000bb'
const LABEL_ID = '00000000-0000-4000-9500-0000000000cc'

interface Sent {
  url: string
  method: string
  project: string | null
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
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    sent.push(entry)
    return respond(entry)
  }
  return { sent, api: createDealLabelsApi(fetchImpl) }
}

describe('клиент меток', () => {
  it('справочник: адреса, методы и тела', async () => {
    const { sent, api } = stub(() => Response.json({}))
    await api.list(PROJECT_ID)
    await api.create(PROJECT_ID, { name: 'VIP', color: 'purple' })
    await api.update(PROJECT_ID, LABEL_ID, { color: 'red' })
    await api.reorder(PROJECT_ID, [LABEL_ID])
    await api.remove(PROJECT_ID, LABEL_ID)
    expect(sent.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', '/api/v1/deal-labels', undefined],
      ['POST', '/api/v1/deal-labels', { name: 'VIP', color: 'purple' }],
      ['PATCH', `/api/v1/deal-labels/${LABEL_ID}`, { color: 'red' }],
      ['PUT', '/api/v1/deal-labels/order', { ids: [LABEL_ID] }],
      ['DELETE', `/api/v1/deal-labels/${LABEL_ID}`, undefined],
    ])
    expect(new Set(sent.map((entry) => entry.project))).toEqual(new Set([PROJECT_ID]))
  })

  it('метка на сделке: PUT и DELETE по одной, ответ — labelIds сделки', async () => {
    const { sent, api } = stub(() =>
      Response.json({ id: DEAL_ID, title: 'Угода', labelIds: [LABEL_ID] }),
    )
    expect(await api.addToDeal(PROJECT_ID, DEAL_ID, LABEL_ID)).toEqual({
      id: DEAL_ID,
      labelIds: [LABEL_ID],
    })
    await api.removeFromDeal(PROJECT_ID, DEAL_ID, LABEL_ID)
    expect(sent.map(({ method, url }) => [method, url])).toEqual([
      ['PUT', `/api/v1/deals/${DEAL_ID}/labels/${LABEL_ID}`],
      ['DELETE', `/api/v1/deals/${DEAL_ID}/labels/${LABEL_ID}`],
    ])
  })

  it('отказ — DealLabelsApiError с кодом из тела', async () => {
    const { api } = stub(() =>
      Response.json(
        {
          type: 'about:blank',
          title: 'Unprocessable Entity',
          status: 422,
          code: 'DEAL_LABEL_LIMIT_REACHED',
        },
        { status: 422 },
      ),
    )
    const error = await api.addToDeal(PROJECT_ID, DEAL_ID, LABEL_ID).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DealLabelsApiError)
    expect(error).toMatchObject({ status: 422, code: 'DEAL_LABEL_LIMIT_REACHED' })
  })

  it('отказ без тела — пустой код', async () => {
    const { api } = stub(() => new Response('oops', { status: 502 }))
    await expect(api.list(PROJECT_ID)).rejects.toMatchObject({ status: 502, code: '' })
  })
})
