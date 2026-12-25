import { UNACCEPTED_FIELDS, UNACCEPTED_REASONS, type UnacceptedValue } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import ruTexts from '../../locales/ru/from-pipedrive.json'
import ukTexts from '../../locales/uk/from-pipedrive.json'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../../routes/auth/fake-auth-api.ts'
import { DEAL_ID, fakeDealCardApi } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { fakeDealsApi } from '../../routes/deals/fake-deals-api.ts'
import {
  CONTACT_ID,
  fakeContactsApi,
  ORGANIZATION_ID,
  sampleContact,
} from '../contact-form/fake-contacts-api.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeProjectsApi } from '../project-switcher/fake-projects-api.ts'
import { fakeTask, fakeTasksApi, FAKE_TASK_IDS as ids } from '../task-form/fake-tasks-api.ts'
import { TaskForm } from '../task-form/task-form.tsx'
import type { Task } from '../task-form/tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../timeline/fake-timeline-api.ts'
import {
  type FakeFromPipedriveApi,
  fakeFromPipedriveApi,
  unaccepted,
} from './fake-from-pipedrive-api.ts'
import {
  createFromPipedriveApi,
  FromPipedriveApiError,
  FromPipedriveApiProvider,
} from './from-pipedrive-api.tsx'
import { FromPipedriveSection } from './unaccepted-list.tsx'

// Блок «З Pipedrive» (тикет crm-pipedrive-sync/45): сам список и его место в четырёх карточках.
// Подставные API, данные вымышленные.

const HINT = 'Значення, які CRM не прийняла. Тут їх можна лише переглянути.'
const FAILED = 'Не вдалося завантажити значення з Pipedrive.'

function show(api: FakeFromPipedriveApi, content: ReactNode, language: Language = 'uk') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={fakeTasksApi()}>
          <FromPipedriveApiProvider api={api}>{content}</FromPipedriveApiProvider>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

const block = (name = 'З Pipedrive') => screen.findByRole('region', { name })

/** Строки блока: подпись и всё, что под ней. */
const rowsOf = (region: HTMLElement) =>
  [...region.querySelectorAll('.unaccepted__row')].map((row) => [
    row.querySelector('dt')?.textContent,
    ...[...(row.querySelector('dd')?.children ?? [])].map((part) => part.textContent),
  ])

describe('список непринятых значений', () => {
  const open = (values: UnacceptedValue[], language: Language = 'uk') =>
    show(
      fakeFromPipedriveApi({ 'organizations/1': values }),
      <FromPipedriveSection
        projectId="project-1"
        entity="organizations"
        id="1"
        heading="h2"
        headingClassName=""
      />,
      language,
    )

  it('строка: поле, исходное значение, пояснение и причина словами; править нечем', async () => {
    open([
      unaccepted({ field: 'phones', value: '+380501112233', label: 'home', reason: 'phone_label' }),
      unaccepted({
        kind: 'custom',
        name: 'Джерело',
        nameRu: 'Источник',
        value: '99',
        reason: 'unknown_option',
      }),
      unaccepted({ kind: 'custom', key: 'f0f0', value: 'щось', reason: 'no_field' }),
      unaccepted({
        kind: 'product',
        field: 'item_price',
        name: 'Курс',
        value: '-5',
        reason: 'negative_price',
      }),
      unaccepted({ kind: 'product', field: 'is_enabled', name: 'Курс', reason: 'disabled_line' }),
      unaccepted({
        kind: 'file',
        name: 'відео.mp4',
        size: 30 * 1024 * 1024,
        reason: 'file_too_large',
      }),
      unaccepted({ field: 'phones', reason: 'bad_phone' }),
    ])
    const region = await block()
    expect(within(region).getByText(HINT)).toBeTruthy()
    expect(rowsOf(region)).toEqual([
      ['Телефон', '+380501112233', 'home', ukTexts.reasons.phone_label],
      ['Джерело', '99', ukTexts.reasons.unknown_option],
      ['Поле Pipedrive', 'щось', 'f0f0', ukTexts.reasons.no_field],
      ['Ціна', '-5', 'Курс', ukTexts.reasons.negative_price],
      ['Рядок товару', 'Курс', ukTexts.reasons.disabled_line],
      ['Файл', 'відео.mp4', '30 MB', ukTexts.reasons.file_too_large],
      ['Телефон', '—', ukTexts.reasons.bad_phone],
    ])
    expect(within(region).queryAllByRole('button')).toEqual([])
    expect(within(region).queryAllByRole('textbox')).toEqual([])
    expect(await axeViolations(region)).toEqual([])
  })

  it('русский интерфейс: свои слова и русское название поля', async () => {
    open(
      [
        unaccepted({
          kind: 'custom',
          name: 'Джерело',
          nameRu: 'Источник',
          value: '99',
          reason: 'unknown_option',
        }),
        unaccepted({ kind: 'custom', name: 'Канал', value: '98', reason: 'unknown_option' }),
      ],
      'ru',
    )
    expect(rowsOf(await block(ruTexts.title))).toEqual([
      ['Источник', '99', ruTexts.reasons.unknown_option],
      ['Канал', '98', ruTexts.reasons.unknown_option],
    ])
  })

  it('у каждого поля и причины ответа есть слова на обоих языках', () => {
    for (const texts of [ukTexts, ruTexts]) {
      expect(Object.keys(texts.fields).sort()).toEqual([...UNACCEPTED_FIELDS].sort())
      expect(Object.keys(texts.reasons).sort()).toEqual([...UNACCEPTED_REASONS].sort())
    }
  })

  it('разметка в значении — текст, а не HTML', async () => {
    open([unaccepted({ value: '<img src=x onerror="alert(1)">' })])
    const region = await block()
    expect(region.querySelector('img')).toBeNull()
    expect(within(region).getByText('<img src=x onerror="alert(1)">')).toBeTruthy()
  })

  it('длинное значение свёрнуто и раскрывается целиком', async () => {
    const long = `${'д'.repeat(400)}кінець`
    open([unaccepted({ value: long })])
    const region = await block()
    expect(region.textContent).not.toContain('кінець')
    const more = within(region).getByRole('button', { name: 'Показати повністю' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    expect(region.textContent).toContain(long)
    fireEvent.click(within(region).getByRole('button', { name: 'Згорнути' }))
    expect(region.textContent).not.toContain('кінець')
  })
})

describe('клиент', () => {
  it('адрес раздела и записи, заголовок проекта; отказ — ошибка с кодом', async () => {
    const fetchImpl = vi.fn(async () => Response.json([unaccepted()]))
    const api = createFromPipedriveApi(fetchImpl as unknown as typeof fetch)
    expect(await api.list('project-1', 'tasks', 'id 1')).toEqual([unaccepted()])
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/v1/tasks/id%201/from-pipedrive')
    expect([...new Headers(init.headers).values()]).toContain('project-1')
    const refused = createFromPipedriveApi(async () => new Response('{}', { status: 500 }))
    await expect(refused.list('project-1', 'deals', '1')).rejects.toBeInstanceOf(
      FromPipedriveApiError,
    )
  })
})

describe('блок в карточках', () => {
  /** Настоящий маршрут карточки. */
  function route(path: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: [`/p/alpi/${path}`] }),
      auth: fakeAuthApi(),
      projects: fakeProjectsApi(),
      deals: fakeDealsApi(),
      dealCard: fakeDealCardApi(),
      contacts: fakeContactsApi({ contacts: [sampleContact({ fromPipedrive: null })] }),
      timeline: fakeTimelineApi(),
      queryClient,
    })
    return <RouterProvider router={router} />
  }

  function form(task: Task | null) {
    return (
      <main>
        <h1>Задача</h1>
        <TaskForm
          projectId="project-1"
          currentUserId={ids.me}
          {...(task === null ? {} : { task })}
          onSaved={() => {}}
        />
      </main>
    )
  }

  const task = fakeTask()
  const CARDS = [
    ['сделка', `deals/${DEAL_ID}`, () => route(`deals/${DEAL_ID}`)],
    ['контакт', `contacts/${CONTACT_ID}`, () => route(`contacts/${CONTACT_ID}`)],
    [
      'организация',
      `organizations/${ORGANIZATION_ID}`,
      () => route(`organizations/${ORGANIZATION_ID}`),
    ],
    ['задача', `tasks/${task.id}`, () => form(task)],
  ] as const

  const VALUE = 'вигадане значення'

  it.each(CARDS)('%s: блок с непринятым — в карточке, без нарушений axe', async (_, key, card) => {
    const api = fakeFromPipedriveApi({ [key]: [unaccepted({ value: VALUE })] })
    show(api, card())
    const row = await screen.findByText(VALUE)
    expect(screen.getByText('З Pipedrive')).toBeTruthy()
    expect(api.calls).toEqual([key])
    const list = row.closest('.unaccepted') as HTMLElement
    expect(await axeViolations(list)).toEqual([])
  })

  it.each(CARDS)('%s: показать нечего — блока нет', async (_, key, card) => {
    const api = fakeFromPipedriveApi()
    show(api, card())
    await waitFor(() => expect(api.calls).toEqual([key]))
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByText('З Pipedrive')).toBeNull()
  })

  it.each(CARDS)(
    '%s: загрузить не вышло — об этом сказано; записи не видно — блока нет',
    async (_, key, card) => {
      const api = fakeFromPipedriveApi()
      api.failure = 500
      const { unmount } = show(api, card())
      expect(await screen.findByText(FAILED)).toBeTruthy()
      unmount()

      api.failure = 404
      show(api, card())
      await waitFor(() => expect(api.calls).toEqual([key, key]))
      await screen.findByRole('heading', { level: 1 })
      expect(screen.queryByText('З Pipedrive')).toBeNull()
      expect(screen.queryByText(FAILED)).toBeNull()
    },
  )

  it('сделка: у заголовка — число строк, одинаковые считаются каждая; не загрузилось — числа нет', async () => {
    const head = async () => (await screen.findByText('З Pipedrive')).closest('summary')
    const line = unaccepted({
      kind: 'product',
      field: 'is_enabled',
      name: 'Курс',
      reason: 'disabled_line',
    })
    const api = fakeFromPipedriveApi({ [`deals/${DEAL_ID}`]: [line, line] })
    const { unmount } = show(api, route(`deals/${DEAL_ID}`))
    expect((await head())?.textContent).toBe('З Pipedrive2')
    expect(screen.getAllByText(ukTexts.reasons.disabled_line)).toHaveLength(2)
    unmount()

    api.failure = 500
    show(api, route(`deals/${DEAL_ID}`))
    await screen.findByText(FAILED)
    expect((await head())?.textContent).toBe('З Pipedrive')
  })

  it('новая задача: спрашивать не о чем', async () => {
    const api = fakeFromPipedriveApi()
    show(api, form(null))
    await screen.findByLabelText('Тема')
    expect(api.calls).toEqual([])
  })
})
