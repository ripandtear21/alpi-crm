import { PROJECT_HEADER } from '@alpi/shared'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeProjectsApi, PROJECT_ALPI } from '../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import { createMirrorApi } from './mirror-banner.tsx'

// Полоса режима зеркала Pipedrive (тикет crm-pipedrive-sync/04): настоящее дерево маршрутов и
// клиент по умолчанию (каркас AppLayout его подставляет сам); ответ `GET /api/project` —
// подставной fetch, остальные запросы идут в fetch тестовой обвязки (test/setup.ts).

const UK = 'Дані з Pipedrive — лише перегляд до дня переходу'
const RU = 'Данные из Pipedrive — только просмотр до дня перехода'

/** Ответ `GET /api/project` с режимом `pipedriveMirror`; запросы проекта — в `seen`. */
function answerProject(pipedriveMirror: boolean, seen: string[] = []) {
  const pageFetch = globalThis.fetch
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) === '/api/project') {
      seen.push(new Headers(init?.headers).get(PROJECT_HEADER) ?? '')
      return Response.json({ ...PROJECT_ALPI, pipedriveMirror })
    }
    return pageFetch(input, init)
  })
}

async function renderApp(language: Language = 'uk') {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <RouterProvider router={router} />
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('полоса режима зеркала Pipedrive', () => {
  it('проект в зеркале — полоса над страницей, запрос с проектом из адреса', async () => {
    const seen: string[] = []
    answerProject(true, seen)
    await renderApp()
    expect(await screen.findByText(UK)).toBeTruthy()
    expect(seen).toContain(PROJECT_ALPI.id)
    // Полоса — над содержимым раздела, не внутри него.
    const banner = screen.getByText(UK)
    expect(screen.getByRole('main').contains(banner)).toBe(false)
  })

  it('русский интерфейс — текст по-русски', async () => {
    answerProject(true)
    await renderApp('ru')
    expect(await screen.findByText(RU)).toBeTruthy()
  })

  it('проект не в зеркале — полосы нет', async () => {
    const seen: string[] = []
    answerProject(false, seen)
    await renderApp()
    await vi.waitFor(() => expect(seen).toContain(PROJECT_ALPI.id))
    // Ответ пришёл и отрисован: полосы нет.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.queryByText(UK)).toBeNull()
  })
})

describe('клиент режима зеркала', () => {
  it('true только при pipedriveMirror: true; отказ API — ошибка', async () => {
    const reply = (body: unknown, status = 200) =>
      createMirrorApi(async () => Response.json(body, { status })).isMirror(PROJECT_ALPI.id)
    expect(await reply({ pipedriveMirror: true })).toBe(true)
    expect(await reply({ pipedriveMirror: false })).toBe(false)
    expect(await reply({})).toBe(false)
    await expect(reply({ code: 'PROJECT_FORBIDDEN' }, 403)).rejects.toThrow('403')
  })
})
