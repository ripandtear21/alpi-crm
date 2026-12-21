import { describe, expect, it } from 'vitest'
import { createFilterMenuApi } from '../../components/filter-menu/filter-menu-api.ts'
import { createDealCardApi } from '../deals/$dealId/deal-card-api.ts'
import { createProductsApi } from './products-api.ts'

// Каталог товаров без `includeArchived=true` — только действующие (тикет crm-integrations-api/02).
// Экраны просят и архивные: «Товари» их возвращает из архива, фильтр показывает имя архивного
// товара, а карточка сделки делит с «Товари» один ключ кэша — короткий список скрыл бы архив там.

const PROJECT = '00000000-0000-4000-8000-000000000001'

function recording() {
  const urls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    urls.push(String(input))
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { urls, fetchImpl }
}

describe('каталог товаров запрашивается вместе с архивными', () => {
  it.each([
    ['экран «Товари»', (f: typeof fetch) => createProductsApi(f).list(PROJECT)],
    ['карточка сделки', (f: typeof fetch) => createDealCardApi(f).products(PROJECT)],
    ['условия фильтра', (f: typeof fetch) => createFilterMenuApi(f).products(PROJECT)],
  ])('%s', async (_name, request) => {
    const { urls, fetchImpl } = recording()
    await request(fetchImpl)
    expect(urls).toEqual(['/api/v1/products?includeArchived=true'])
  })
})
