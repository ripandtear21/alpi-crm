import { describe, expect, it } from 'vitest'
import { createDealCardApi } from './deal-card-api.ts'
import { createDealMergesApi } from './merge/deal-merges-api.tsx'

// Настоящие клиенты карточки сделки с подменённым fetch (тикет crm-deals/19): что уходит в запросе.

const PROJECT_ID = '00000000-0000-4000-9500-0000000000aa'

function recording(payload: unknown) {
  const sent: { url: string; key: string | null }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    sent.push({ url: String(input), key: new Headers(init?.headers).get('idempotency-key') })
    return Response.json(payload)
  }
  return { sent, fetchImpl }
}

describe('клиент карточки сделки', () => {
  it('новый контакт уходит с Idempotency-Key', async () => {
    const { sent, fetchImpl } = recording({ id: 'contact-1' })
    await createDealCardApi(fetchImpl).createContact(PROJECT_ID, { firstName: 'Марта' }, 'key-1')
    expect(sent).toEqual([{ url: '/api/v1/contacts', key: 'key-1' }])
  })

  it('копия и допродажа уходят с Idempotency-Key (тикет crm-deals/32)', async () => {
    const { sent, fetchImpl } = recording({ id: 'deal-2', notCopied: [] })
    const api = createDealCardApi(fetchImpl)
    await api.duplicate(PROJECT_ID, 'deal-1', 'key-1')
    await api.upsell(PROJECT_ID, 'deal-1', { pipelineId: 'p', title: 'Курс' }, 'key-2')
    expect(sent).toEqual([
      { url: '/api/v1/deals/deal-1/duplicate', key: 'key-1' },
      { url: '/api/v1/deals/deal-1/upsell', key: 'key-2' },
    ])
  })

  it('вторая сделка ищется и по клиенту', async () => {
    const { sent, fetchImpl } = recording({ deals: { items: [] } })
    await createDealMergesApi(fetchImpl).searchDeals(PROJECT_ID, '+380 67')
    expect(sent.map(({ url }) => url)).toEqual([
      '/api/v1/search?deals_by_contact=true&q=%2B380%2067',
    ])
  })
})
