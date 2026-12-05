import { PROJECT_HEADER } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { createPreferencesApi, PreferencesApiError } from './preferences-api.ts'

// Клиент личных настроек (тикет crm-pipedrive-look/04): адрес, метод, заголовок проекта, тело.

const SAVED = { language: 'ru', dateFormat: 'us', timeFormat: '12h' }

function recording(status = 200) {
  const requests: { url: string; init: RequestInit }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init: init ?? {} })
    return Response.json(status === 200 ? SAVED : { code: 'X' }, { status })
  }
  return { requests, api: createPreferencesApi(fetchImpl) }
}

describe('createPreferencesApi', () => {
  it('GET /api/me/preferences с проектом в заголовке — для языка проекта', async () => {
    const { requests, api } = recording()
    expect(await api.get('project-1')).toEqual(SAVED)
    expect(requests[0]?.url).toBe('/api/me/preferences')
    expect(requests[0]?.init.method).toBe('GET')
    expect(requests[0]?.init.credentials).toBe('same-origin')
    expect(new Headers(requests[0]?.init.headers).get(PROJECT_HEADER)).toBe('project-1')
  })

  it('без проекта — без заголовка проекта', async () => {
    const { requests, api } = recording()
    await api.get()
    expect(new Headers(requests[0]?.init.headers).has(PROJECT_HEADER)).toBe(false)
  })

  it('PUT — только переданные поля, JSON', async () => {
    const { requests, api } = recording()
    expect(await api.update({ language: 'ru' }, 'project-1')).toEqual(SAVED)
    const headers = new Headers(requests[0]?.init.headers)
    expect(requests[0]?.init.method).toBe('PUT')
    expect(requests[0]?.init.body).toBe('{"language":"ru"}')
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get(PROJECT_HEADER)).toBe('project-1')
  })

  it('отказ API — ошибка со статусом', async () => {
    const { api } = recording(401)
    await expect(api.get()).rejects.toEqual(new PreferencesApiError(401))
    await expect(api.get()).rejects.toMatchObject({ status: 401 })
  })
})
