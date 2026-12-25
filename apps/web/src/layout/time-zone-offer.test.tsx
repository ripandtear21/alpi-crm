import type { UserPreferences } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../components/filter-menu/axe.ts'
import { fakeComputerZone } from '../format/fake-computer-zone.ts'
import { type FakePreferencesApi, fakePreferencesApi } from '../format/fake-preferences-api.ts'
import { FormatProvider, useFormat } from '../format/format-provider.tsx'
import { type PreferencesApi, PreferencesApiError } from '../format/preferences-api.ts'
import { createI18n, type Language } from '../i18n/index.ts'
import { settle } from '../test/settle.ts'
import { TimeZoneOffer } from './time-zone-offer.tsx'

// Предложение пояса компьютера (тикет crm-build/35): один раз на пояс и на всех устройствах, только
// если часы сейчас или в ближайший год показывают разное время. Проект — в Киеве.

/** 10:00 UTC зимой: 12:00 в Киеве, 11:00 в Мадриде. */
const NOW = '2026-12-10T10:00:00Z'

function Clock() {
  return <output data-testid="clock">{useFormat().formatTime(NOW)}</output>
}

/** Загрузка страницы на компьютере с поясом `computer`. */
async function open(api: PreferencesApi, computer: string, language: Language = 'uk') {
  cleanup()
  vi.stubEnv('TZ', computer)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <FormatProvider api={api} userId="user-1" projectId="project-x" timeZone="Europe/Kyiv">
          <Clock />
          <TimeZoneOffer />
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await settle()
}

const offer = () => screen.queryByRole('region')
const clock = () => screen.getByTestId('clock').textContent
const press = (name: string) =>
  fireEvent.click(within(offer() as HTMLElement).getByRole('button', { name }))
const person = (saved: Partial<UserPreferences> = {}): FakePreferencesApi =>
  fakePreferencesApi(saved)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('предложение часового пояса компьютера', () => {
  it('до ответа сервера вопроса нет; потом названы оба пояса и их время; сама CRM пояс не меняет', async () => {
    const api = person()
    api.hold()
    await open(api, 'Europe/Madrid')
    expect(offer()).toBeNull()
    api.release()
    await settle()
    expect(offer()?.textContent).toContain('Europe/Madrid (GMT+1)')
    expect(offer()?.textContent).toContain('Europe/Kyiv (GMT+2)')
    expect(await axeViolations(offer() as HTMLElement)).toEqual([])
    expect(clock()).toBe('12:00')
    expect(api.updates).toEqual([])
  })

  it('согласились — время по компьютеру; ни здесь, ни на другом устройстве больше не спросит', async () => {
    const api = person()
    await open(api, 'Europe/Madrid')
    press('Так, за комп’ютером')
    await waitFor(() => expect(clock()).toBe('11:00'))
    expect(api.updates).toEqual([{ timeZone: 'Europe/Madrid', timeZoneOffered: 'Europe/Madrid' }])
    expect(offer()).toBeNull()
    window.localStorage.clear()
    await open(api, 'Europe/Madrid')
    expect(offer()).toBeNull()
    expect(clock()).toBe('11:00')
  })

  it('отказались — время прежнее и этот пояс не предлагается; новый пояс компьютера — вопрос снова', async () => {
    const api = person()
    await open(api, 'Europe/Madrid')
    press('Ні, залишити як є')
    await waitFor(() => expect(offer()).toBeNull())
    expect(api.updates).toEqual([{ timeZoneOffered: 'Europe/Madrid' }])
    expect(clock()).toBe('12:00')
    window.localStorage.clear()
    await open(api, 'Europe/Madrid')
    expect(offer()).toBeNull()
    await open(api, 'Asia/Tokyo')
    expect(offer()?.textContent).toContain('Asia/Tokyo (GMT+9)')
  })

  it.each([
    ['тот же пояс', {}, 'Europe/Kyiv'],
    ['прежнее имя того же пояса', {}, 'Europe/Kiev'],
    ['другое имя тех же часов', {}, 'Europe/Helsinki'],
    ['свой пояс и есть пояс компьютера', { timeZone: 'Europe/Madrid' }, 'Europe/Madrid'],
    ['пояс уже предлагали', { timeZoneOffered: 'Europe/Kyiv' }, 'Europe/Kiev'],
  ])('вопроса нет: %s', async (_why, saved, computer) => {
    await open(person(saved), computer)
    expect(offer()).toBeNull()
  })

  it('вопроса нет: пояс компьютера не распознан (`EET`)', async () => {
    const asked = fakeComputerZone('EET')
    await open(person(), 'Europe/Kyiv')
    expect(offer()).toBeNull()
    expect(clock()).toBe('12:00')
    asked.mockRestore()
  })

  it('часы сейчас одинаковы, но летом разойдутся — вопрос есть', async () => {
    await open(person(), 'Africa/Johannesburg')
    expect(offer()?.textContent).toContain('Africa/Johannesburg (GMT+2)')
  })

  it('человек с личным поясом приехал в другой — вопрос о новом, сравнение с личным', async () => {
    await open(person({ timeZone: 'Asia/Tokyo', timeZoneOffered: 'Asia/Tokyo' }), 'Europe/Kyiv')
    expect(offer()?.textContent).toContain('Asia/Tokyo (GMT+9)')
    press('Так, за комп’ютером')
    await waitFor(() => expect(clock()).toBe('12:00'))
  })

  it('сервер отказал — вопрос остаётся, причина видна, время прежнее', async () => {
    const api = { get: person().get, update: () => Promise.reject(new Error('503')) }
    await open(api, 'Europe/Madrid')
    press('Так, за комп’ютером')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Не вдалося зберегти часовий пояс. Спробуйте ще раз.',
    )
    expect(clock()).toBe('12:00')
  })

  it.each([
    ['Так, за комп’ютером', 'alert'],
    ['Ні, залишити як є', null],
  ])(
    'сервер не знает этого пояса («%s») — на этом компьютере его больше не предлагаем',
    async (answer, role) => {
      const refuse = (status: number): PreferencesApi => ({
        get: person().get,
        update: () => Promise.reject(new PreferencesApiError(status)),
      })
      // Сбой сервера — не ответ о поясе: спросим снова.
      await open(refuse(503), 'Europe/Madrid')
      press(answer)
      await settle()
      await open(refuse(400), 'Europe/Madrid')
      press(answer)
      await settle()
      // Причина отказа видна сейчас; при следующем открытии вопроса нет.
      if (role) expect(screen.getByRole(role)).toBeTruthy()
      await open(refuse(400), 'Europe/Madrid')
      expect(offer()).toBeNull()
      // Компьютер в другом поясе — вопрос о нём.
      await open(refuse(400), 'Asia/Tokyo')
      expect(offer()?.textContent).toContain('Asia/Tokyo (GMT+9)')
    },
  )

  it('тексты на русском', async () => {
    await open(person({ language: 'ru' }), 'Europe/Madrid', 'ru')
    expect(offer()?.textContent).toContain('Часовой пояс этого компьютера')
    expect(
      within(offer() as HTMLElement)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Да, по компьютеру', 'Нет, оставить как есть'])
  })
})
