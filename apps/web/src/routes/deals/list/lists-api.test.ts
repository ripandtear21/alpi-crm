import { describe, expect, it } from 'vitest'
import { createListsApi, replaceFirst } from './lists-api.ts'

// Запросы правки из ячейки списка сделок (тикет crm-pipedrive-look/17): тела запросов и то, что
// правка основного телефона или email контакта не теряет остальные.

interface Sent {
  method: string
  url: string
  body: unknown
}

function recorder(contact: { phones: string[]; emails: string[] }) {
  const sent: Sent[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    sent.push({
      method,
      url: String(input),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return new Response(JSON.stringify(method === 'GET' ? contact : {}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { sent, api: createListsApi(fetchImpl) }
}

describe('правка из ячейки списка сделок: запросы', () => {
  it('replaceFirst: основной заменён, остальные остаются; пусто — основной убран', () => {
    expect(replaceFirst(['+1', '+2'], ' +3 ')).toEqual(['+3', '+2'])
    expect(replaceFirst([], '+3')).toEqual(['+3'])
    expect(replaceFirst(['+1', '+2'], '')).toEqual(['+2'])
    expect(replaceFirst(['+1'], null)).toEqual([])
  })

  it('телефон контакта: запись читается, PUT несёт все телефоны с новым основным', async () => {
    const { sent, api } = recorder({ phones: ['+380671111111', '+380672222222'], emails: [] })
    await api.updateRelated('p1', 'contact', 'c1', { phone: '+380503333333' })
    expect(sent).toEqual([
      { method: 'GET', url: '/api/v1/contacts/c1', body: undefined },
      {
        method: 'PUT',
        url: '/api/v1/contacts/c1',
        body: { phones: ['+380503333333', '+380672222222'] },
      },
    ])
  })

  it('адрес организации и своё поле — без чтения записи; пусто — null', async () => {
    const { sent, api } = recorder({ phones: [], emails: [] })
    await api.updateRelated('p1', 'organization', 'o1', { address: ' ', custom: { size: 'big' } })
    expect(sent).toEqual([
      {
        method: 'PUT',
        url: '/api/v1/organizations/o1',
        body: { custom: { size: 'big' }, address: null },
      },
    ])
  })

  it('сделка: PUT /deals/:id с названными полями; этап — POST /deals/:id/stage', async () => {
    const { sent, api } = recorder({ phones: [], emails: [] })
    await api.updateDeal('p1', 'd1', { amount: 1500 })
    await api.changeDealStage('p1', 'd1', 's2', { budget: '15 000' })
    await api.changeDealStage('p1', 'd1', 's3')
    expect(sent).toEqual([
      { method: 'PUT', url: '/api/v1/deals/d1', body: { amount: 1500 } },
      {
        method: 'POST',
        url: '/api/v1/deals/d1/stage',
        body: { stageId: 's2', custom: { budget: '15 000' } },
      },
      { method: 'POST', url: '/api/v1/deals/d1/stage', body: { stageId: 's3' } },
    ])
  })
})
