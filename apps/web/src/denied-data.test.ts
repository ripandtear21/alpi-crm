import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Session } from './routes/auth/auth-api.ts'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { DealsApiError } from './routes/deals/deals-api.ts'
import { createSessionCache } from './session-cache.ts'

// Кэш после отказа в доступе (тикет crm-pipedrive-look/83). На экранах — offline-reread.test.tsx.

const SHOWN = ['project', 'p1', 'lost-reasons']
/** Те же записи под ключом другого экрана. */
const HIDDEN = ['project', 'p1', 'board', 'lost-reasons']

const answer = (status: number) => new DealsApiError(status, 'ANY')
const dropped = () => new TypeError('Failed to fetch')

let client: QueryClient
beforeEach(() => {
  client = new QueryClient()
  createSessionCache(fakeAuthApi(), client)
  client.setQueryData(SHOWN, ['Ціна'])
  client.setQueryData(HIDDEN, ['Ціна'])
})

/** Экран открыт и перечитывает запрос; ответ — ошибка. */
async function reread(error: Error, queryKey = SHOWN) {
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: () => Promise.reject(error),
    retry: false,
    refetchOnMount: false,
  })
  const close = observer.subscribe(() => {})
  await observer.refetch()
  return close
}

describe('данные после отказа в доступе', () => {
  it.each([401, 403])('%i: убираются и здесь, и у закрытых экранов', async (status) => {
    await reread(answer(status))
    expect(client.getQueryData(SHOWN)).toBeUndefined()
    expect(client.getQueryState(SHOWN)?.error).toEqual(answer(status))
    expect(client.getQueryData(HIDDEN)).toBeUndefined()
  })

  it('обрыв после отказа их не возвращает, успех возвращает', async () => {
    const close = await reread(answer(403))
    close()
    await reread(dropped())
    expect(client.getQueryData(SHOWN)).toBeUndefined()
    await client.fetchQuery({ queryKey: SHOWN, queryFn: async () => ['Нова'] })
    expect(client.getQueryData(SHOWN)).toEqual(['Нова'])
  })

  it.each([
    ['обрыв', dropped()],
    ['429', answer(429)],
    ['500', answer(500)],
  ])('%s — не отказ в доступе: кэш остаётся', async (_name, error) => {
    await reread(error)
    expect(client.getQueryData(SHOWN)).toEqual(['Ціна'])
    expect(client.getQueryData(HIDDEN)).toEqual(['Ціна'])
  })

  it('права не было с самого начала — кэш других экранов остаётся', async () => {
    await reread(answer(403), ['project', 'p1', 'roles'])
    expect(client.getQueryData(SHOWN)).toEqual(['Ціна'])
  })

  it('открытый рядом запрос не трогается: он ждёт своего ответа', async () => {
    const other = new QueryObserver(client, { queryKey: HIDDEN, enabled: false })
    other.subscribe(() => {})
    await reread(answer(403))
    expect(client.getQueryData(HIDDEN)).toEqual(['Ціна'])
  })

  it('правило действует и в кэше следующего пользователя', async () => {
    const sessionOf = (id: string): Session => ({
      session: { twoFactorVerified: true },
      user: { id, name: 'Перша Вигадана', email: `${id}@example.com`, twoFactorEnabled: true },
    })
    let id = 'user-1'
    const cache = createSessionCache(
      { ...fakeAuthApi(), getSession: async () => sessionOf(id) },
      new QueryClient(),
    )
    const first = await cache.open()
    id = 'user-2'
    client = (await cache.open()).queryClient
    expect(client).not.toBe(first.queryClient)
    client.setQueryData(SHOWN, ['Ціна'])
    await reread(answer(403))
    expect(client.getQueryData(SHOWN)).toBeUndefined()
  })
})
