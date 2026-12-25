import type { UserPreferences } from '@alpi/shared'
import { focusManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { projectQueryKey } from '../components/project-switcher/current-project.tsx'
import { createI18n } from '../i18n/index.ts'
import { settle } from '../test/settle.ts'
import { fakePreferencesApi } from './fake-preferences-api.ts'
import {
  FormatProvider,
  useFormat,
  useLatestNextTask,
  useSavePreferences,
} from './format-provider.tsx'
import type { PreferencesApi } from './preferences-api.ts'

// Личный часовой пояс в поставщике настроек (тикет crm-build/35): когда он начинает действовать,
// откуда берётся до ответа сервера и как о смене узнают списки, другая вкладка и другое устройство.
// Проекты — в Киеве.

/** 2026-12-03 22:30 UTC. */
const MOMENT = '2026-12-03T22:30:00.000Z'
const IN_KYIV = '04.12.2026 00:30'
const IN_MADRID = '03.12.2026 23:30'
const IN_TOKYO = '04.12.2026 07:30'

const X = 'project-x'
const Y = 'project-y'

/** Список проекта: сколько раз его спросили у сервера. */
let listReads: string[] = []

function Probe({ projectId }: { projectId: string }) {
  const format = useFormat()
  const save = useSavePreferences()
  const latestNextTask = useLatestNextTask()
  useQuery({
    queryKey: projectQueryKey(projectId, 'tasks'),
    queryFn: () => {
      listReads.push(projectId)
      return listReads.length
    },
    staleTime: Number.POSITIVE_INFINITY,
  })
  return (
    <>
      <output data-testid="moment">{format.formatDateTime(MOMENT)}</output>
      <button type="button" onClick={() => save({ timeZone: 'Europe/Madrid' })}>
        madrid
      </button>
      <button type="button" onClick={() => save({ timeZone: null })}>
        project
      </button>
      <button type="button" onClick={() => void latestNextTask()}>
        latest
      </button>
    </>
  )
}

function shell(client: QueryClient, api: PreferencesApi, projectId = X, userId = 'user-1') {
  return (
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={client}>
        <FormatProvider api={api} userId={userId} projectId={projectId} timeZone="Europe/Kyiv">
          <Probe projectId={projectId} />
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>
  )
}

const newCache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const moment = () => screen.getByTestId('moment').textContent
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

/** Окно потеряло и вернуло фокус. */
async function returnToWindow() {
  await act(async () => {
    focusManager.setFocused(false)
    focusManager.setFocused(true)
  })
  await settle()
}

/** Другая вкладка записала в localStorage. */
async function otherTab(change: () => void) {
  await act(async () => {
    change()
    window.dispatchEvent(new Event('storage'))
  })
  await settle()
}

const MADRID: Partial<UserPreferences> = { timeZone: 'Europe/Madrid' }

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  focusManager.setFocused(undefined)
  listReads = []
})

describe('личный пояс: когда действует', () => {
  it('новый — когда сервер сохранил; списки перечитываются; сброс — снова пояс проекта', async () => {
    const backend = fakePreferencesApi()
    let release = () => {}
    const api: PreferencesApi = {
      get: backend.get,
      async update(change, projectId) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return backend.update(change, projectId)
      },
    }
    render(shell(newCache(), api))
    await waitFor(() => expect(backend.reads).toEqual([X]))
    await settle()
    press('madrid')
    await settle()
    expect(moment()).toBe(IN_KYIV)
    expect(listReads).toEqual([X])

    await act(async () => release())
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    await waitFor(() => expect(listReads).toEqual([X, X]))

    press('project')
    await settle()
    await act(async () => release())
    await waitFor(() => expect(moment()).toBe(IN_KYIV))
    await waitFor(() => expect(listReads).toEqual([X, X, X]))
    // Настройки после своего сохранения ещё раз не спрашиваются.
    expect(backend.reads).toEqual([X])
  })

  it('сервер отказал — время прежнее, в браузере ничего не запомнено', async () => {
    const backend = fakePreferencesApi()
    const api = { get: backend.get, update: () => Promise.reject(new Error('400')) }
    render(shell(newCache(), api))
    await settle()
    press('madrid')
    await settle()
    expect(moment()).toBe(IN_KYIV)
    expect(listReads).toEqual([X])
    expect(window.localStorage.getItem('alpi.time-zone.user-1')).toBeNull()
  })

  it('до ответа сервера — пояс, запомненный этим человеком; чужой не берётся', async () => {
    const first = fakePreferencesApi(MADRID)
    render(shell(newCache(), first))
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    await settle()
    // Первый ответ — не смена: списки сервер уже считал по этому поясу.
    expect(listReads).toEqual([X])

    for (const [userId, shown] of [
      ['user-1', IN_MADRID],
      ['user-2', IN_KYIV],
    ] as const) {
      cleanup()
      const api = fakePreferencesApi(userId === 'user-1' ? MADRID : {})
      api.hold()
      render(shell(newCache(), api, X, userId))
      expect(moment()).toBe(shown)
      api.release()
      await settle()
      expect(moment()).toBe(shown)
    }
  })

  it('пояс сбросили на другом устройстве — запомненный больше не действует и забыт', async () => {
    window.localStorage.setItem('alpi.time-zone.user-1', 'Europe/Madrid')
    render(shell(newCache(), fakePreferencesApi()))
    expect(moment()).toBe(IN_MADRID)
    await waitFor(() => expect(moment()).toBe(IN_KYIV))
    expect(window.localStorage.getItem('alpi.time-zone.user-1')).toBeNull()
  })

  it('смена проекта списков не перечитывает; новый пояс получает и кэш других проектов', async () => {
    const api = fakePreferencesApi()
    const client = newCache()
    const view = render(shell(client, api))
    await settle()
    view.rerender(shell(client, api, Y))
    await settle()
    view.rerender(shell(client, api, X))
    await settle()
    expect(listReads).toEqual([X, Y])

    press('madrid')
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    expect(client.getQueryData(['preferences', 'user-1', Y])).toMatchObject(MADRID)
    view.rerender(shell(client, api, Y))
    expect(moment()).toBe(IN_MADRID)
    expect(api.reads).toEqual([X, Y])
  })

  it('пока пояс сохранялся, открыли другой проект — новый пояс действует и в нём', async () => {
    const backend = fakePreferencesApi()
    let release = () => {}
    const api: PreferencesApi = {
      get: backend.get,
      async update(change, projectId) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return backend.update(change, projectId)
      },
    }
    const client = newCache()
    const view = render(shell(client, api))
    await settle()
    press('madrid')
    view.rerender(shell(client, api, Y))
    await settle()
    expect(moment()).toBe(IN_KYIV)
    release()
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    await waitFor(() => expect(listReads).toEqual([X, Y, Y]))
  })
})

describe('личный пояс: другая вкладка и другое устройство', () => {
  it('человек без настройки: возврат в окно и чужие записи — ни одного запроса', async () => {
    const api = fakePreferencesApi()
    render(shell(newCache(), api))
    await settle()
    await returnToWindow()
    await otherTab(() => window.localStorage.setItem('alpi.project', X))
    await otherTab(() => window.localStorage.setItem('alpi.time-zone.user-2', 'Asia/Tokyo'))
    window.dispatchEvent(new Event('pageshow'))
    await settle()
    expect(api.reads).toEqual([X])
    expect(listReads).toEqual([X])
    expect(moment()).toBe(IN_KYIV)
  })

  it('смену с другого устройства получает и кэш проекта, открытого раньше', async () => {
    const api = fakePreferencesApi(MADRID)
    const client = newCache()
    const view = render(shell(client, api, Y))
    await settle()
    view.rerender(shell(client, api, X))
    await settle()
    api.saved.timeZone = 'Asia/Tokyo'
    await returnToWindow()
    await waitFor(() => expect(moment()).toBe(IN_TOKYO))
    view.rerender(shell(client, api, Y))
    expect(moment()).toBe(IN_TOKYO)
  })

  it('пояс сменили на другом устройстве — виден при возврате в окно, списки перечитаны', async () => {
    const api = fakePreferencesApi(MADRID)
    render(shell(newCache(), api))
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    api.saved.timeZone = 'Asia/Tokyo'
    await returnToWindow()
    await waitFor(() => expect(moment()).toBe(IN_TOKYO))
    expect(api.reads).toEqual([X, X])
    await waitFor(() => expect(listReads).toEqual([X, X]))
    // Вернулись ещё раз, пояс тот же — списки остаются.
    await returnToWindow()
    await waitFor(() => expect(api.reads).toEqual([X, X, X]))
    await settle()
    expect(listReads).toEqual([X, X])
  })

  it('пояс выбрали в другой вкладке — эта вкладка берёт его с сервера', async () => {
    const api = fakePreferencesApi()
    render(shell(newCache(), api))
    await settle()
    api.saved.timeZone = 'Asia/Tokyo'
    await otherTab(() => window.localStorage.setItem('alpi.time-zone.user-1', 'Asia/Tokyo'))
    await waitFor(() => expect(moment()).toBe(IN_TOKYO))
    expect(api.reads).toEqual([X, X])
    // Та же запись второй раз — уже известный пояс.
    await otherTab(() => window.localStorage.setItem('alpi.time-zone.user-1', 'Asia/Tokyo'))
    expect(api.reads).toEqual([X, X])
  })

  it('пояс выбрали в другой вкладке, пока первый ответ в пути: он отброшен, списки перечитаны', async () => {
    const api = fakePreferencesApi()
    api.hold()
    render(shell(newCache(), api))
    await settle()
    expect(listReads).toEqual([X])
    api.saved.timeZone = 'Asia/Tokyo'
    await otherTab(() => window.localStorage.setItem('alpi.time-zone.user-1', 'Asia/Tokyo'))
    // Первый запрос прочитал настройки до смены; оба ответа приходят теперь.
    api.release()
    await waitFor(() => expect(moment()).toBe(IN_TOKYO))
    await waitFor(() => expect(listReads).toEqual([X, X]))
    expect(api.reads).toEqual([X, X])
    expect(window.localStorage.getItem('alpi.time-zone.user-1')).toBe('Asia/Tokyo')
  })

  it('страница вернулась из кэша браузера: событий вкладок не было, пояс сверяется', async () => {
    const api = fakePreferencesApi()
    render(shell(newCache(), api))
    await settle()
    api.saved.timeZone = 'Asia/Tokyo'
    window.localStorage.setItem('alpi.time-zone.user-1', 'Asia/Tokyo')
    await act(async () => void window.dispatchEvent(new Event('pageshow')))
    await waitFor(() => expect(moment()).toBe(IN_TOKYO))
  })

  it('без настройки: пояс, выбранный на другом устройстве, приходит со следующим «виконано»', async () => {
    const api = fakePreferencesApi()
    render(shell(newCache(), api))
    await settle()
    api.saved.timeZone = 'Europe/Madrid'
    press('latest')
    await waitFor(() => expect(moment()).toBe(IN_MADRID))
    await waitFor(() => expect(listReads).toEqual([X, X]))
  })
})
