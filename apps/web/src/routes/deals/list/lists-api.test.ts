import { describe, expect, it } from 'vitest'
import { createListsApi, type RelatedCellChange, replaceFirst } from './lists-api.ts'

// Запросы правки из ячейки списка сделок (тикет crm-pipedrive-look/17): тела запросов и то, что
// правка основного телефона или email контакта не теряет остальные.

interface Sent {
  method: string
  url: string
  body: unknown
}

/** `answer` — ответ на запись. */
function recorder(contact: { phones: string[]; emails: string[] }, answer: object = {}) {
  const sent: Sent[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    sent.push({
      method,
      url: String(input),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return new Response(JSON.stringify(method === 'GET' ? contact : answer), {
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
    const { sent, api } = recorder(
      { phones: ['+380671111111', '+380672222222'], emails: [] },
      { phones: ['+380503333333', '+380672222222'], emails: [] },
    )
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

  // Тикет crm-deals/33.
  it('телефон контакта: ответ — новый основной номер и у кого он ещё есть, о других номерах молчит', async () => {
    const match = (phone: string) => ({
      phone,
      contacts: [{ id: 'c2', firstName: 'Павло', lastName: null }],
      hasMore: false,
      outOfScope: null,
    })
    const saved = {
      phones: ['+380503333333', '+380672222222'],
      emails: [],
      phoneMatches: [match('+380672222222'), match('+380503333333')],
    }
    const update = (answer: object, change: RelatedCellChange) =>
      recorder({ phones: [], emails: [] }, answer).api.updateRelated('p1', 'contact', 'c1', change)
    const phone = '+380503333333'
    expect(await update(saved, { phone })).toEqual({
      phone,
      phones: saved.phones,
      match: match(phone),
    })
    const other = { ...saved, phoneMatches: [match('+380672222222')] }
    expect(await update(other, { phone })).toEqual({
      phone,
      phones: saved.phones,
      match: null,
    })
    expect(await update({ ...saved, phones: [] }, { phone: null })).toBeNull()
    expect(await update(saved, { email: 'work@example.test' })).toBeNull()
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
