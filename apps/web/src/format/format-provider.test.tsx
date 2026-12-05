import type { UserPreferences } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { i18n } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n, LANGUAGE_STORAGE_KEY } from '../i18n/index.ts'
import { LanguageSwitcher } from '../layout/language-switcher.tsx'
import { type FakePreferencesApi, fakePreferencesApi } from './fake-preferences-api.ts'
import { FormatProvider, useFormat } from './format-provider.tsx'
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
