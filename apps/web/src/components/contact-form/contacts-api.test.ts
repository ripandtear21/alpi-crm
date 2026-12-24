import { describe, expect, it } from 'vitest'
import { ContactsApiError, createContactsApi } from './contacts-api.ts'

// Клиент контактов: создание уходит с `Idempotency-Key`, сохранённый отказ сервера отличим от
// нового (тикет crm-deals/18; ../../create-attempt.ts).

const PROJECT_ID = '00000000-0000-4000-9500-0000000000aa'

function stub(response: Response) {
  const keys: (string | null)[] = []
  const api = createContactsApi(async (_input, init) => {
    keys.push(new Headers(init?.headers).get('idempotency-key'))
    return response.clone()
  })
  return { api, keys }
}

// Тикет crm-deals/19.
it('у кого есть номер: `phone` в запросе как введён, из ответа — клиенты и менеджер', async () => {
  const urls: string[] = []
  const contact = { id: 'contact-1', firstName: 'Петро', lastName: null }
  const api = createContactsApi(async (input) => {
    urls.push(String(input))
    return Response.json({
      data: [contact],
      nextCursor: null,
      outOfScope: { managerName: 'Олена Коваль' },
    })
  })
  expect(await api.phoneHolders(PROJECT_ID, '+380 67 123-45-67')).toEqual({
    contacts: [contact],
    outOfScope: { managerName: 'Олена Коваль' },
  })
  expect(urls).toEqual(['/api/v1/contacts?phone=%2B380+67+123-45-67'])
})

// Тикет crm-deals/21.
it('удаление: вопрос, без выбора, «оставить» и «вместе» с подтверждённым списком', async () => {
  const requests: string[] = []
  const asked = { deals: [], choices: ['keep', 'trash'], registrations: 2 }
  const api = createContactsApi(async (input, init) => {
    requests.push(`${init?.method} ${String(input)}`)
    return init?.method === 'GET' ? Response.json(asked) : new Response(null, { status: 204 })
  })
  expect(await api.contactRemoval(PROJECT_ID, 'c1')).toEqual(asked)
  await api.removeContact(PROJECT_ID, 'c1', null)
  await api.removeContact(PROJECT_ID, 'c1', { deals: 'keep' })
  await api.removeContact(PROJECT_ID, 'c1', { deals: 'trash', confirm: ['d1', 'd2'] })
  expect(requests).toEqual([
    'GET /api/v1/contacts/c1/removal',
    'DELETE /api/v1/contacts/c1',
    'DELETE /api/v1/contacts/c1?deals=keep',
    'DELETE /api/v1/contacts/c1?deals=trash&confirm=d1%2Cd2',
  ])
})

describe('клиент контактов: создание', () => {
  it('отправляет Idempotency-Key; правка — без него', async () => {
    const { api, keys } = stub(Response.json({ id: 'contact-1' }, { status: 201 }))
    await api.createContact(PROJECT_ID, { firstName: 'Марта' }, 'key-1')
    await api.updateContact(PROJECT_ID, 'contact-1', { firstName: 'Марта' })
    expect(keys).toEqual(['key-1', null])
  })

  it.each([
    ['true', true],
    [null, false],
  ])('Idempotent-Replayed: %s — replayed отказа %s', async (header, replayed) => {
    const { api } = stub(
      Response.json(
        { code: 'PERMISSION_DENIED' },
        { status: 403, headers: header === null ? {} : { 'Idempotent-Replayed': header } },
      ),
    )
    const error = await api
      .createContact(PROJECT_ID, { firstName: 'Марта' }, 'key-1')
      .catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ContactsApiError)
    expect(error).toMatchObject({ status: 403, code: 'PERMISSION_DENIED', replayed })
  })
})
