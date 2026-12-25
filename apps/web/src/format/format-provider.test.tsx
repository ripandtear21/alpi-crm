import type { UserPreferences } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { i18n } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n, LANGUAGE_STORAGE_KEY } from '../i18n/index.ts'
import { LanguageSwitcher } from '../layout/language-switcher.tsx'
import { type FakePreferencesApi, fakePreferencesApi } from './fake-preferences-api.ts'
import {
  FormatProvider,
  type NextTaskPreferences,
  useFormat,
  useLatestNextTask,
  usePreferences,
  useSavePreferences,
} from './format-provider.tsx'
import type { PreferencesApi } from './preferences-api.ts'

// Поставщик личных настроек (тикет crm-pipedrive-look/04): до ответа сервера — формат по
// умолчанию и язык браузера, после ответа — настройки пользователя без перезагрузки; язык
// сервера главнее localStorage; смена языка уходит PUT и переживает новый браузер.

const N = '\u00a0'
const PROJECT_ID = '00000000-0000-4000-8000-00000000000a'

/** Дата, время и день недели — по текущему формату. */
function Probe() {
  const format = useFormat()
  return (
    <output data-testid="probe">
      {`${format.formatDate('2026-12-04')} ${format.formatTime('15:13')} ${format.formatWeekday('2026-12-04', 'long')}`}
    </output>
  )
}

/** Одна загрузка страницы: свой i18n (язык из localStorage), свой кэш запросов. */
function load(api: PreferencesApi | undefined, i18nInstance: i18n = createI18n()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={i18nInstance}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={api} userId="user-1" projectId={PROJECT_ID}>
          <Probe />
          <LanguageSwitcher />
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return i18nInstance
}

const probe = () => screen.getByTestId('probe').textContent

/** Сохранения, которых нет в переключателе: снять выбор языка и формат `us`. */
function SaveButtons() {
  const save = useSavePreferences()
  return (
    <>
      <button type="button" onClick={() => save({ language: null })}>
        reset
      </button>
      <button type="button" onClick={() => save({ dateFormat: 'us' })}>
        us
      </button>
    </>
  )
}

/** Тот же «сервер», но `PUT` ждёт `releasePut()`: запись ещё не сделана, ответа нет. */
function withHeldPut(backend: FakePreferencesApi) {
  let release: (() => void) | undefined
  const api: PreferencesApi = {
    get: backend.get,
    async update(change, projectId) {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return backend.update(change, projectId)
    },
  }
  return { api, releasePut: () => release?.() }
}

function server(saved: Partial<UserPreferences>): FakePreferencesApi {
  return fakePreferencesApi({ language: 'uk', dateFormat: 'dmy', timeFormat: '24h', ...saved })
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('FormatProvider', () => {
  it('до ответа сервера — значения по умолчанию, после ответа — настройки без перезагрузки', async () => {
    const api = server({ dateFormat: 'us', timeFormat: '12h' })
    api.hold()
    load(api)
    expect(probe()).toBe('04.12.2026 15:13 пʼятниця')
    expect(api.reads).toEqual([PROJECT_ID])

    await act(async () => api.release())
    await waitFor(() => expect(probe()).toBe(`Dec 4, 2026 3:13${N}PM Friday`))
  })

  it('язык из настроек сервера главнее localStorage', async () => {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'ru')
    const api = server({ language: 'uk' })
    api.hold()
    const i18n = load(api)
    // До ответа — язык, сохранённый в браузере.
    expect(i18n.language).toBe('ru')
    expect(probe()).toBe('04.12.2026 15:13 пятница')

    await act(async () => api.release())
    await waitFor(() => expect(probe()).toBe('04.12.2026 15:13 пʼятниця'))
    expect(i18n.language).toBe('uk')
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('uk')
  })

  it('смена языка уходит PUT и переживает перезагрузку в новом браузерном контексте', async () => {
    const api = server({ language: 'uk', timeFormat: '12h' })
    const first = load(api)
    await waitFor(() => expect(probe()).toBe(`04.12.2026 3:13${N}PM пʼятниця`))

    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    expect(first.language).toBe('ru')
    await waitFor(() => expect(api.updates).toEqual([{ language: 'ru' }]))
    expect(api.saved.language).toBe('ru')

    // Новый браузер: пустой localStorage, свой i18n и кэш; сервер тот же.
    cleanup()
    window.localStorage.clear()
    const second = load(api)
    expect(second.language).toBe('uk')
    await waitFor(() => expect(second.language).toBe('ru'))
    expect(probe()).toBe(`04.12.2026 3:13${N}PM пятница`)
  })

  it('выбор в переключателе до ответа сервера не откатывается этим ответом к прежнему языку', async () => {
    const api = server({ language: 'uk' })
    api.hold()
    const i18n = load(api)
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(api.updates).toEqual([{ language: 'ru' }]))

    await act(async () => api.release())
    await waitFor(() => expect(i18n.language).toBe('ru'))
    expect(probe()).toBe('04.12.2026 15:13 пятница')
  })

  it('без клиента настроек — формат по умолчанию, переключатель меняет язык только в браузере', () => {
    const i18n = load(undefined, createI18n('uk'))
    expect(probe()).toBe('04.12.2026 15:13 пʼятниця')
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    expect(i18n.language).toBe('ru')
    expect(probe()).toBe('04.12.2026 15:13 пятница')
  })

  it('отказ PUT не ломает экран: язык переключён до перезагрузки', async () => {
    const api = server({ language: 'uk', timeFormat: '12h' })
    const failing: PreferencesApi = {
      get: api.get,
      update: () => Promise.reject(new Error('503')),
    }
    const i18n = load(failing)
    await waitFor(() => expect(probe()).toBe(`04.12.2026 3:13${N}PM пʼятниця`))
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    expect(i18n.language).toBe('ru')
    await act(async () => {})
    expect(probe()).toBe(`04.12.2026 3:13${N}PM пятница`)
    expect(i18n.language).toBe('ru')
  })
})

// Часовой пояс проекта (тикет crm-pipedrive-look/48): моменты времени — в поясе проекта, который
// каркас передаёт поставщику; календарный день и время на часах не сдвигаются.

/** 2026-12-03 22:30 UTC: в Токио (UTC+9) — 4 декабря, 07:30; в UTC — 3-е, 22:30; в Киеве — 4-е. */
const MOMENT = '2026-12-03T22:30:00.000Z'

/** Момент времени, календарный день и время на часах — по текущему формату. */
function MomentProbe() {
  const format = useFormat()
  return (
    <output data-testid="moment">
      {`${format.formatDateTime(MOMENT)} | ${format.formatDate('2026-12-04')} ${format.formatTime('15:13')}`}
    </output>
  )
}

describe('FormatProvider: часовой пояс проекта', () => {
  function renderIn(timeZone: string | undefined) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={queryClient}>
          <FormatProvider
            api={undefined}
            userId="user-1"
            projectId={PROJECT_ID}
            timeZone={timeZone}
          >
            <MomentProbe />
          </FormatProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    return () => screen.getByTestId('moment').textContent
  }

  it('момент времени — в поясе проекта; день и время на часах — как есть', () => {
    const moment = renderIn('Asia/Tokyo')
    expect(moment()).toBe('04.12.2026 07:30 | 04.12.2026 15:13')
  })

  it('другой пояс проекта — другой день и час того же момента', () => {
    const moment = renderIn('America/New_York')
    expect(moment()).toBe('03.12.2026 17:30 | 04.12.2026 15:13')
  })
})

describe('FormatProvider: смена проекта и пользователя', () => {
  // Кэш настроек — по проекту (язык по умолчанию у каждого проекта свой). Выбор пользователя
  // общий для всех проектов: ни старый ответ другого проекта в кэше, ни GET, разминувшийся с PUT,
  // не откатывают его ни сейчас, ни после повторного входа в каркас в той же вкладке.
  const X = 'project-x'
  const Y = 'project-y'

  function shell(
    queryClient: QueryClient,
    i18nInstance: i18n,
    api: PreferencesApi,
    projectId: string,
    userId = 'user-1',
  ) {
    return (
      <I18nextProvider i18n={i18nInstance}>
        <QueryClientProvider client={queryClient}>
          <FormatProvider api={api} userId={userId} projectId={projectId}>
            <Probe />
            <LanguageSwitcher />
            <SaveButtons />
          </FormatProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )
  }

  const newCache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

  /** Повторный вход в каркас в той же вкладке: тот же кэш, пустой localStorage, свой i18n. */
  function reenter(queryClient: QueryClient, api: PreferencesApi, projectId: string) {
    cleanup()
    window.localStorage.clear()
    const i18nInstance = createI18n('uk')
    render(shell(queryClient, i18nInstance, api, projectId))
    return i18nInstance
  }

  it('язык, выбранный в X, не откатывается старым ответом Y из кэша и сохраняется в кэше Y', async () => {
    const api = server({ language: 'uk' })
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(api.reads).toEqual([X]))
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(api.reads).toEqual([X, Y]))
    await act(async () => {})
    view.rerender(shell(queryClient, i18n, api, X))
    await act(async () => {})

    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(api.saved.language).toBe('ru'))
    await act(async () => {})
    view.rerender(shell(queryClient, i18n, api, Y))
    await act(async () => {})
    expect(api.reads).toEqual([X, Y])
    expect(i18n.language).toBe('ru')
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ru')

    // Кэш Y обновлён ответом PUT: повторный вход сразу по-русски, без нового GET.
    const again = reenter(queryClient, api, Y)
    await act(async () => {})
    expect(again.language).toBe('ru')
    expect(api.reads).toEqual([X, Y])
  })

  it('GET проекта Y, разминувшийся с PUT в X, не откатывает выбор и не остаётся в кэше', async () => {
    const api = server({ language: 'uk' })
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(probe()).toBe('04.12.2026 15:13 пʼятниця'))

    // Y открыт, его GET прочитал `uk` и ещё в пути; пользователь вернулся в X и выбрал RU.
    api.hold()
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(api.reads).toEqual([X, Y]))
    view.rerender(shell(queryClient, i18n, api, X))
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(api.saved.language).toBe('ru'))
    await act(async () => api.release())
    await act(async () => {})
    expect(i18n.language).toBe('ru')

    // Ответ `uk` отброшен: при входе в Y настройки спрашиваются заново — уже после записи.
    const again = reenter(queryClient, api, Y)
    await waitFor(() => expect(api.reads).toEqual([X, Y, Y]))
    await waitFor(() => expect(again.language).toBe('ru'))
  })

  it('GET того же проекта, разминувшийся с PUT, не откатывает выбор', async () => {
    const api = server({ language: 'uk' })
    api.hold()
    const i18n = createI18n('uk')
    const queryClient = newCache()
    render(shell(queryClient, i18n, api, X))
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(api.saved.language).toBe('ru'))
    await act(async () => api.release())
    await act(async () => {})
    expect(i18n.language).toBe('ru')
    expect(queryClient.getQueryData(['preferences', 'user-1', X])).toMatchObject({ language: 'ru' })
  })

  it('снятый выбор языка (`language: null`) — язык снова с сервера, кэш других проектов сброшен', async () => {
    const api = server({ language: 'uk' })
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(api.reads).toEqual([X]))
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(api.reads).toEqual([X, Y]))
    view.rerender(shell(queryClient, i18n, api, X))
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(i18n.language).toBe('ru'))
    await act(async () => {})

    fireEvent.click(screen.getByRole('button', { name: 'reset' }))
    await waitFor(() => expect(api.updates).toEqual([{ language: 'ru' }, { language: null }]))
    // Подставной сервер без своего выбора отвечает языком по умолчанию — `uk`.
    await waitFor(() => expect(i18n.language).toBe('uk'))
    expect(queryClient.getQueryData(['preferences', 'user-1', Y])).toBeUndefined()
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(api.reads).toEqual([X, Y, Y]))
  })

  it('смена формата в X не переносит язык проекта X в кэш Y', async () => {
    // Свой язык пользователь не выбирал: X — русский проект, Y — украинский.
    const api = fakePreferencesApi(
      { language: 'uk', dateFormat: 'dmy', timeFormat: '24h' },
      { [X]: 'ru', [Y]: 'uk' },
    )
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(i18n.language).toBe('ru'))
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(i18n.language).toBe('uk'))
    view.rerender(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(i18n.language).toBe('ru'))

    fireEvent.click(screen.getByRole('button', { name: 'us' }))
    await waitFor(() => expect(probe()).toBe('Dec 4, 2026 15:13 Friday'))
    await waitFor(() =>
      expect(queryClient.getQueryData(['preferences', 'user-1', Y])).toMatchObject({
        dateFormat: 'us',
      }),
    )
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(i18n.language).toBe('uk'))
    expect(queryClient.getQueryData(['preferences', 'user-1', Y])).toMatchObject({
      language: 'uk',
      dateFormat: 'us',
    })
    expect(api.reads).toEqual([X, Y])
  })

  it('формат сохранён в X, пока открыт Y и его GET в пути, — Y получает свои настройки с сервера', async () => {
    // Долг тикета 04 (тикет 06, п. 6): ответ PUT отменял GET открытого проекта Y, у отменённого
    // запроса нет данных, повторного нет — Y оставался на языке X. Свой язык пользователь не
    // выбирал: X — русский проект, Y — украинский.
    const backend = fakePreferencesApi(
      { language: 'uk', dateFormat: 'dmy', timeFormat: '24h' },
      { [X]: 'ru', [Y]: 'uk' },
    )
    const { api, releasePut } = withHeldPut(backend)
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(i18n.language).toBe('ru'))

    // Формат `us` в X; PUT в пути, пользователь перешёл в Y, GET Y тоже в пути.
    fireEvent.click(screen.getByRole('button', { name: 'us' }))
    backend.hold()
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(backend.reads).toEqual([X, Y]))
    await act(async () => releasePut())

    // Y спрошен снова — уже после записи формата.
    await waitFor(() => expect(backend.reads).toEqual([X, Y, Y]))
    await act(async () => backend.release())
    await waitFor(() => expect(i18n.language).toBe('uk'))
    expect(probe()).toBe('Dec 4, 2026 15:13 Friday')
    expect(queryClient.getQueryData(['preferences', 'user-1', Y])).toEqual({
      language: 'uk',
      dateFormat: 'us',
      timeFormat: '24h',
      nextTaskPrompt: true,
      nextTaskDays: 1,
      timeZone: null,
      timeZoneOffered: null,
      projectTimeZone: null,
    })
  })

  it('формат сохранён в X, пока открыт Y с настройками в кэше, — Y не спрашивается снова', async () => {
    const backend = fakePreferencesApi(
      { language: 'uk', dateFormat: 'dmy', timeFormat: '24h' },
      { [X]: 'ru', [Y]: 'uk' },
    )
    const { api, releasePut } = withHeldPut(backend)
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(i18n.language).toBe('ru'))
    view.rerender(shell(queryClient, i18n, api, Y))
    await waitFor(() => expect(i18n.language).toBe('uk'))
    view.rerender(shell(queryClient, i18n, api, X))
    await waitFor(() => expect(i18n.language).toBe('ru'))

    fireEvent.click(screen.getByRole('button', { name: 'us' }))
    view.rerender(shell(queryClient, i18n, api, Y))
    await act(async () => releasePut())
    await waitFor(() =>
      expect(queryClient.getQueryData(['preferences', 'user-1', Y])).toMatchObject({
        dateFormat: 'us',
      }),
    )
    await act(async () => {})
    expect(backend.reads).toEqual([X, Y])
    expect(i18n.language).toBe('uk')
  })

  it('выбор одного пользователя не достаётся другому в той же вкладке', async () => {
    const first = server({ language: 'uk' })
    const second = server({ language: 'uk' })
    const i18n = createI18n('uk')
    const queryClient = newCache()
    const view = render(shell(queryClient, i18n, first, X, 'user-1'))
    await waitFor(() => expect(first.reads).toEqual([X]))
    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))
    await waitFor(() => expect(first.saved.language).toBe('ru'))

    view.rerender(shell(queryClient, i18n, second, X, 'user-2'))
    await waitFor(() => expect(second.reads).toEqual([X]))
    await waitFor(() => expect(i18n.language).toBe('uk'))
  })
})

/** Личные настройки и окно следующей задачи — то, что хуки видят сейчас. */
interface Hooks {
  latest: () => Promise<NextTaskPreferences>
  save: ReturnType<typeof useSavePreferences>
  shown: ReturnType<typeof usePreferences>
}

/** Отдаёт тесту хуки каждой отрисовки. */
function Hold({ onHooks }: { onHooks: (hooks: Hooks) => void }) {
  onHooks({
    latest: useLatestNextTask(),
    save: useSavePreferences(),
    shown: usePreferences(),
  })
  return null
}

// Окно «Запланувати наступну задачу» и его срок (тикет crm-tasks/20): спрашиваются у сервера, когда
// нужны; общие для всех проектов; несохранённый выбор в этом окне главнее ответа.
describe('FormatProvider: окно следующей задачи', () => {
  const X = 'project-x'
  const Y = 'project-y'

  function open(api: PreferencesApi) {
    const hooks = {} as Hooks
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const i18n = createI18n('uk')
    const at = (projectId: string, userId = 'user-1') => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <FormatProvider api={api} userId={userId} projectId={projectId}>
            <Hold onHooks={(now) => Object.assign(hooks, now)} />
          </FormatProvider>
        </QueryClientProvider>
      </I18nextProvider>
    )
    const view = render(at(X))
    return {
      hooks,
      go: (projectId: string, userId?: string) => view.rerender(at(projectId, userId)),
    }
  }

  // Кэш запросов сообщает экрану о новых данных отдельной задачей: дождаться и её.
  const settled = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  const setting = (nextTaskPrompt: boolean, nextTaskDays: number) => ({
    nextTaskPrompt,
    nextTaskDays,
  })

  /** Клиент, у которого ответы PUT и GET отдаёт тест: `answer(номер)`, `answer(номер, false)` — отказ. */
  function heldPuts(backend: FakePreferencesApi) {
    const puts: ((ok: boolean) => void)[] = []
    const api: PreferencesApi = {
      get: backend.get,
      // Сервер записывает сразу, ответ — позже.
      update: async (change, projectId) => {
        const answer = await backend.update(change, projectId)
        const ok = await new Promise<boolean>((resolve) => puts.push(resolve))
        if (!ok) throw new Error('503')
        return answer
      },
    }
    const answer = async (index: number, ok = true) => {
      puts[index]?.(ok)
      await settled()
    }
    return { api, answer }
  }

  it('сохранено в одном проекте — действует и в другом, уже открытом раньше', async () => {
    const api = server({})
    const { hooks, go } = open(api)
    await settled()
    go(Y)
    await settled()
    go(X)
    await act(async () => void (await hooks.save(setting(false, 5))))
    go(Y)
    await settled()
    expect(hooks.shown).toMatchObject(setting(false, 5))
    expect(await hooks.latest()).toEqual(setting(false, 5))
  })

  it('сохранённое здесь и изменённое потом на другом устройстве — с сервера', async () => {
    const api = server({})
    const { hooks } = open(api)
    await settled()
    await act(async () => void (await hooks.save(setting(false, 5))))
    api.saved = { ...api.saved, ...setting(true, 2) }
    let latest: NextTaskPreferences | undefined
    await act(async () => {
      latest = await hooks.latest()
    })
    expect(latest).toEqual(setting(true, 2))
    await settled()
    expect(hooks.shown).toMatchObject(setting(true, 2))
  })

  it('пока PUT в пути и после отказа — выбор этого окна', async () => {
    const backend = server({})
    const { api, answer } = heldPuts(backend)
    const { hooks } = open(api)
    await settled()
    void hooks.save({ nextTaskDays: 7 })
    await settled()
    backend.saved = { ...backend.saved, nextTaskDays: 1 }
    expect(await hooks.latest()).toEqual(setting(true, 7))
    await answer(0, false)
    expect(await hooks.latest()).toEqual(setting(true, 7))
  })

  it('ответ, прочитанный до записи, сохранённое не откатывает', async () => {
    const backend = server({})
    const { hooks } = open(backend)
    await settled()
    backend.hold()
    const latest = hooks.latest()
    await act(async () => void (await hooks.save(setting(false, 5))))
    backend.release()
    expect(await latest).toEqual(setting(false, 5))
    await settled()
    expect(hooks.shown).toMatchObject(setting(false, 5))
  })

  it('ответы двух PUT в обратном порядке — остаётся последний выбор', async () => {
    const { api, answer } = heldPuts(server({}))
    const { hooks } = open(api)
    await settled()
    void hooks.save({ nextTaskDays: 2 })
    void hooks.save({ nextTaskDays: 3 })
    await settled()
    await answer(1)
    await answer(0)
    expect(hooks.shown.nextTaskDays).toBe(3)

    // И сохранение другого поля, начатое раньше, срок не откатывает.
    void hooks.save({ dateFormat: 'us' })
    void hooks.save({ nextTaskDays: 4 })
    await settled()
    await answer(3)
    await answer(2)
    expect(hooks.shown).toMatchObject({ dateFormat: 'us', nextTaskDays: 4 })
  })

  /** Ответ `latest()`, когда сервер молчит. */
  async function whenSilent(backend: FakePreferencesApi, hooks: Hooks) {
    backend.hold()
    vi.useFakeTimers()
    try {
      const latest = hooks.latest()
      await vi.advanceTimersByTimeAsync(3000)
      return await latest
    } finally {
      vi.useRealTimers()
    }
  }

  it('сервер молчит — через 3 секунды известные значения', async () => {
    const backend = server({ nextTaskDays: 5 })
    const { hooks } = open(backend)
    await settled()
    expect(await whenSilent(backend, hooks)).toEqual(setting(true, 5))
  })

  it('новый проект ещё не прочитан, сервер молчит — значения другого проекта, но не другого человека', async () => {
    const backend = server(setting(false, 5))
    const { hooks, go } = open(backend)
    await settled()
    backend.hold()
    go(Y)
    await settled()
    expect(await whenSilent(backend, hooks)).toEqual(setting(false, 5))
    go(Y, 'user-2')
    await settled()
    expect(await whenSilent(backend, hooks)).toEqual(setting(true, 1))
  })

  it('первое чтение не удалось, второе удалось — его помнят, когда сервер замолчит', async () => {
    const backend = server(setting(false, 5))
    let refuse = true
    const { hooks } = open({
      get: (projectId) => (refuse ? Promise.reject(new Error('503')) : backend.get(projectId)),
      update: backend.update,
    })
    await settled()
    refuse = false
    expect(await hooks.latest()).toEqual(setting(false, 5))
    expect(await whenSilent(backend, hooks)).toEqual(setting(false, 5))
  })

  it('выбор одного пользователя другому не достаётся', async () => {
    const backend = server({})
    const { hooks, go } = open({ get: backend.get, update: () => Promise.reject(new Error('503')) })
    await settled()
    await act(async () => void (await hooks.save(setting(false, 5))))
    expect(await hooks.latest()).toEqual(setting(false, 5))
    go(X, 'user-2')
    await settled()
    expect(await hooks.latest()).toEqual(setting(true, 1))
  })
})

describe('useFormat вне FormatProvider', () => {
  it('формат по умолчанию на языке интерфейса', () => {
    render(
      <I18nextProvider i18n={createI18n('ru')}>
        <Probe />
      </I18nextProvider>,
    )
    expect(probe()).toBe('04.12.2026 15:13 пятница')
  })
})
