import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type FieldDefinitionSummary, fullPermissions, type RolePermissions } from '@alpi/shared'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../../components/project-switcher/fake-projects-api.ts'
import { tasksQueryKey } from '../../../components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from '../../../format/fake-preferences-api.ts'
import type { PreferencesApi } from '../../../format/preferences-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { type FakeHistoryApi, fakeHistoryApi } from '../../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../../settings/history/history-api.tsx'
import { fakeDeal, fakeDealsApi } from '../fake-deals-api.ts'
import {
  type FakeListsApi,
  fakeContactRow,
  fakeDealRow,
  fakeListsApi,
  fakeOrganizationRow,
  LIST_ME,
  LIST_PIPELINE,
  LIST_STAGE_CALL,
} from './fake-lists-api.ts'
import { expectConditionsRow, expectInOrder, panelOf, toolbarOf } from './list-toolbar-shape.ts'
import { createListsApi, ListsApiError, type TrashItem } from './lists-api.ts'

// Списки сделок, контактов и организаций, фильтр, массовые действия и корзина (тикет
// crm-deals/12) в настоящем дереве маршрутов: вошедший пользователь, подставные API.

async function renderAt(
  path: string,
  api: FakeListsApi,
  deals = fakeDealsApi(),
  history: FakeHistoryApi = fakeHistoryApi(),
  onRouter?: (router: ReturnType<typeof createAppRouter>, queryClient: QueryClient) => void,
  preferences?: PreferencesApi,
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    deals,
    queryClient,
    ...(preferences ? { preferences } : {}),
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={history}>
          <RouterProvider router={router} />
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  onRouter?.(router, queryClient)
  await screen.findByRole('heading', { level: 1 })
  return api
}

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Редактор условий из меню «Фільтр» (тикет crm-filters/08): «+ Новий фільтр». */
async function openEditor(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
  return screen.findByRole('dialog', { name: 'Новий фільтр' })
}

/** Кнопка меню «⋯» панели списка (тикет crm-pipedrive-look/51). */
const moreMenu = () => screen.findByRole('button', { name: 'Інші дії зі списком' })

/** «Вивантажити CSV» — пункт меню «⋯» панели, как в Pipedrive §2.4 (тикет crm-pipedrive-look/51). */
async function exportFromMenu() {
  fireEvent.click(await moreMenu())
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Вивантажити CSV' }))
}

async function titles(): Promise<string[]> {
  const rows = within(await table())
    .getAllByRole('row')
    .slice(1)
  return rows.map((row) => within(row).getAllByRole('cell')[1]?.textContent ?? '')
}

function without(permissions: RolePermissions, standalone: string[]): RolePermissions {
  return {
    ...permissions,
    standalone: permissions.standalone.filter((p) => !standalone.includes(p)),
  }
}

/** Подставной API, у которого выдача списка отказывает (422) фильтрам с `marker` в условиях. */
function rejectingPage(api: FakeListsApi, marker: string): FakeListsApi & { rejected: number } {
  const page = api.page
  const result = Object.assign(api, { rejected: 0 })
  result.page = ((projectId, entity, query) => {
    if (JSON.stringify(query.filter).includes(marker)) {
      result.rejected += 1
      return Promise.reject(new ListsApiError(422, 'CUSTOM_FIELD_UNKNOWN'))
    }
    return page(projectId, entity, query)
  }) as FakeListsApi['page']
  return result
}

/** Ключи последнего фильтра списка в памяти браузера. */
function storedListFilters(): string[] {
  const keys: string[] = []
  for (let i = 0; i < window.localStorage.length; i++) {
    const key = window.localStorage.key(i)
    if (key?.startsWith('alpi.list.filter.')) keys.push(key)
  }
  return keys
}

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

it('сделка без контакта — прочерк без ссылки; контакт скрыт от роли — пояснение, не «немає»', async () => {
  const api = fakeListsApi({
    deals: [
      fakeDealRow({ title: 'Без людини', primaryContactId: null, contactName: null }),
      fakeDealRow({ title: 'Скрита', contactName: null }),
    ],
  })
  api.savedColumns.deals = ['title', 'contact']
  await renderAt('/deals/list', api)
  expect((await titles()).sort()).toEqual(['Без людини', 'Скрита'])
  const row = (title: string) => screen.getByRole('row', { name: new RegExp(title) })
  // Прочерк — для глаз, слова — для чтения с экрана.
  const none = within(row('Без людини')).getByText('Контакту немає')
  expect(none.className).toBe('visually-hidden')
  expect(none.previousElementSibling?.textContent).toBe('—')
  expect(none.previousElementSibling?.getAttribute('aria-hidden')).toBe('true')
  expect(within(row('Скрита')).getByText('контакт поза вашим охопленням')).toBeTruthy()
  expect(within(row('Скрита')).queryByText('Контакту немає')).toBeNull()
  const links = within(await table()).getAllByRole('link')
  expect(links.map((link) => link.getAttribute('href')).join()).not.toContain('/contacts/')
})

describe('счётчик и предел времени (тикет crm-build/24)', () => {
  const deals = () => fakeListsApi({ deals: [fakeDealRow({ title: 'Перша' })] })

  it('строки не ждут счётчика: «Рахуємо…» на его месте, потом число', async () => {
    const api = deals()
    const { count, dealTotals } = api
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    api.count = (async (...args: Parameters<typeof count>) => {
      await gate
      return count(...args)
    }) as FakeListsApi['count']
    api.dealTotals = async (...args) => {
      await gate
      return dealTotals(...args)
    }
    await renderAt('/deals/list', api)
    expect(await titles()).toEqual(['Перша'])
    expect(screen.getByText('Рахуємо…', { selector: '.list-count' })).toBeTruthy()
    // Место итога под таблицей занято сразу: «Показати ще» и таблица не сдвигаются.
    expect(screen.getByText('Рахуємо підсумок…', { selector: '.list-totals' })).toBeTruthy()
    await act(async () => release())
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    expect(screen.queryByText('Рахуємо…')).toBeNull()
    await waitFor(() => expect(screen.queryByText('Рахуємо підсумок…')).toBeNull())
  })

  it('счётчик не успел — «Кількість невідома», строки на месте', async () => {
    const api = deals()
    const timeout = () => Promise.reject(new ListsApiError(503, 'QUERY_TIMEOUT'))
    api.count = timeout as FakeListsApi['count']
    api.dealTotals = timeout
    await renderAt('/deals/list', api)
    expect(await titles()).toEqual(['Перша'])
    expect(await screen.findByText('Кількість невідома', { selector: '.list-count' })).toBeTruthy()
    expect(await screen.findByText('Підсумок порахувати не вдалося')).toBeTruthy()
  })

  it('список не успел — понятный текст, а не «оновіть сторінку»; запрос не повторяется', async () => {
    const api = deals()
    const page = vi.fn(() => Promise.reject(new ListsApiError(503, 'QUERY_TIMEOUT')))
    api.page = page as unknown as FakeListsApi['page']
    await renderAt('/deals/list', api)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Запит виконувався надто довго, тому сервер його зупинив. Звузьте відбір або спробуйте пізніше.',
    )
    // Подставные счётчик и итог берут строки той же функцией — с сортировкой по id, это не выдача.
    const asked = page.mock.calls as unknown as [string, string, { sort: string }][]
    expect(asked.filter(([, , query]) => query.sort !== 'id:asc')).toHaveLength(1)
  })

  /** Окно снова в фокусе: запросы экрана перечитываются. */
  async function refetchOnFocus() {
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }
  afterEach(() => focusManager.setFocused(undefined))

  it('счётчик не обновился — прежнее число не стоит как свежее, итог тоже; строки на месте', async () => {
    const api = deals()
    await renderAt('/deals/list', api)
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('Рахуємо підсумок…')).toBeNull())

    const timeout = () => Promise.reject(new ListsApiError(503, 'QUERY_TIMEOUT'))
    api.count = timeout as FakeListsApi['count']
    api.dealTotals = timeout
    await refetchOnFocus()
    expect(await screen.findByText('Кількість невідома', { selector: '.list-count' })).toBeTruthy()
    expect(await screen.findByText('Підсумок порахувати не вдалося')).toBeTruthy()
    expect(screen.queryByText('1 угода')).toBeNull()
    expect(await titles()).toEqual(['Перша'])
  })

  it('выбрано всё по фильтру, а число пропало — в выборе и действии словами, не прочерком', async () => {
    const api = deals()
    api.count = (async () => ({ count: 12_345, approximate: false })) as FakeListsApi['count']
    await renderAt('/deals/list', api)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(
      await screen.findByRole('button', { name: /^Вибрати всі 12\s345 за фільтром$/ }),
    )
    api.count = (() =>
      Promise.reject(new ListsApiError(503, 'QUERY_TIMEOUT'))) as FakeListsApi['count']
    await refetchOnFocus()
    expect(
      await screen.findByText('Вибрано всі за фільтром: кількість невідома', undefined, {
        timeout: 5_000,
      }),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText('Усі записи за фільтром: кількість невідома')).toBeTruthy()
  }, 15_000)

  it('выбрано всё по фильтру, число считается заново — «Рахуємо…» в выборе и в действии, отказ — «кількість невідома»', async () => {
    const api = deals()
    api.count = (async () => ({ count: 12_345, approximate: false })) as FakeListsApi['count']
    let client: QueryClient | undefined
    await renderAt('/deals/list', api, undefined, undefined, (_, queryClient) => {
      client = queryClient
    })
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(
      await screen.findByRole('button', { name: /^Вибрати всі 12\s345 за фільтром$/ }),
    )
    let refuse: () => void = () => {}
    api.count = (() =>
      new Promise((_, reject) => {
        refuse = () => reject(new ListsApiError(503, 'QUERY_TIMEOUT'))
      })) as FakeListsApi['count']
    act(() => {
      void client?.resetQueries({ predicate: ({ queryKey }) => queryKey.includes('count') })
    })
    expect(await screen.findByText('Вибрано всі за фільтром: Рахуємо…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText('Усі записи за фільтром: Рахуємо…')).toBeTruthy()
    await act(async () => refuse())
    expect(
      await within(dialog).findByText('Усі записи за фільтром: кількість невідома'),
    ).toBeTruthy()
    expect(screen.queryByText(/Рахуємо…/)).toBeNull()
  }, 15_000)

  it('403 на список — ни счётчика, ни строки итога, и после обновления, когда числа уже были', async () => {
    const api = deals()
    const denied = () => Promise.reject(new ListsApiError(403, 'FORBIDDEN'))
    await renderAt('/deals/list', api)
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    api.page = denied as FakeListsApi['page']
    await refetchOnFocus()
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(document.querySelector('.list-count')).toBeNull()
    expect(document.querySelector('.list-totals')).toBeNull()

    cleanup()
    const closed = deals()
    closed.page = denied as FakeListsApi['page']
    closed.count = denied as FakeListsApi['count']
    closed.dealTotals = denied
    await renderAt('/deals/list', closed)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(document.querySelector('.list-count')).toBeNull()
    expect(document.querySelector('.list-totals')).toBeNull()
  })

  it('сервер не принял отбор (422) — строки итога под отказом нет', async () => {
    const api = deals()
    api.page = (() =>
      Promise.reject(new ListsApiError(422, 'CUSTOM_FIELD_UNKNOWN'))) as FakeListsApi['page']
    api.dealTotals = () => Promise.reject(new ListsApiError(422, 'CUSTOM_FIELD_UNKNOWN'))
    await renderAt('/deals/list', api)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(document.querySelector('.list-totals')).toBeNull()
  })

  it('точное число не посчитано — «10 000+» в счётчике, выборе и массовом действии; действие получает фильтр', async () => {
    const api = deals()
    api.count = (async () => ({ count: 10_000, approximate: true })) as FakeListsApi['count']
    await renderAt('/deals/list', api)
    const shown = await screen.findByText(/^10\s000\+ угод$/, { selector: '.list-count' })
    expect(shown.textContent).not.toContain('≈')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(
      await screen.findByRole('button', { name: /^Вибрати всі 10\s000\+ за фільтром$/ }),
    )
    expect(screen.getByText(/^Вибрано всі за фільтром: 10\s000\+$/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText(/^Усі записи за фільтром: 10\s000\+$/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    await waitFor(() =>
      expect(api.calls.find((c) => c.method === 'startBulk')?.value).toMatchObject({
        selection: { filter: { and: [{ field: 'status', op: 'eq', value: 'open' }] } },
      }),
    )
  }, 15_000)

  it('контакты: «Знайдено: 10 000+»; точное число выше 10 000 — как есть', async () => {
    const api = fakeListsApi({ contacts: [fakeContactRow()] })
    api.count = (async () => ({ count: 10_000, approximate: true })) as FakeListsApi['count']
    await renderAt('/contacts', api)
    expect(
      await screen.findByText(/^Знайдено: 10\s000\+$/, { selector: '.list-count' }),
    ).toBeTruthy()
    cleanup()
    api.count = (async () => ({ count: 37_268, approximate: false })) as FakeListsApi['count']
    await renderAt('/contacts', api)
    expect(await screen.findByText(/^Знайдено: 37\s268$/, { selector: '.list-count' })).toBeTruthy()
  })

  it('место счётчика — постоянной ширины', () => {
    expect(listsRule('.list-count')).toMatch(/min-width:\s*17ch;/)
  })
})

describe('список сделок', () => {
  it('строки, счётчик и сортировка по сумме с сервера', async () => {
    const api = await renderAt(
      '/deals/list',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Середня', amount: 200 }),
          fakeDealRow({ title: 'Мала', amount: 100 }),
          fakeDealRow({ title: 'Велика', amount: 300 }),
          fakeDealRow({ title: 'Архівна', amount: 50, archivedAt: '2026-11-02T10:00:00.000Z' }),
        ],
      }),
    )
    // Счётчик списка сделок — «N угод» (тикет crm-filters/08).
    expect(await screen.findByText('3 угоди', { selector: '.list-count' })).toBeTruthy()
    expect(await titles()).toHaveLength(3)

    fireEvent.click(screen.getByRole('button', { name: /^Сума/ }))
    await waitFor(async () => expect(await titles()).toEqual(['Мала', 'Середня', 'Велика']))
    expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'amount:asc' } })
    expect(screen.getByRole('columnheader', { name: /Сума/ }).getAttribute('aria-sort')).toBe(
      'ascending',
    )

    fireEvent.click(screen.getByRole('button', { name: /^Сума/ }))
    await waitFor(async () => expect(await titles()).toEqual(['Велика', 'Середня', 'Мала']))
  }, 15_000)

  // Тикет crm-build/35: день продажи — проекта, у всех один; остальные даты — часами смотрящего.
  it('личный пояс: «Виграно» и «Програно» — день проекта с подписью, «Створено» — свой день', async () => {
    const zoneKey = 'alpi.time-zone.user-1'
    window.localStorage.setItem(zoneKey, 'America/New_York')
    try {
      const at = '2026-11-05T23:30:00.000Z'
      const api = fakeListsApi({
        deals: [fakeDealRow({ title: 'Виграна', status: 'won', wonAt: at, createdAt: at })],
      })
      api.savedColumns.deals = ['title', 'wonAt', 'createdAt']
      await renderAt('/deals/list?closed=1', api)
      await waitFor(async () => expect(await titles()).toEqual(['Виграна']))
      const [, row] = within(await table()).getAllByRole('row')
      expect(row?.textContent).toContain('06.11.2026 GMT+2')
      expect(row?.textContent).toContain('05.11.2026')
      expect(row?.textContent?.match(/GMT/g)).toHaveLength(1)
    } finally {
      window.localStorage.removeItem(zoneKey)
    }
  })

  it('сортировка по любой колонке: заголовок каждой колонки, кроме меток, товаров и последней заявки, — кнопка, «Виграно» и «Програно» в обе стороны, пустые в конце (тикет crm-filters/24)', async () => {
    // Закрытые — по ссылке «Показати закриті угоди» (тикет crm-pipedrive-look/37).
    const api = await renderAt(
      '/deals/list?closed=1',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Пізня', status: 'won', wonAt: '2026-11-10T10:00:00.000Z' }),
          fakeDealRow({ title: 'Рання', status: 'won', wonAt: '2026-11-05T10:00:00.000Z' }),
          fakeDealRow({ title: 'Відкрита' }),
          fakeDealRow({ title: 'Втрачена', status: 'lost', lostAt: '2026-11-07T10:00:00.000Z' }),
        ],
      }),
    )
    await waitFor(async () => expect(await titles()).toHaveLength(4))
    // Все колонки списка — видимы.
    fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    for (const box of within(dialog).getAllByRole('checkbox') as HTMLInputElement[]) {
      if (!box.checked) fireEvent.click(box)
    }
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    const headers = (await screen.findAllByRole('columnheader')).filter(
      (th) => !within(th).queryByRole('checkbox'),
    )
    expect(headers.length).toBeGreaterThanOrEqual(16)
    for (const th of headers) {
      // «Мітки» и «Товари» — набор, а не одно значение (тикеты crm-pipedrive-look/27,
      // crm-filters/43); по полям последней заявки сортировки тоже нет (там же).
      if (/^(Мітки|Товари)$|\(остання реєстрація\)$/.test(th.textContent ?? '')) {
        expect(within(th).queryByRole('button')).toBeNull()
        continue
      }
      expect(within(th).queryByRole('button'), th.textContent ?? '').not.toBeNull()
    }

    const sortBy = (name: RegExp) =>
      fireEvent.click(within(screen.getByRole('columnheader', { name })).getByRole('button'))
    sortBy(/Виграно/)
    await waitFor(async () =>
      expect(await titles()).toEqual(['Рання', 'Пізня', 'Відкрита', 'Втрачена']),
    )
    expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'wonAt:asc' } })
    sortBy(/Виграно/)
    await waitFor(async () =>
      expect(await titles()).toEqual(['Пізня', 'Рання', 'Втрачена', 'Відкрита']),
    )
    expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'wonAt:desc' } })

    sortBy(/Програно/)
    await waitFor(() =>
      expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'lostAt:asc' } }),
    )
    await waitFor(async () => expect((await titles())[0]).toBe('Втрачена'))
    sortBy(/Програно/)
    await waitFor(() =>
      expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'lostAt:desc' } }),
    )
    expect(screen.getByRole('columnheader', { name: /Програно/ }).getAttribute('aria-sort')).toBe(
      'descending',
    )
  }, 20_000)

  describe('строка итогов в гривнах (тикет crm-rates/02)', () => {
    const rows = () => [
      fakeDealRow({ title: 'Євро', amount: 100, currency: 'EUR' }),
      fakeDealRow({ title: 'Долар', amount: 20, currency: 'USD' }),
      fakeDealRow({ title: 'Гривня', amount: 250, currency: 'UAH' }),
      fakeDealRow({ title: 'На дзвінку', amount: 10, currency: 'EUR', stageId: LIST_STAGE_CALL }),
      fakeDealRow({ title: 'Архівна', amount: 999, archivedAt: '2026-11-02T10:00:00.000Z' }),
    ]
    const totals = () => screen.findByRole('status', { name: 'Підсумок за фільтром' })

    it('число сделок фильтра, «≈ N ₴» и подсказка с валютами и датой; перечитывается при смене фильтра', async () => {
      const api = fakeListsApi({ deals: rows() })
      api.rates = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
      await renderAt('/deals/list', api)
      // 110 × 45.5 + 20 × 41.25 + 250 = 6080; архивная не в счёт.
      await waitFor(async () => expect((await totals()).textContent).toMatch(/4 угоди/))
      const row = await totals()
      expect(row.textContent).toMatch(/≈\s*6\s080\s*₴/)
      const total = within(row).getByTitle(/курс НБУ на 27\.11\.2026/)
      expect(total.getAttribute('title')).toMatch(/110\s*€/)
      expect(total.getAttribute('title')).toMatch(/20\s*\$/)
      expect(total.getAttribute('title')).toMatch(/250\s*₴/)

      const panel = await openEditor()
      fireEvent.click(
        within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
      )
      fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'currency' } })
      fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'EUR' } })
      fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
      // Только EUR: 110 × 45.5 = 5005.
      await waitFor(async () => expect((await totals()).textContent).toMatch(/2 угоди/))
      expect((await totals()).textContent).toMatch(/≈\s*5\s005\s*₴/)
    })

    it('без курса: суммы по валютам и пометка «курс НБУ недоступний»', async () => {
      await renderAt('/deals/list', fakeListsApi({ deals: rows() }))
      await waitFor(async () => expect((await totals()).textContent).toMatch(/4 угоди/))
      const text = (await totals()).textContent ?? ''
      expect(text).toMatch(/110[^0-9]*€/)
      expect(text).toMatch(/20[^0-9]*\$/)
      expect(text).toMatch(/250[^0-9]*₴/)
      expect(text).toMatch(/курс НБУ недоступний/)
      expect(text).not.toMatch(/≈/)
    })

    it('валюта без курса: итог по остальным, её сумма — рядом, «без курсу» (тикет crm-build/40)', async () => {
      const text = async () => ((await totals()).textContent ?? '').replace(/\s/g, ' ')
      const api = fakeListsApi({
        deals: [
          ...rows(),
          fakeDealRow({ title: 'Злоті', amount: 1200, currency: 'PLN' }),
          fakeDealRow({ title: 'Єни', amount: 150.5, currency: 'JPY' }),
          fakeDealRow({ title: 'Нуль', amount: 0, currency: 'CZK' }),
        ],
      })
      api.rates = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await text()).toMatch(/7 угод/))
      const marks = [...(await totals()).querySelectorAll('.uah-total__unrated')]
      expect(marks.map((mark) => mark.textContent?.replace(/\s/g, ' '))).toEqual([
        'без курсу: 1 200 PLN',
        'без курсу: 150,50 JPY',
      ])
      expect(await text()).toContain('≈ 6 080 ₴')
      expect(await text()).not.toContain('недоступний')
      const hint = (await totals()).querySelector('.uah-total')?.getAttribute('title') ?? ''
      expect(hint.replace(/\s/g, ' ')).toContain('без курсу: 1 200 PLN')
    })

    it('все деньги — в валюте без курса: нет ни «≈ 0 ₴», ни «курс НБУ недоступний» (тикет crm-build/40)', async () => {
      const api = fakeListsApi({
        deals: [fakeDealRow({ title: 'Злоті', amount: 1200, currency: 'PLN' })],
      })
      api.rates = { date: '2026-11-27', EUR: 45.5, USD: 41.25 }
      await renderAt('/deals/list', api)
      await waitFor(async () =>
        expect((await totals()).textContent?.replace(/\s/g, ' ')).toBe(
          '1 угодабез курсу: 1 200 PLN',
        ),
      )
    })

    it('клиент API: итог — `/deals/totals` с теми же параметрами, что у счётчика', async () => {
      const fetchImpl = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(JSON.stringify({ count: 0, sums: {}, rateDate: null }), { status: 200 }),
      )
      const filter = { and: [{ field: 'stage', op: 'eq' as const, value: LIST_STAGE_CALL }] }
      const filterId = '00000000-0000-4000-9700-000000000001'
      const api = createListsApi(fetchImpl)
      await api.dealTotals('project-1', { filter, filterId })
      await api.count('project-1', 'deals', { filter, filterId })
      const [totals, count] = fetchImpl.mock.calls.map(
        ([input]) => new URL(String(input), 'http://localhost'),
      )
      expect(totals?.pathname).toBe('/api/v1/deals/totals')
      expect(count?.pathname).toBe('/api/v1/deals/count')
      // Сохранённый фильтр — `filter_id` (тикет crm-filters/08), дерево — `filter=`. Без
      // «закрытых» `status` нет: сервер отдаёт открытые (тикет crm-pipedrive-look/37).
      for (const url of [totals, count]) {
        expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
          archived: 'any',
          filter: JSON.stringify(filter),
          filter_id: filterId,
        })
      }
    })

    it('клиент API: сохранённые фильтры — `/v1/filters`, не `/v1/saved-filters` (тикет crm-filters/08)', async () => {
      const fetchImpl = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response('[]', { status: 200 }),
      )
      await createListsApi(fetchImpl).menu.filters('project-1', 'contacts')
      const url = new URL(String(fetchImpl.mock.calls[0]?.[0]), 'http://localhost')
      expect(`${url.pathname}${url.search}`).toBe('/api/v1/filters?type=contacts')
    })
  })

  it('«Показати ще» подгружает следующую страницу по курсору', async () => {
    const api = fakeListsApi({
      deals: Array.from({ length: 5 }, (_, i) => fakeDealRow({ title: `Угода ${i}`, amount: i })),
    })
    api.pageSize = 2
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }))
    await waitFor(async () => expect(await titles()).toHaveLength(4))
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }))
    await waitFor(async () => expect(await titles()).toHaveLength(5))
    expect(screen.queryByRole('button', { name: 'Показати ще' })).toBeNull()
  })

  it('ссылка из колонки канбана: фильтр воронки и этапа из адреса', async () => {
    const api = await renderAt(
      `/deals/list?pipeline=${LIST_PIPELINE}&stage=${LIST_STAGE_CALL}`,
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'На дзвінку', stageId: LIST_STAGE_CALL }),
          fakeDealRow({ title: 'Новий лід' }),
        ],
      }),
    )
    await waitFor(async () => expect(await titles()).toEqual(['На дзвінку']))
    expect(api.calls.find((c) => c.method === 'page')?.value).toMatchObject({
      filter: {
        and: [
          { field: 'pipeline', op: 'eq', value: LIST_PIPELINE },
          { field: 'stage', op: 'eq', value: LIST_STAGE_CALL },
        ],
      },
    })
    // Воронка — в выборе воронки, этап — быстрым условием (тикет crm-filters/08).
    expect((screen.getByRole('combobox', { name: 'Воронка' }) as HTMLSelectElement).value).toBe(
      LIST_PIPELINE,
    )
    expect(
      within(screen.getByRole('group', { name: 'Швидкі умови' })).getAllByLabelText('Поле'),
    ).toHaveLength(1)
  })

  it('фильтр: условие «статус = виграна» уходит в запрос и сужает список', async () => {
    const api = await renderAt(
      '/deals/list',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Виграна', status: 'won' }),
          fakeDealRow({ title: 'Відкрита' }),
        ],
      }),
    )
    // По умолчанию — открытые; условие по статусу главнее (тикет crm-pipedrive-look/37).
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    await waitFor(async () => expect(await titles()).toEqual(['Виграна']))
    expect(api.calls.at(-1)?.value).toMatchObject({
      filter: { and: [{ field: 'status', op: 'eq', value: 'won' }] },
    })
    expect(screen.getByText('1 угода', { selector: '.list-count' })).toBeTruthy()
  })

  it('фильтр без значения не применяется: подсказка в панели', async () => {
    await renderAt('/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'title' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(await within(panel).findByText('Заповніть значення в усіх умовах.')).toBeTruthy()
  })

  it('фильтр и сортировка — в адресе без новой записи истории; тот же адрес даёт тот же список (тикет crm-filters/12)', async () => {
    const rows = [
      fakeDealRow({ title: 'Виграна дорога', status: 'won', amount: 900 }),
      fakeDealRow({ title: 'Виграна дешева', status: 'won', amount: 100 }),
      fakeDealRow({ title: 'Відкрита' }),
    ]
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi({ deals: rows }),
      undefined,
      undefined,
      (r) => {
        router = r
      },
    )
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    const entries = router?.history.length
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    await waitFor(async () => expect(await titles()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: /^Сума/ }))

    await waitFor(async () => expect(await titles()).toEqual(['Виграна дешева', 'Виграна дорога']))
    const won = { and: [{ field: 'status', op: 'eq', value: 'won' }] }
    await waitFor(() =>
      expect(router?.state.location.search).toEqual({
        filter: JSON.stringify(won),
        sort: 'amount:asc',
      }),
    )
    expect(router?.history.length).toBe(entries)

    // Тот же адрес (возврат из карточки, закладка) — тот же фильтр и сортировка.
    const href = router?.state.location.href ?? ''
    cleanup()
    const api = await renderAt(href, fakeListsApi({ deals: rows }))
    await waitFor(async () => expect(await titles()).toEqual(['Виграна дешева', 'Виграна дорога']))
    expect(api.calls.find((c) => c.method === 'page')?.value).toMatchObject({
      filter: won,
      sort: 'amount:asc',
    })
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
  }, 15_000)

  it('возврат «назад» из карточки сделки: фильтр списка на месте (тикет crm-filters/12)', async () => {
    const api = fakeListsApi({
      deals: [fakeDealRow({ title: 'Виграна', status: 'won' }), fakeDealRow({ title: 'Відкрита' })],
    })
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderAt(
      `/p/alpi/deals/list?pipeline=${LIST_PIPELINE}&stage=${LIST_STAGE_CALL}`,
      api,
      undefined,
      undefined,
      (r) => {
        router = r
      },
    )
    // Воронка и этап ссылки канбана остаются выбором воронки и быстрым условием (crm-filters/08).
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    await screen.findByRole('button', { name: 'Незбережений фільтр (1)' })
    await waitFor(() => expect(router?.state.location.search).toHaveProperty('filter'))
    expect(router?.state.location.search).toHaveProperty('pipeline', LIST_PIPELINE)

    await router?.navigate({ to: '/p/$code/deals/$dealId', params: { code: 'alpi', dealId: 'd1' } })
    router?.history.back()
    expect(await screen.findByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
    const last = api.calls.filter((c) => c.method === 'page').at(-1)?.value as {
      filter: { and: unknown[] }
    }
    expect(JSON.stringify(last.filter)).toContain('"won"')
    expect(JSON.stringify(last.filter)).toContain(LIST_STAGE_CALL)
  })

  it('вид «Воронка» переключателя ведёт на канбан той же воронки с фильтром списка (тикеты crm-filters/12, crm-pipedrive-look/12)', async () => {
    const status = { field: 'status', op: 'eq', value: 'open' }
    await renderAt(
      `/p/alpi/deals/list?pipeline=${LIST_PIPELINE}&filter=${encodeURIComponent(JSON.stringify({ and: [status] }))}`,
      fakeListsApi({ deals: [fakeDealRow()] }),
    )
    const views = await screen.findByRole('navigation', { name: 'Вид угод' })
    // Слева на панели, в одной строке с меню «Фільтр» и счётчиком (pipedrive-screens.md §2.4).
    expect(views.closest('.page-toolbar__row')).not.toBeNull()
    expect(within(views).getByRole('link', { name: 'Список' }).getAttribute('aria-current')).toBe(
      'page',
    )
    expect(screen.queryByRole('link', { name: 'Канбан' })).toBeNull()
    const link = within(views).getByRole('link', { name: 'Воронка' })
    expect(link.getAttribute('aria-current')).toBeNull()
    const href = new URL(link.getAttribute('href') ?? '', 'http://x')
    expect(href.pathname).toBe('/p/alpi/deals')
    expect(href.searchParams.get('pipeline')).toBe(LIST_PIPELINE)
    // Условия — JSON без кавычек вокруг (тикет crm-filters/38): `filter={…}`, не `filter="{…}"`.
    expect(JSON.parse(href.searchParams.get('filter') ?? '""')).toEqual({ and: [status] })
  })

  it('без параметров адреса список открывается с последним фильтром (тикет crm-filters/12)', async () => {
    const rows = [
      fakeDealRow({ title: 'Виграна', status: 'won' }),
      fakeDealRow({ title: 'Відкрита' }),
    ]
    await renderAt(
      `/p/alpi/deals/list?filter=${encodeURIComponent(JSON.stringify({ and: [{ field: 'status', op: 'eq', value: 'won' }] }))}`,
      fakeListsApi({ deals: rows }),
    )
    await waitFor(async () => expect(await titles()).toEqual(['Виграна']))
    cleanup()
    await renderAt('/p/alpi/deals/list', fakeListsApi({ deals: rows }))
    await waitFor(async () => expect(await titles()).toEqual(['Виграна']))
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
  }, 15_000)

  it('негодные фильтр и сортировка в адресе (старая закладка) — молча по умолчанию (тикет crm-filters/12)', async () => {
    const api = await renderAt(
      '/p/alpi/deals/list?filter=%7Bnope&sort=secret:up',
      fakeListsApi({ deals: [fakeDealRow()] }),
    )
    await waitFor(async () => expect(await titles()).toHaveLength(1))
    expect(api.calls.find((c) => c.method === 'page')?.value).toMatchObject({
      filter: { and: [] },
      sort: 'stageChangedAt:desc',
    })
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Незбережений фільтр/ })).toBeNull()
  })

  it('устаревший фильтр из памяти (сервер отказал 422) молча сбрасывается; память очищена (тикет crm-filters/12)', async () => {
    const won = { and: [{ field: 'status', op: 'eq', value: 'won' }] }
    const rows = [
      fakeDealRow({ title: 'Виграна', status: 'won' }),
      fakeDealRow({ title: 'Відкрита' }),
    ]
    await renderAt(
      `/p/alpi/deals/list?filter=${encodeURIComponent(JSON.stringify(won))}`,
      fakeListsApi({ deals: rows }),
    )
    await waitFor(async () => expect(await titles()).toEqual(['Виграна']))
    cleanup()

    // Тот же фильтр сервер больше не принимает (например, поле убрали в архив).
    const api = rejectingPage(fakeListsApi({ deals: rows }), 'won')
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderAt('/p/alpi/deals/list', api, undefined, undefined, (r) => {
      router = r
    })
    // Список по умолчанию — открытые (тикет crm-pipedrive-look/37).
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Незбережений фільтр/ })).toBeNull()
    expect(screen.queryByText('Не вдалося завантажити список. Оновіть сторінку.')).toBeNull()
    expect(storedListFilters()).toEqual([])
    expect(router?.state.location.search).toEqual({})
  }, 15_000)

  it('отказ сервера списку без фильтра — сообщение, без повторных сбросов (тикет crm-filters/12)', async () => {
    // Маркер есть в любом фильтре: сервер отказывает и пустому.
    const api = rejectingPage(fakeListsApi({ deals: [fakeDealRow()] }), 'and')
    await renderAt('/p/alpi/deals/list', api)
    expect(await screen.findByText('Не вдалося завантажити список. Оновіть сторінку.')).toBeTruthy()
    // Сбросов нет: число запросов не растёт (сброс пересоздавал бы список и запрос снова).
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)))
    const settled = api.rejected
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))
    expect(api.rejected).toBe(settled)
    expect(screen.getByText('Не вдалося завантажити список. Оновіть сторінку.')).toBeTruthy()
  })

  it('фильтр, собранный пользователем, при отказе сервера не сбрасывается (тикет crm-filters/12)', async () => {
    const api = rejectingPage(fakeListsApi({ deals: [fakeDealRow({ title: 'Відкрита' })] }), 'won')
    await renderAt('/p/alpi/deals/list', api)
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    expect(await screen.findByText('Не вдалося завантажити список. Оновіть сторінку.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Незбережений фільтр (1)' })).toBeTruthy()
  })

  it('массовое архивирование всех по фильтру: прогресс и итог, список обновился', async () => {
    const api = fakeListsApi({
      deals: Array.from({ length: 5 }, (_, i) => fakeDealRow({ title: `Угода ${i}` })),
    })
    api.pageSize = 2
    api.bulkStep = 2
    const forgotten = vi.spyOn(QueryClient.prototype, 'removeQueries')
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(2))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 5 за фільтром' }))
    expect(screen.getByText('Вибрано всі за фільтром: 5')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText('Усі записи за фільтром: 5')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))

    expect(await within(dialog).findByRole('progressbar')).toBeTruthy()
    expect(
      await within(dialog).findByText('Готово: оброблено 5, з помилкою 0.', {}, { timeout: 5000 }),
    ).toBeTruthy()
    // Без «закрытых» — только открытые, как видно в списке (тикет crm-pipedrive-look/37).
    expect(api.calls.find((c) => c.method === 'startBulk')?.value).toMatchObject({
      action: 'deals.archive',
      selection: { filter: { and: [{ field: 'status', op: 'eq', value: 'open' }] } },
    })
    expect(api.rows.deals.every((d) => d.archivedAt !== null)).toBe(true)
    // Массовая передача уносит задачи: прежний список задач не показывается (crm-pipedrive-look/85).
    expect(forgotten).toHaveBeenCalledWith({
      queryKey: tasksQueryKey(PROJECT_ALPI.id),
      type: 'inactive',
    })
    forgotten.mockRestore()
    fireEvent.click(
      within(dialog).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement,
    )
    expect(await screen.findByText('Нічого не знайдено. Змініть фільтр.')).toBeTruthy()
  }, 15000)

  it('операция по «всем по фильтру»: после закрытия окна не остаются и отмеченные строки', async () => {
    const api = fakeListsApi({
      deals: Array.from({ length: 5 }, (_, i) => fakeDealRow({ title: `Угода ${i}` })),
    })
    api.pageSize = 2
    api.bulkStep = 0
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(2))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 5 за фільтром' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(await within(dialog).findByText('Виконано 0 з 5')).toBeTruthy()
    fireEvent.click(
      within(dialog).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement,
    )
    await waitFor(() => expect(screen.queryByText('Вибрано всі за фільтром: 5')).toBeNull())
    expect(screen.queryByText('Вибрано: 2')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Масова дія' })).toBeNull()
  }, 15000)

  it('окно закрыли до конца операции: выбор снят, а список обновляется, когда она закончилась', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Одна' })] })
    api.bulkStep = 0
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toEqual(['Одна']))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати «Одна»' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(await within(dialog).findByText('Виконано 0 з 1')).toBeTruthy()
    fireEvent.click(
      within(dialog).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement,
    )
    await waitFor(() => expect(screen.queryByText('Вибрано: 1')).toBeNull())
    expect(await titles()).toEqual(['Одна'])

    api.bulkStep = 1
    expect(
      await screen.findByText('Нічого не знайдено. Змініть фільтр.', {}, { timeout: 5000 }),
    ).toBeTruthy()
  }, 15000)

  it('окно закрыли, пока ответа на запуск нет: выбор снят, список обновляется после операции', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Одна' })] })
    const { startBulk } = api
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    api.startBulk = async (...args) => {
      await answered
      return startBulk(...args)
    }
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toEqual(['Одна']))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати «Одна»' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByText('Вибрано: 1')).toBeNull())

    answer()
    expect(await screen.findByText('Нічого не знайдено. Змініть фільтр.')).toBeTruthy()
  }, 15000)

  it('воронки не прочитались: выигрыш говорит, что обязательные поля неизвестны, и даёт повторить (тикет crm-deals/35)', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Одна' })] })
    const { pipelines } = api
    api.pipelines = () => Promise.reject(new ListsApiError(500, ''))
    await renderAt('/deals/list', api)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Вибрати «Одна»' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Масова дія' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Масова дія' }))
    fireEvent.change(dialog.getByLabelText('Дія'), { target: { value: 'deals.win' } })
    expect((await dialog.findByRole('alert')).textContent).toContain(
      'Не вдалося дізнатися обов’язкові поля',
    )
    api.pipelines = pipelines
    fireEvent.click(dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    await waitFor(() => expect(dialog.queryByRole('alert')).toBeNull())
  }, 15000)

  it('без права «масові операції» нет выбора строк действия, без «експорт» — выгрузки', async () => {
    await renderAt(
      '/deals/list',
      fakeListsApi(
        { deals: [fakeDealRow({ title: 'Одна' })] },
        without(fullPermissions(), ['bulk_operations', 'export']),
      ),
    )
    await waitFor(async () => expect(await titles()).toEqual(['Одна']))
    // Выгрузка — единственный пункт «⋯»: без права нет и самого меню (тикет crm-pipedrive-look/51).
    expect(screen.queryByRole('button', { name: 'Вивантажити CSV' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Інші дії зі списком' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати «Одна»' }))
    expect(await screen.findByText('Вибрано: 1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Масова дія' })).toBeNull()
  })

  it('после завершения массовой операции — «Скасувати дію»: окно отката с предпросмотром (тикет crm-history/07)', async () => {
    const api = fakeListsApi({
      deals: Array.from({ length: 3 }, (_, i) => fakeDealRow({ title: `Угода ${i}` })),
    })
    const history = fakeHistoryApi()
    const started = vi.spyOn(api, 'startBulk')
    await renderAt('/deals/list', api, fakeDealsApi(), history)
    await waitFor(async () => expect(await titles()).toHaveLength(3))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(
      await within(dialog).findByText('Готово: оброблено 3, з помилкою 0.', {}, { timeout: 5000 }),
    ).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати дію' }))
    const undo = await screen.findByRole('dialog', { name: /Архівування угод/ })
    expect(await within(undo).findByText(/^Повернеться записів:/)).toBeTruthy()
    expect(within(undo).getByRole('button', { name: 'Скасувати операцію' })).toBeTruthy()
    const job = await started.mock.results[0]?.value
    expect(history.calls.find((c) => c.method === 'operationOfJob')?.args).toEqual([
      expect.any(String),
      job.id,
    ])
    expect(history.calls.some((c) => c.method === 'preview')).toBe(true)
  }, 15000)

  it('у задачи без операции истории «Скасувати дію» объясняет, что откатывать нечего', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Угода 0' })] })
    const history = fakeHistoryApi()
    history.jobsWithoutOperation = true
    await renderAt('/deals/list', api, fakeDealsApi(), history)
    await waitFor(async () => expect(await titles()).toHaveLength(1))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(
      await within(dialog).findByText('Готово: оброблено 1, з помилкою 0.', {}, { timeout: 5000 }),
    ).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати дію' }))

    const undo = await screen.findByRole('dialog', { name: /Архівування угод/ })
    expect((await within(undo).findByRole('alert')).textContent).toBe(
      'Операція не змінила нічого, що можна повернути.',
    )
    expect(within(undo).queryByRole('button', { name: 'Скасувати операцію' })).toBeNull()
    expect(history.calls.some((c) => c.method === 'preview')).toBe(false)
  }, 15000)

  it.each([
    ['RECORDS_BUSY', 'Дію зупинено: записи саме змінював хтось інший, спробуйте ще раз'],
    ['PROCESSING_FAILED', 'Дію зупинено: збій на сервері, спробуйте ще раз'],
  ])(
    'операция остановлена с %s — причина видна в окне (тикет crm-build/25)',
    async (failure, text) => {
      const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Угода 0' })] })
      const poll = api.bulkJob
      api.bulkJob = async (...args) => ({ ...(await poll(...args)), status: 'failed', failure })
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await titles()).toHaveLength(1))
      fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
      fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
      const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
      expect(await within(dialog).findByText(text, {}, { timeout: 5000 })).toBeTruthy()
    },
    15000,
  )

  it('«Передати» в массовом действии только с правом «передача угод»', async () => {
    await renderAt(
      '/deals/list',
      fakeListsApi(
        { deals: [fakeDealRow({ title: 'Одна' })] },
        without(fullPermissions(), ['transfer_deals']),
      ),
    )
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Вибрати «Одна»' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    const actions = within(within(dialog).getByLabelText('Дія'))
      .getAllByRole('option')
      .map((o) => o.textContent)
    expect(actions).toContain('Архівувати')
    expect(actions).not.toContain('Передати')
  })

  it('выгрузка CSV: текущие фильтр, сортировка и колонки; файл скачивается', async () => {
    const createUrl = vi.fn(() => 'blob:test')
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const api = await renderAt('/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
    await exportFromMenu()
    expect(await screen.findByText('Файл вивантажено.')).toBeTruthy()
    expect(api.calls.find((c) => c.method === 'exportCsv')?.value).toEqual({
      filter: { and: [] },
      sort: 'stageChangedAt:desc',
      columns: ['title', 'stage', 'status', 'amount', 'owner', 'contact', 'createdAt'],
      lang: 'uk',
    })
    expect(createUrl).toHaveBeenCalled()
    expect(click).toHaveBeenCalled()
  })

  it('колонка «Причина програшу»: свободная причина — текстом, без причины — пусто (тикет crm-deals/25)', async () => {
    await renderAt(
      '/deals/list?closed=1',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Текстом', status: 'lost', lostReasonText: 'Переїхав' }),
          fakeDealRow({ title: 'Без причини', status: 'lost' }),
        ],
      }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Причина програшу' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await screen.findByRole('columnheader', { name: /Причина програшу/ })
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent ?? '')
    const index = headers.findIndex((text) => text.includes('Причина програшу'))
    const reasonOf = (title: string) =>
      screen.getByRole('link', { name: title }).closest('tr')?.cells[index]?.textContent
    expect(reasonOf('Текстом')).toBe('Переїхав')
    expect(reasonOf('Без причини')).toBe('')
  })

  it('колонка «Наступна задача»: метка в строке и сортировка с сервера (тикет crm-tasks/07)', async () => {
    const api = await renderAt(
      '/deals/list?closed=1',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Сьогодні', nextTask: { state: 'today', hidden: true } }),
          fakeDealRow({ title: 'Без задач', nextTask: { state: 'none' } }),
          fakeDealRow({ title: 'Виграна', status: 'won', nextTask: null }),
        ],
      }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Наступна задача' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByRole('columnheader', { name: /Наступна задача/ })).toBeTruthy()
    const row = (title: string) =>
      screen.getByRole('link', { name: title }).closest('tr') as HTMLElement
    expect(
      within(row('Сьогодні')).getByRole('button', { name: 'Наступна задача: сьогодні' }),
    ).toBeTruthy()
    expect(
      within(row('Без задач')).getByRole('button', { name: 'Наступна задача: немає задач' }),
    ).toBeTruthy()
    // У выигранной метки нет.
    expect(within(row('Виграна')).queryByRole('button', { name: /Наступна задача/ })).toBeNull()

    // Сортировка — кнопкой в заголовке колонки (а не меткой в строке).
    fireEvent.click(
      within(screen.getByRole('columnheader', { name: /Наступна задача/ })).getByRole('button'),
    )
    await waitFor(() =>
      expect(api.calls.at(-1)).toMatchObject({ method: 'page', value: { sort: 'nextTask:asc' } }),
    )
    // Над таблицей теперь меню «Фільтр» и быстрые условия: в общем прогоне тест дольше 5 с.
  }, 15_000)

  it('фильтр «Наступна задача: прострочена» уходит в запрос и сужает список', async () => {
    const api = await renderAt(
      '/deals/list',
      fakeListsApi({
        deals: [
          fakeDealRow({ title: 'Прострочена', nextTask: { state: 'overdue', hidden: true } }),
          fakeDealRow({ title: 'Майбутня', nextTask: { state: 'future', hidden: true } }),
        ],
      }),
    )
    await waitFor(async () => expect(await titles()).toHaveLength(2))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    const field = within(panel).getByLabelText('Поле') as HTMLSelectElement
    expect(within(field).getByRole('option', { name: 'Наступна задача' })).toBeTruthy()
    fireEvent.change(field, { target: { value: 'nextTask' } })
    const value = within(panel).getByLabelText('Значення') as HTMLSelectElement
    expect(
      within(value)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(expect.arrayContaining(['немає задач', 'майбутня', 'сьогодні', 'прострочена']))
    fireEvent.change(value, { target: { value: 'overdue' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    await waitFor(async () => expect(await titles()).toEqual(['Прострочена']))
    expect(api.calls.at(-1)?.value).toMatchObject({
      filter: { and: [{ field: 'nextTask', op: 'eq', value: 'overdue' }] },
    })
  })

  describe('колонки — за пользователем на сервере (тикет crm-pipedrive-look/14)', () => {
    /** Подписи колонок таблицы по порядку (без колонки выбора строк). */
    async function headers(): Promise<string[]> {
      return within(await table())
        .getAllByRole('columnheader')
        .filter((th) => !th.classList.contains('list-table__check'))
        .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
    }

    const legacyKey = (entity: string) => `alpi.list.columns.${LIST_ME.id}.${entity}`

    it('выбор колонок переживает перезагрузку и новый браузерный контекст того же пользователя', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      await renderAt('/deals/list', api)
      fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
      const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Воронка' }))
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Контакт' }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      expect(await screen.findByRole('columnheader', { name: 'Воронка' })).toBeTruthy()
      expect(screen.queryByRole('columnheader', { name: 'Контакт' })).toBeNull()
      // Выбор ушёл на сервер, браузер его не хранит.
      await waitFor(() => expect(api.savedColumns.deals).toContain('pipeline'))
      expect(api.savedColumns.deals).not.toContain('contact')
      expect(Object.keys(window.localStorage).filter((k) => k.includes('.columns.'))).toEqual([])

      // Новый браузерный контекст: экран заново, хранилище браузера пусто, сервер — тот же.
      cleanup()
      window.localStorage.clear()
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toContain('Воронка'))
      expect(await headers()).not.toContain('Контакт')
    }, 15_000)

    it('колонки с сервера — в сохранённом порядке, у каждого списка свои', async () => {
      const api = fakeListsApi({
        deals: [fakeDealRow()],
        contacts: [fakeContactRow()],
        organizations: [fakeOrganizationRow()],
      })
      api.savedColumns = {
        deals: ['amount', 'title', 'stage'],
        contacts: ['email', 'name'],
        organizations: ['website', 'owner', 'name'],
      }
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Етап']))
      cleanup()
      await renderAt('/contacts', api)
      await waitFor(async () => expect(await headers()).toEqual(['Email', "Ім'я"]))
      cleanup()
      await renderAt('/organizations', api)
      await waitFor(async () => expect(await headers()).toEqual(['Сайт', 'Власник', 'Назва']))
      expect(api.columnSaves).toEqual([])
    }, 20_000)

    it('выбор на экране главнее ответа сервера, пришедшего позже', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.savedColumns = { deals: ['stage', 'title'] }
      // Сервер отвечает старым набором после того, как пользователь уже выбрал колонки.
      let release: () => void = () => {}
      api.columns = () =>
        new Promise((resolve) => {
          release = () => resolve(['stage', 'title'])
        })
      await renderAt('/deals/list', api)
      fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
      const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Воронка' }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      expect(await screen.findByRole('columnheader', { name: 'Воронка' })).toBeTruthy()
      await act(async () => release())
      await waitFor(() => expect(api.savedColumns.deals).toContain('pipeline'))
      expect(await headers()).toContain('Воронка')
      expect(await headers()).not.toEqual(['Етап', 'Назва'])
    })

    it('сервер не ответил колонками — показан старый выбор браузера, но на сервер он не переносится', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.failColumns = new ListsApiError(500, 'INTERNAL')
      // На другом компьютере выбор мог быть уже сделан: перенос без ответа сервера его затёр бы.
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Воронка']))
      expect(await titles()).toHaveLength(1)
      expect(api.columnSaves).toEqual([])
      expect(window.localStorage.getItem(legacyKey('deals'))).not.toBeNull()
    })

    it('старый выбор из браузера переносится на сервер один раз и удаляется из браузера', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      await renderAt('/deals/list', api)
      await waitFor(() =>
        expect(api.columnSaves).toEqual([{ entity: 'deals', columns: ['title', 'pipeline'] }]),
      )
      expect(await headers()).toEqual(['Назва', 'Воронка'])
      expect(window.localStorage.getItem(legacyKey('deals'))).toBeNull()

      // Повторное открытие: переносить нечего, колонки — с сервера.
      cleanup()
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Воронка']))
      expect(api.columnSaves).toHaveLength(1)
    }, 15_000)

    it('на сервере уже есть выбор — старый выбор браузера не переносится, а удаляется', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.savedColumns = { deals: ['amount', 'title'] }
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва']))
      await waitFor(() => expect(window.localStorage.getItem(legacyKey('deals'))).toBeNull())
      expect(api.columnSaves).toEqual([])
    })

    /** Поле сделки для колонок; `extra` — архив, группа и прочее. */
    const dealField = (
      id: string,
      nameUk: string,
      extra: Partial<FieldDefinitionSummary> = {},
    ): FieldDefinitionSummary => ({
      id,
      entity: 'deal',
      groupId: '00000000-0000-4000-9760-000000009999',
      code: `field_${id.slice(-2)}`,
      type: 'text',
      nameUk,
      nameRu: null,
      position: 1,
      pipelines: 'all',
      required: { mode: 'none' },
      isImportant: false,
      isFrequentlyFiltered: false,
      firstValueAt: null,
      convertingTo: null,
      archivedAt: null,
      purgeRequestedAt: null,
      options: [],
      indexState: null,
      indexError: null,
      ...extra,
    })

    /** Обещание, которое тест разрешает сам. */
    function deferred<T>() {
      let resolve: (value: T) => void = () => {}
      const promise = new Promise<T>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }

    /** Записи колонок, на которые сервер отвечает, когда тест разрешит. */
    function heldSaves(api: FakeListsApi) {
      const sent: { columns: string[] | null; answer: () => void }[] = []
      api.saveColumns = (_projectId, entity, columns) => {
        const value = columns === null ? null : [...columns]
        const held = deferred<string[] | null>()
        sent.push({
          columns: value,
          answer: () => {
            if (value === null) delete api.savedColumns[entity]
            else api.savedColumns[entity] = value
            held.resolve(value)
          },
        })
        return held.promise
      }
      return sent
    }

    it('старый выбор с полями в архиве, удалёнными и скрытыми от роли — на сервер без них, когда поля загрузились', async () => {
      const LIVE = '00000000-0000-4000-9760-000000000001'
      const ARCHIVED = '00000000-0000-4000-9760-000000000002'
      const HIDDEN = '00000000-0000-4000-9760-000000000003'
      const DELETED = '00000000-0000-4000-9760-000000000004'
      const HIDDEN_GROUP = '00000000-0000-4000-9760-000000009998'
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.customFields = [
        dealField(LIVE, 'Бал'),
        dealField(ARCHIVED, 'Архівне', { archivedAt: '2026-11-01T00:00:00.000Z' }),
        dealField(HIDDEN, 'Приховане', { groupId: HIDDEN_GROUP }),
      ]
      api.permissions = { ...fullPermissions(), fieldGroups: { [HIDDEN_GROUP]: 'hidden' } }
      window.localStorage.setItem(
        legacyKey('deals'),
        JSON.stringify([
          'title',
          `custom.${ARCHIVED}`,
          `custom.${LIVE}`,
          `custom.${HIDDEN}`,
          `custom.${DELETED}`,
          'pipeline',
        ]),
      )
      // Поля отвечают позже настройки колонок: до них неизвестно, что сервер примет.
      const fieldsGate = deferred<void>()
      const fields = api.fields.bind(api)
      api.fields = async (projectId, entity) => {
        await fieldsGate.promise
        return fields(projectId, entity)
      }
      let columnsRead = false
      const columns = api.columns.bind(api)
      api.columns = async (projectId, entity) => {
        const saved = await columns(projectId, entity)
        columnsRead = true
        return saved
      }
      await renderAt('/deals/list', api)
      await waitFor(() => expect(columnsRead).toBe(true))
      await act(async () => {})
      expect(api.columnSaves).toEqual([])

      await act(async () => fieldsGate.resolve())
      await waitFor(() =>
        expect(api.savedColumns.deals).toEqual(['title', `custom.${LIVE}`, 'pipeline']),
      )
      expect(api.columnSaves).toHaveLength(1)
      expect(window.localStorage.getItem(legacyKey('deals'))).toBeNull()
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Бал', 'Воронка']))

      // Повторное открытие: переносить нечего, на сервер ничего не пишется.
      cleanup()
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Бал', 'Воронка']))
      expect(api.columnSaves).toHaveLength(1)
    }, 20_000)

    it('сервер отказал в переносе (400) — старый выбор удаляется из браузера и больше не отправляется', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.failColumnSaves = new ListsApiError(400, 'INVALID_VIEW_SETTING', { path: 'columns.0' })
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      await renderAt('/deals/list', api)
      await waitFor(() => expect(api.columnSaves).toHaveLength(1))
      await waitFor(() => expect(window.localStorage.getItem(legacyKey('deals'))).toBeNull())

      // Повторное открытие: старого выбора нет — запросов записи нет.
      cleanup()
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toHaveLength(7))
      await act(async () => {})
      expect(api.columnSaves).toHaveLength(1)
    }, 15_000)

    it('запись переноса не дошла (5xx) — старый выбор остаётся и переносится при следующем открытии', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.failColumnSaves = new ListsApiError(503, 'UNAVAILABLE')
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      await renderAt('/deals/list', api)
      await waitFor(() => expect(api.columnSaves).toHaveLength(1))
      await act(async () => {})
      expect(window.localStorage.getItem(legacyKey('deals'))).not.toBeNull()

      cleanup()
      api.failColumnSaves = null
      await renderAt('/deals/list', api)
      await waitFor(() => expect(api.savedColumns.deals).toEqual(['title', 'pipeline']))
      expect(api.columnSaves).toHaveLength(2)
      expect(window.localStorage.getItem(legacyKey('deals'))).toBeNull()
    }, 15_000)

    it('записи колонок идут по одной: вторая ждёт ответа на первую, из ждущих уходит последняя', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      const sent = heldSaves(api)
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toHaveLength(7))
      const toggle = async (name: string) => {
        fireEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
        const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
        fireEvent.click(within(dialog).getByRole('checkbox', { name }))
        fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      }
      await toggle('Воронка')
      await toggle('Контакт')
      await toggle('Воронка')
      await waitFor(async () => expect(await headers()).not.toContain('Контакт'))
      expect(await headers()).not.toContain('Воронка')
      // Ушла только первая запись; вторая ждёт ответа на неё и заменена третьей.
      expect(sent.map((s) => s.columns)).toHaveLength(1)
      expect(sent[0]?.columns).toEqual(expect.arrayContaining(['pipeline', 'contact']))

      await act(async () => sent[0]?.answer())
      await waitFor(() => expect(sent).toHaveLength(2))
      expect(sent[1]?.columns).not.toContain('pipeline')
      expect(sent[1]?.columns).not.toContain('contact')
      await act(async () => sent[1]?.answer())
      await act(async () => {})
      expect(sent).toHaveLength(2)
      expect(api.savedColumns.deals).toEqual(sent[1]?.columns)
    }, 15_000)

    it('выбор во время переноса уходит после него, и ответ переноса не возвращает старый выбор', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      const sent = heldSaves(api)
      window.localStorage.setItem(legacyKey('deals'), JSON.stringify(['title', 'pipeline']))
      let router: ReturnType<typeof createAppRouter> | undefined
      await renderAt('/p/alpi/deals/list', api, undefined, undefined, (r) => {
        router = r
      })
      await waitFor(() => expect(sent).toHaveLength(1))
      expect(sent[0]?.columns).toEqual(['title', 'pipeline'])

      // Пока перенос без ответа, пользователь выбирает колонки: запись ждёт.
      fireEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
      const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Сума' }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Воронка', 'Сума']))
      expect(sent).toHaveLength(1)

      await act(async () => sent[0]?.answer())
      await waitFor(() => expect(sent).toHaveLength(2))
      expect(sent[1]?.columns).toEqual(['title', 'pipeline', 'amount'])
      await act(async () => sent[1]?.answer())
      expect(api.savedColumns.deals).toEqual(['title', 'pipeline', 'amount'])
      expect(await headers()).toEqual(['Назва', 'Воронка', 'Сума'])

      // Уйти и вернуться: сервер ещё не ответил на новое чтение — виден кэш, и в нём выбор
      // пользователя, а не перенесённый старый набор.
      api.columns = () => new Promise(() => {})
      await act(async () => router?.history.push('/p/alpi/contacts'))
      await screen.findByRole('heading', { level: 1, name: /Контакти/ })
      await act(async () => router?.history.push('/p/alpi/deals/list'))
      await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Воронка', 'Сума']))
    }, 20_000)

    it('«Стовпці за замовчуванням» и «Зберегти» — сброс к колонкам по умолчанию и на сервере', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      api.savedColumns = { deals: ['amount', 'title'] }
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва']))
      fireEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
      const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Стовпці за замовчуванням' }))
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(async () => expect(await headers()).toHaveLength(7))
      await waitFor(() => expect(api.columnSaves).toEqual([{ entity: 'deals', columns: null }]))
      expect(api.savedColumns.deals).toBeUndefined()
    })
  })

  describe('панель «Налаштування стовпців» (тикет crm-pipedrive-look/15)', () => {
    async function headers(): Promise<string[]> {
      return within(await table())
        .getAllByRole('columnheader')
        .filter((th) => !th.classList.contains('list-table__check'))
        .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
    }

    /** Подписи видимых колонок панели по порядку. */
    function panelOrder(panel: HTMLElement): string[] {
      return within(within(panel).getByRole('list', { name: /^Видимі/ }))
        .getAllByRole('checkbox')
        .map((box) => (box.closest('label')?.textContent ?? '').trim())
    }

    async function openPanel(): Promise<HTMLElement> {
      fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
      return screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    }

    it('шестерёнка открывает панель; порядок колонок таблицы после «Зберегти» равен порядку в панели и уходит на сервер', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toHaveLength(7))
      // Старой кнопки «Колонки» в строке панели больше нет.
      expect(screen.queryByRole('button', { name: 'Колонки' })).toBeNull()
      const before = await headers()
      const panel = await openPanel()
      expect(panelOrder(panel)).toEqual(before)

      fireEvent.click(
        within(panel).getByRole('button', { name: `Перемістити «${before[2]}» вище` }),
      )
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Воронка' }))
      const last = panelOrder(panel).at(-1) as string
      fireEvent.click(within(panel).getByRole('button', { name: `Перемістити «${last}» вище` }))
      const order = panelOrder(panel)
      expect(order).not.toEqual(before)
      fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Налаштування стовпців' })).toBeNull(),
      )
      await waitFor(async () => expect(await headers()).toEqual(order))
      await waitFor(() => expect(api.columnSaves).toHaveLength(1))
      expect(api.savedColumns.deals).toHaveLength(order.length)
      expect(api.savedColumns.deals?.at(-2)).toBe('pipeline')
    }, 15_000)

    it('«Скасувати» не меняет таблицу и ничего не сохраняет', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow()] })
      await renderAt('/deals/list', api)
      await waitFor(async () => expect(await headers()).toHaveLength(7))
      const before = await headers()
      const panel = await openPanel()
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Воронка' }))
      fireEvent.click(
        within(panel).getByRole('button', { name: `Перемістити «${before[1]}» вище` }),
      )
      fireEvent.click(within(panel).getByRole('button', { name: 'Скасувати' }))
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Налаштування стовпців' })).toBeNull(),
      )
      expect(await headers()).toEqual(before)
      expect(api.columnSaves).toEqual([])
    })

    it('панель на экране списка — без нарушений axe; невидимые — во вкладках «Угода», «Контакт», «Організація»', async () => {
      await renderAt('/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
      const panel = await openPanel()
      // Колонки полей контакта и организации (тикет crm-pipedrive-look/16) — своими вкладками.
      expect(
        within(within(panel).getByRole('tablist'))
          .getAllByRole('tab')
          .map((tab) => tab.textContent),
      ).toEqual(['Угода', 'Контакт', 'Організація'])
      expect(await axeViolations(panel)).toEqual([])
    })
  })

  describe('колонки полей контакта и организации (тикет crm-pipedrive-look/16)', () => {
    const ORG_FIELD = '00000000-0000-4000-9770-000000000001'
    const CONTACT_FIELD = '00000000-0000-4000-9770-000000000002'

    /** Своё поле контакта или организации: вкладка «Контакт» / «Організація» панели. */
    const relatedField = (
      id: string,
      entity: 'contact' | 'organization',
      code: string,
      nameUk: string,
    ): FieldDefinitionSummary => ({
      id,
      entity,
      groupId: '00000000-0000-4000-9770-000000009999',
      code,
      type: 'text',
      nameUk,
      nameRu: null,
      position: 1,
      pipelines: 'all',
      required: { mode: 'none' },
      isImportant: false,
      isFrequentlyFiltered: false,
      firstValueAt: null,
      convertingTo: null,
      archivedAt: null,
      purgeRequestedAt: null,
      options: [],
      indexState: null,
      indexError: null,
    })

    async function openPanel(): Promise<HTMLElement> {
      fireEvent.click(await screen.findByRole('button', { name: 'Налаштування стовпців' }))
      return screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    }

    /** Отметить колонку `name` во вкладке `tab` «Невидимі» и сохранить. */
    async function addColumn(tab: string, name: string) {
      const panel = await openPanel()
      fireEvent.click(within(panel).getByRole('tab', { name: tab }))
      const list = await within(panel).findByRole('list', { name: `Невидимі: ${tab}` })
      fireEvent.click(within(list).getByRole('checkbox', { name }))
      fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: 'Налаштування стовпців' })).toBeNull(),
      )
    }

    /** Колонки контакта и организации, которые просил последний запрос страницы. */
    const requestedColumns = (api: FakeListsApi) =>
      (
        api.calls.filter((call) => call.method === 'page').at(-1)?.value as
          | { columns?: readonly string[] }
          | undefined
      )?.columns ?? []

    it('«Телефон (Контакт)» из вкладки «Контакт» — колонка со ссылкой tel:, сервер получает колонку в запросе', async () => {
      const api = fakeListsApi({
        deals: [
          fakeDealRow({
            title: 'Угода з телефоном',
            contactPhone: '+380671112233',
            contactEmail: 'olena@example.com',
          }),
        ],
      })
      await renderAt('/deals/list', api)
      await table()
      // Пока колонки нет, её значения не просят.
      expect(requestedColumns(api)).toEqual([])
      expect(screen.queryByRole('link', { name: '+380 67 111 2233' })).toBeNull()

      await addColumn('Контакт', 'Телефон (Контакт)')

      const header = await screen.findByRole('columnheader', { name: 'Телефон (Контакт)' })
      // Перед названием — значок человека, он не входит в доступное имя.
      expect(header.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      // Сортировки по колонке контакта нет.
      expect(header.getAttribute('aria-sort')).toBeNull()
      const link = await within(await table()).findByRole('link', { name: '+380 67 111 2233' })
      expect(link.getAttribute('href')).toBe('tel:+380671112233')
      expect(requestedColumns(api)).toEqual(['contact.phone'])
      await waitFor(() => expect(api.savedColumns.deals).toContain('contact.phone'))
      // Email не запрошен — его в выдаче нет.
      expect(screen.queryByText('olena@example.com')).toBeNull()
    }, 15_000)

    it('своё поле организации из вкладки «Організація» — значение в ячейке; email контакта — ссылка mailto:', async () => {
      const api = fakeListsApi({
        deals: [
          fakeDealRow({
            title: 'Угода з організацією',
            contactEmail: 'olena@example.com',
            organizationCustom: { galuz: 'Освіта' },
            contactCustom: { misto: 'Київ' },
          }),
        ],
      })
      api.customFields = [
        relatedField(ORG_FIELD, 'organization', 'galuz', 'Галузь'),
        relatedField(CONTACT_FIELD, 'contact', 'misto', 'Місто'),
      ]
      api.savedColumns.deals = ['title', 'contact.email']
      await renderAt('/deals/list', api)
      const mail = await within(await table()).findByRole('link', { name: 'olena@example.com' })
      expect(mail.getAttribute('href')).toBe('mailto:olena@example.com')

      await addColumn('Організація', 'Галузь (Організація)')

      const header = await screen.findByRole('columnheader', { name: 'Галузь (Організація)' })
      expect(header.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      await waitFor(async () =>
        expect(
          within(await table())
            .getAllByRole('cell')
            .map((cell) => cell.textContent),
        ).toContain('Освіта'),
      )
      expect(requestedColumns(api)).toEqual(['contact.email', `organization.custom.${ORG_FIELD}`])
      await waitFor(() =>
        expect(api.savedColumns.deals).toEqual([
          'title',
          'contact.email',
          `organization.custom.${ORG_FIELD}`,
        ]),
      )
      // Поле контакта не выбрано — его значения в таблице нет.
      expect(screen.queryByText('Київ')).toBeNull()
    }, 15_000)

    it('«Вивантажити CSV» передаёт все колонки экрана, и контакта с организацией тоже (тикет crm-filters/43)', async () => {
      const api = fakeListsApi({ deals: [fakeDealRow({ contactPhone: '+380671112233' })] })
      api.customFields = [relatedField(ORG_FIELD, 'organization', 'galuz', 'Галузь')]
      api.savedColumns.deals = [
        'title',
        'contact.phone',
        'amount',
        `organization.custom.${ORG_FIELD}`,
      ]
      await renderAt('/deals/list', api)
      await within(await table()).findByRole('link', { name: '+380 67 111 2233' })
      await exportFromMenu()
      await waitFor(() => expect(api.calls.some((c) => c.method === 'exportCsv')).toBe(true))
      expect(api.calls.find((c) => c.method === 'exportCsv')?.value).toMatchObject({
        columns: ['title', 'contact.phone', 'amount', `organization.custom.${ORG_FIELD}`],
      })
    })

    it('дата закрытия, время обновления, товары и последняя заявка (тикет crm-filters/43)', async () => {
      const api = fakeListsApi({
        deals: [
          fakeDealRow({
            title: 'Угода з товарами',
            expectedCloseDate: '2026-12-31',
            updatedAt: '2026-12-05T10:00:00.000Z',
            productSummary: { names: ['Курс А', 'Курс Б'], lines: 3 },
            lastRegistration: { webinar: 'Зимовий вебінар', utmTerm: null },
          }),
          fakeDealRow({
            title: 'Порожня угода',
            productSummary: { names: [], lines: 0 },
            lastRegistration: null,
          }),
        ],
      })
      api.savedColumns.deals = ['title', 'expectedCloseDate', 'updatedAt']
      await renderAt('/deals/list', api)
      expect(await within(await table()).findByText('31.12.2026')).toBeTruthy()
      expect(within(await table()).getByText('05.12.2026')).toBeTruthy()
      // Товары и заявка — лишний запрос к базе: пока колонок нет, их не просят.
      expect(requestedColumns(api)).toEqual([])

      await addColumn('Угода', 'Товари')
      await addColumn('Угода', 'Вебінар (остання реєстрація)')
      await addColumn('Угода', 'UTM term (остання реєстрація)')

      const products = await within(await table()).findByText('Курс А, Курс Б (3)')
      expect(products.getAttribute('title')).toBe('Курс А, Курс Б (3)')
      expect(await within(await table()).findByText('Зимовий вебінар')).toBeTruthy()
      expect(requestedColumns(api)).toEqual([
        'products',
        'registration.webinar',
        'registration.utmTerm',
      ])
      for (const name of ['Товари', 'Вебінар (остання реєстрація)']) {
        const header = screen.getByRole('columnheader', { name })
        expect(header.getAttribute('aria-sort')).toBeNull()
      }
      const empty = within(await table()).getByRole('row', { name: /Порожня угода/ })
      expect(
        within(empty)
          .getAllByRole('cell')
          .slice(-3)
          .map((cell) => cell.textContent),
      ).toEqual(['', '', ''])
    }, 15_000)

    /**
     * Сделки с сохранёнными колонками телефона и своего поля контакта; `fail` — отказ на запрос
     * полей сущности (как сервер с 500 или обрыв сети).
     */
    async function renderWithFailingFields(fail: Partial<Record<string, Error>>) {
      const api = fakeListsApi({
        deals: [
          fakeDealRow({
            title: 'Угода з контактом',
            contactPhone: '+380671112233',
            contactCustom: { misto: 'Київ' },
          }),
        ],
      })
      api.customFields = [relatedField(CONTACT_FIELD, 'contact', 'misto', 'Місто')]
      api.savedColumns.deals = ['title', 'contact.phone', `contact.custom.${CONTACT_FIELD}`]
      const fields = api.fields.bind(api)
      api.fields = async (projectId, entity) => {
        const error = fail[entity]
        if (error) throw error
        return fields(projectId, entity)
      }
      await renderAt('/deals/list', api)
      return api
    }

    it('поля сделки не загрузились (500) — таблица есть, колонки контакта со значениями', async () => {
      const api = await renderWithFailingFields({ deal: new ListsApiError(500, '') })
      const list = await table()
      expect(await within(list).findByRole('link', { name: '+380 67 111 2233' })).toBeTruthy()
      expect(await within(list).findByText('Київ')).toBeTruthy()
      expect(requestedColumns(api)).toEqual(['contact.phone', `contact.custom.${CONTACT_FIELD}`])
    }, 15_000)

    it('поля контакта не загрузились (обрыв сети) — таблица есть, без колонки своего поля контакта', async () => {
      const api = await renderWithFailingFields({
        contact: new TypeError('Failed to fetch'),
        organization: new ListsApiError(500, ''),
      })
      const list = await table()
      expect(await within(list).findByRole('link', { name: '+380 67 111 2233' })).toBeTruthy()
      expect(screen.getByRole('columnheader', { name: 'Телефон (Контакт)' })).toBeTruthy()
      expect(screen.queryByRole('columnheader', { name: 'Місто (Контакт)' })).toBeNull()
      expect(requestedColumns(api)).toEqual(['contact.phone'])
    }, 15_000)

    it('таблица и панель с колонками контакта и организации — без нарушений axe', async () => {
      const api = fakeListsApi({
        deals: [
          fakeDealRow({
            contactPhone: '+380671112233',
            contactEmail: 'olena@example.com',
            organizationAddress: 'Київ, вул. Вигадана, 1',
            organizationWebsite: 'https://vyhadka.example',
            organizationCustom: { galuz: 'Освіта' },
          }),
        ],
      })
      api.customFields = [relatedField(ORG_FIELD, 'organization', 'galuz', 'Галузь')]
      api.savedColumns.deals = [
        'title',
        'contact.phone',
        'contact.email',
        'organization.address',
        'organization.website',
        `organization.custom.${ORG_FIELD}`,
      ]
      await renderAt('/deals/list', api)
      await within(await table()).findByText('Освіта')
      for (const name of [
        'Телефон (Контакт)',
        'Email (Контакт)',
        'Адреса (Організація)',
        'Сайт (Організація)',
      ]) {
        expect(screen.getByRole('columnheader', { name })).toBeTruthy()
      }
      expect(within(await table()).getByText('Київ, вул. Вигадана, 1')).toBeTruthy()
      expect(await axeViolations(await table())).toEqual([])
      const panel = await openPanel()
      fireEvent.click(within(panel).getByRole('tab', { name: 'Організація' }))
      expect(await axeViolations(panel)).toEqual([])
    }, 15_000)
  })

  it('сохранение из редактора: без права «спільні фільтри» — только «Особистий»; фильтр в «Фільтри» меню', async () => {
    const api = await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi({ deals: [fakeDealRow()] }, without(fullPermissions(), ['shared_filters'])),
    )
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    // Название и видимость — прямо в окне; «Зберегти» окна сохраняет.
    const options = within(within(panel).getByLabelText('Видимість'))
      .getAllByRole('option')
      .map((o) => o.textContent)
    expect(options).toEqual(['Особистий'])
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), { target: { value: 'Мої' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByRole('button', { name: 'Фільтр: Мої' })).toBeTruthy()
    expect(api.menu.saved.map((f) => [f.name, f.visibility])).toEqual([['Мої', 'personal']])
  })

  it('с правом «спільні фільтри» и охватом «усі» — команда и проект', async () => {
    await renderAt('/p/alpi/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'won' } })
    const options = within(within(panel).getByLabelText('Видимість'))
      .getAllByRole('option')
      .map((o) => o.textContent)
    expect(options).toEqual(['Особистий', 'Команда', 'Загальний фільтр'])
  })
})

describe('«+ Угода» на панели списка (тикет crm-pipedrive-look/12)', () => {
  const SECOND = '00000000-0000-4000-9400-000000000002'
  const SECOND_STAGE = '00000000-0000-4000-9400-000000000021'

  /** Подставной API списков с двумя воронками: ALPI (первая, по умолчанию) и «Друга воронка». */
  function withTwoPipelines(api: FakeListsApi): FakeListsApi {
    const pipelines = api.pipelines
    api.pipelines = async (projectId) => {
      const [first] = await pipelines(projectId)
      if (!first) throw new Error('у подставного API нет воронки')
      const stage = { id: SECOND_STAGE, pipelineId: SECOND, name: 'Перший етап', position: 1 }
      return [first, { ...first, id: SECOND, name: 'Друга воронка', position: 2, stages: [stage] }]
    }
    return api
  }

  /** Подставной API сделок, у которого созданная сделка попадает и в выдачу списка. */
  function dealsFeedingList(lists: FakeListsApi) {
    const deals = fakeDealsApi()
    const create = deals.create
    deals.create = async (projectId, input, key) => {
      const created = await create(projectId, input, key)
      lists.rows.deals.unshift(
        fakeDealRow({
          id: created.id,
          title: input.title,
          pipelineId: input.pipelineId,
          stageId: input.stageId,
        }),
      )
      return created
    }
    return deals
  }

  function withoutDealCreate(permissions: RolePermissions): RolePermissions {
    return {
      ...permissions,
      actions: {
        ...permissions.actions,
        deals: permissions.actions.deals.filter((action) => action !== 'create'),
      },
    }
  }

  async function openNewDeal(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole('button', { name: '+ Угода' }))
    return screen.findByRole('form', { name: 'Нова угода' })
  }

  it('открывает «Нова угода» с воронкой списка; созданная угода — в списке и сообщение со ссылкой', async () => {
    const lists = withTwoPipelines(fakeListsApi({ deals: [] }))
    const deals = dealsFeedingList(lists)
    await renderAt(`/p/alpi/deals/list?pipeline=${SECOND}`, lists, deals)
    await table()
    const form = await openNewDeal()
    await waitFor(() =>
      expect(
        (within(form).getByRole('combobox', { name: 'Воронка' }) as HTMLSelectElement).value,
      ).toBe(SECOND),
    )
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    const sent = deals.calls.find((c) => c.action === 'create')?.value as {
      pipelineId: string
      title: string
    }
    expect(sent.pipelineId).toBe(SECOND)
    const created = deals.deals[0]
    if (!created) throw new Error('угода не створена')
    await waitFor(async () => expect(await titles()).toContain(sent.title))
    const message = await screen.findByText(/Угоду створено/)
    const link = within(message).getByRole('link', { name: sent.title })
    expect(link.getAttribute('href')).toBe(`/p/alpi/deals/${created.id}`)
  })

  it('без выбранной воронки — воронка по умолчанию (первая действующая)', async () => {
    await renderAt('/p/alpi/deals/list', withTwoPipelines(fakeListsApi({ deals: [] })))
    await table()
    const form = await openNewDeal()
    await waitFor(() =>
      expect(
        (within(form).getByRole('combobox', { name: 'Воронка' }) as HTMLSelectElement).value,
      ).toBe(LIST_PIPELINE),
    )
  })

  it('без права «угоди: створювати» кнопки нет, переключатель видов остаётся', async () => {
    await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi({ deals: [fakeDealRow()] }, withoutDealCreate(fullPermissions())),
    )
    await table()
    expect(await screen.findByRole('navigation', { name: 'Вид угод' })).toBeTruthy()
    // Права пришли (меню «⋯» с выгрузкой CSV показывается по ним же), а кнопки «+ Угода» нет.
    await moreMenu()
    expect(screen.queryByRole('button', { name: '+ Угода' })).toBeNull()
  })

  it('панель с переключателем и кнопкой, окно — без нарушений axe', async () => {
    await renderAt('/p/alpi/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
    const button = await screen.findByRole('button', { name: '+ Угода' })
    const toolbar = panelOf(button)
    expect(
      within(toolbar as HTMLElement).getByRole('navigation', { name: 'Вид угод' }),
    ).toBeTruthy()
    expect(await axeViolations(toolbar)).toEqual([])
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода' })
    expect(await axeViolations(dialog)).toEqual([])
  })
})

describe('панель списка сделок на общем компоненте (тикет crm-pipedrive-look/51)', () => {
  it('две строки, как в Pipedrive §2.4: виды, «+ Угода» | счётчик, воронка, фильтр, «⋯»; «Додати умову» | закрытые', async () => {
    await renderAt('/p/alpi/deals/list', fakeListsApi({ deals: [fakeDealRow()] }))
    await table()
    const create = await screen.findByRole('button', { name: '+ Угода' })
    const { rows, slot } = toolbarOf(create)
    expect(rows).toHaveLength(2)
    const [first, second] = rows

    // Слева: виды, заголовок (его убирает тикет 63) и «+ Угода».
    const start = slot(first, 'start')
    expectInOrder(
      within(start).getByRole('navigation', { name: 'Вид угод' }),
      within(start).getByRole('heading', { level: 1, name: 'Угоди — список' }),
      create,
    )
    // Зелёная кнопка создания панели (тикет 50), а не главная лавандовая кнопка.
    expect(create.classList).toContain('page-toolbar__create')
    expect(create.classList).not.toContain('ui-button--primary')

    const end = slot(first, 'end')
    const count = await within(end).findByText('1 угода')
    const pipeline = within(end).getByRole('combobox', { name: 'Воронка' })
    const filter = within(end).getByRole('button', { name: /^Фільтр: / })
    const more = within(end).getByRole('button', { name: 'Інші дії зі списком' })
    expectInOrder(count, pipeline, filter, more)
    // Ширина выбора воронки — правилом lists.css по этому классу (lists-css.test.ts).
    expect(pipeline.classList).toContain('list-toolbar__pipeline')

    // Вторая строка: «Додати умову» слева, «Показати закриті угоди» — справа (слот aside).
    if (!second) throw new Error('нет второй строки панели')
    expectConditionsRow(
      second,
      within(second).getByRole('button', { name: 'Показати закриті угоди' }),
    )
    expect(within(second).getByRole('button', { name: 'Додати умову' })).toBeTruthy()
    // «Вивантажити CSV» — только пункт «⋯»; ссылки «Воронка продаж» на панели нет.
    expect(screen.queryByRole('button', { name: 'Вивантажити CSV' })).toBeNull()
    expect(screen.queryByRole('link', { name: /Воронка продаж/ })).toBeNull()
    fireEvent.click(more)
    expect(await screen.findByRole('menuitem', { name: 'Вивантажити CSV' })).toBeTruthy()
  })

  it('без права «угоди: створювати» первая строка — виды и заголовок, счётчик остаётся в ней', async () => {
    await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi(
        { deals: [fakeDealRow()] },
        {
          ...fullPermissions(),
          actions: {
            ...fullPermissions().actions,
            deals: fullPermissions().actions.deals.filter((action) => action !== 'create'),
          },
        },
      ),
    )
    await table()
    const views = await screen.findByRole('navigation', { name: 'Вид угод' })
    const { rows, slot } = toolbarOf(views)
    expect(rows).toHaveLength(2)
    const start = slot(rows[0], 'start')
    expectInOrder(views, within(start).getByRole('heading', { level: 1, name: 'Угоди — список' }))
    expect(within(start).queryByRole('button', { name: '+ Угода' })).toBeNull()
    expect(await within(slot(rows[0], 'end')).findByText('1 угода')).toBeTruthy()
  })
})

describe('закрытые сделки в списке (тикет crm-pipedrive-look/37)', () => {
  const rows = () => [
    fakeDealRow({ title: 'Відкрита', amount: 100 }),
    fakeDealRow({ title: 'Виграна', status: 'won', amount: 200 }),
    fakeDealRow({ title: 'Програна', status: 'lost', amount: 300 }),
  ]
  const totals = () => screen.findByRole('status', { name: 'Підсумок за фільтром' })
  const lastPage = (api: FakeListsApi) =>
    api.calls.filter((c) => c.method === 'page').at(-1)?.value as Record<string, unknown>

  it('по умолчанию только открытые; «Показати закриті угоди» добавляет выигранные и проигранные, «Сховати» прячет; счётчик и итог — по строкам выдачи', async () => {
    let router: ReturnType<typeof createAppRouter> | undefined
    const api = await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi({ deals: rows() }),
      undefined,
      undefined,
      (r) => {
        router = r
      },
    )
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    expect(screen.getByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    await waitFor(async () => expect((await totals()).textContent).toMatch(/1 угода/))
    expect(lastPage(api)).not.toHaveProperty('closed')

    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await waitFor(async () => expect(await titles()).toHaveLength(3))
    expect(lastPage(api)).toMatchObject({ closed: true })
    expect(await screen.findByText('3 угоди', { selector: '.list-count' })).toBeTruthy()
    await waitFor(async () => expect((await totals()).textContent).toMatch(/3 угоди/))
    await waitFor(() => expect(router?.state.location.search).toMatchObject({ closed: '1' }))
    expect(window.localStorage.getItem(storedListFilters()[0] ?? '')).toContain('"closed":"1"')

    fireEvent.click(screen.getByRole('button', { name: 'Сховати закриті угоди' }))
    await waitFor(async () => expect(await titles()).toEqual(['Відкрита']))
    expect(await screen.findByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    await waitFor(() => expect(router?.state.location.search).not.toHaveProperty('closed'))
    expect(screen.getByRole('button', { name: 'Показати закриті угоди' })).toBeTruthy()
  }, 20_000)

  it('условие «Статус = Програно» показывает проигранные без ссылки: условие главнее', async () => {
    const lost = { and: [{ field: 'status', op: 'eq', value: 'lost' }] }
    await renderAt(
      `/p/alpi/deals/list?filter=${encodeURIComponent(JSON.stringify(lost))}`,
      fakeListsApi({ deals: rows() }),
    )
    await waitFor(async () => expect(await titles()).toEqual(['Програна']))
    expect(screen.getByText('1 угода', { selector: '.list-count' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Показати закриті угоди' })).toBeTruthy()
  })

  it('выбор из адреса `closed=1` и из памяти браузера; вид «Воронка» переносит его', async () => {
    await renderAt('/p/alpi/deals/list?closed=1', fakeListsApi({ deals: rows() }))
    await waitFor(async () => expect(await titles()).toHaveLength(3))
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    const link = await screen.findByRole('link', { name: 'Воронка' })
    expect(new URL(link.getAttribute('href') ?? '', 'http://x').searchParams.get('closed')).toBe(
      '1',
    )
    cleanup()

    // Адрес без параметров — последний выбор из памяти браузера.
    let router: ReturnType<typeof createAppRouter> | undefined
    await renderAt(
      '/p/alpi/deals/list',
      fakeListsApi({ deals: rows() }),
      undefined,
      undefined,
      (r) => {
        router = r
      },
    )
    await waitFor(async () => expect(await titles()).toHaveLength(3))
    await waitFor(() => expect(router?.state.location.search).toMatchObject({ closed: '1' }))
  }, 15_000)

  it('«Масова дія → усі за фільтром» без закрытых берёт только открытые, как видно в списке', async () => {
    const api = fakeListsApi({
      deals: [...rows(), fakeDealRow({ title: 'Ще відкрита' })],
    })
    api.pageSize = 1
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(1))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 2 за фільтром' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText('Усі записи за фільтром: 2')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(
      await within(dialog).findByText('Готово: оброблено 2, з помилкою 0.', {}, { timeout: 5000 }),
    ).toBeTruthy()
    expect(api.calls.find((c) => c.method === 'startBulk')?.value).toMatchObject({
      selection: { filter: { and: [{ field: 'status', op: 'eq', value: 'open' }] } },
    })
    expect(api.rows.deals.filter((d) => d.archivedAt !== null).map((d) => d.title)).toEqual([
      'Відкрита',
      'Ще відкрита',
    ])
  }, 15_000)

  it('«Масова дія → усі за фільтром» с отбором по телефону отдаёт серверу само условие (тикет crm-filters/43)', async () => {
    const api = fakeListsApi({
      deals: ['Одна', 'Друга', 'Третя'].map((title, i) =>
        fakeDealRow({ title, contactPhone: i === 2 ? '+380500004404' : `+38067000110${i}` }),
      ),
    })
    api.pageSize = 1
    const phone = { field: 'contact.phone', op: 'contains', value: '38067' }
    await renderAt(
      `/p/alpi/deals/list?closed=1&filter=${encodeURIComponent(JSON.stringify({ and: [phone] }))}`,
      api,
    )
    await waitFor(async () => expect(await titles()).toHaveLength(1))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 2 за фільтром' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    expect(within(dialog).getByText('Усі записи за фільтром: 2')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    await waitFor(() => expect(api.calls.some((c) => c.method === 'startBulk')).toBe(true))
    // Не перечень id: кого коснётся действие, решает сервер по охвату того, кто его запустил.
    expect(api.calls.find((c) => c.method === 'startBulk')?.value).toMatchObject({
      selection: { filter: { and: [phone] } },
    })
  }, 15_000)

  it('«Масова дія → усі за фільтром» с закрытыми берёт все статусы', async () => {
    const api = fakeListsApi({ deals: rows() })
    api.pageSize = 1
    await renderAt('/deals/list?closed=1', api)
    await waitFor(async () => expect(await titles()).toHaveLength(1))

    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Вибрати всі 3 за фільтром' }))
    fireEvent.click(screen.getByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect(
      await within(dialog).findByText('Готово: оброблено 3, з помилкою 0.', {}, { timeout: 5000 }),
    ).toBeTruthy()
    expect(api.calls.find((c) => c.method === 'startBulk')?.value).toMatchObject({
      selection: { filter: { and: [] } },
    })
  }, 15_000)

  // Тикет crm-pipedrive-look/48: предпросмотр считает то же, что покажет список.
  it('«Попередній перегляд» редактора считает по «закрытым» так же, как список', async () => {
    const api = fakeListsApi({ deals: rows() })
    await renderAt('/deals/list?closed=1', api)
    await waitFor(async () => expect(await titles()).toHaveLength(3))

    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'currency' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'EUR' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Попередній перегляд' }))
    const region = await within(panel).findByRole('region', { name: 'Попередній перегляд' })
    expect(within(region).getByText('3 угоди')).toBeTruthy()
    const preview = api.calls.filter((c) => c.method === 'page').at(-1)?.value
    expect(preview).toMatchObject({ limit: 10, closed: true })
  }, 15_000)

  it('клиент API: без закрытых — без `status` (сервер отдаёт открытые), с закрытыми — `status=any`', async () => {
    const fetchImpl = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ count: 0, approximate: false }), { status: 200 }),
    )
    const filter = { and: [] }
    const api = createListsApi(fetchImpl)
    await api.count('project-1', 'deals', { filter })
    await api.count('project-1', 'deals', { filter, closed: true })
    await api.count('project-1', 'contacts', { filter })
    const [open, all, contacts] = fetchImpl.mock.calls.map(([input]) =>
      Object.fromEntries(new URL(String(input), 'http://localhost').searchParams),
    )
    expect(open).toEqual({ archived: 'any', filter: JSON.stringify(filter) })
    expect(all).toEqual({ status: 'any', archived: 'any', filter: JSON.stringify(filter) })
    expect(contacts).toEqual({ filter: JSON.stringify(filter) })
  })
})

describe('канбан и фильтр', () => {
  it('фильтр канбана уходит в выдачу колонок той же формы', async () => {
    const deals = fakeDealsApi([
      fakeDeal({ title: 'Ірина — вебінар', amount: 100 }),
      fakeDeal({ title: 'Марко — курс', amount: 900 }),
    ])
    await renderAt('/deals', fakeListsApi(), deals)
    await screen.findByRole('article', { name: 'Марко — курс' })
    // Канбан — с тем же меню «Фільтр», что у списка (тикет crm-filters/19).
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'amount' } })
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'gt' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: '500' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Ірина — вебінар' })).toBeNull(),
    )
    expect(await screen.findByRole('article', { name: 'Марко — курс' })).toBeTruthy()
    expect(deals.calls.find((c) => c.action === 'stagePage')?.value).toEqual({
      and: [{ field: 'amount', op: 'gt', value: 500 }],
    })
    const link = screen.getByRole('link', { name: 'Список' })
    const href = new URL(link.getAttribute('href') ?? '', 'http://x')
    expect(href.pathname).toBe('/p/alpi/deals/list')
    expect(JSON.parse(href.searchParams.get('filter') ?? '{}')).toEqual({
      and: [{ field: 'amount', op: 'gt', value: 500 }],
    })
  })
})

describe('история этапов в редакторе фильтра (crm-filters/15)', () => {
  it('«увійшов на етап» и «етап — був» редактор предлагает (с тикета crm-filters/07)', async () => {
    await renderAt('/deals/list', fakeListsApi())
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    const values = (label: string) =>
      Array.from(
        (within(panel).getByLabelText(label) as HTMLSelectElement).options,
        (option) => option.value,
      )
    expect(values('Поле')).toContain('stage')
    expect(values('Поле')).toContain('stageChangedAt')
    expect(values('Поле')).toContain('stageEntered')
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'stage' } })
    expect(values('Умова')).toEqual(['eq', 'neq', 'in', 'not_in', 'first_in_pipeline', 'was'])
  })
})

describe('списки контактов и организаций', () => {
  it('контакты: строки со ссылкой на карточку, сортировка по имени', async () => {
    const api = await renderAt(
      '/contacts',
      fakeListsApi({
        contacts: [
          fakeContactRow({ firstName: 'Богдан', lastName: null }),
          fakeContactRow({ firstName: 'Анна', lastName: 'Коваль' }),
        ],
      }),
    )
    expect(await screen.findByRole('heading', { name: 'Контакти' })).toBeTruthy()
    expect(await screen.findByRole('link', { name: 'Анна Коваль' })).toBeTruthy()
    // Заголовок колонки; карандаши ячеек «Змінити «Ім'я»» (тикет crm-pipedrive-look/18) — не он.
    fireEvent.click(screen.getByRole('button', { name: /^Ім'я/ }))
    await waitFor(() =>
      expect(api.calls.at(-1)).toMatchObject({ entity: 'contacts', value: { sort: 'name:asc' } }),
    )
    expect(screen.queryByRole('checkbox', { name: /Вибрати/ })).toBeNull()
  })

  it('организации: отдельный пункт меню и список', async () => {
    await renderAt('/organizations', fakeListsApi({ organizations: [fakeOrganizationRow()] }))
    expect(await screen.findByRole('heading', { name: 'Організації' })).toBeTruthy()
    expect(await screen.findByRole('link', { name: 'ТОВ Вигадка' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Організації' })).toBeTruthy()
  })
})

describe('корзина', () => {
  const trashed = {
    type: 'deal' as const,
    id: '00000000-0000-4000-9b00-000000000001',
    title: 'Ірина — вебінар',
    deletedAt: '2026-11-20T10:00:00.000Z',
    deletedByName: 'Власник',
    purgeAt: '2026-12-20T10:00:00.000Z',
    record: null,
  }
  const dealId = '00000000-0000-4000-9b00-0000000000d1'
  const contactId = '00000000-0000-4000-9b00-0000000000c1'
  const trashedNote: TrashItem = {
    type: 'note',
    id: '00000000-0000-4000-9b00-000000000002',
    title: 'Передзвонити після 18:00',
    deletedAt: '2026-11-21T10:00:00.000Z',
    deletedByName: 'Власник',
    purgeAt: '2026-12-21T10:00:00.000Z',
    record: { type: 'deal', id: dealId },
  }
  const trashedFile: TrashItem = {
    type: 'file',
    id: '00000000-0000-4000-9b00-000000000003',
    title: 'договір.pdf',
    deletedAt: '2026-11-22T10:00:00.000Z',
    deletedByName: null,
    purgeAt: '2026-12-22T10:00:00.000Z',
    record: { type: 'contact', id: contactId },
  }

  it('восстановление сделки, чей контакт в корзине: понятная подсказка, запись на месте', async () => {
    const api = fakeListsApi()
    api.trashItems = [trashed]
    api.failNext = new ListsApiError(409, 'CONTACT_IN_TRASH')
    await renderAt('/settings/trash', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Відновити' }))
    expect(await screen.findByText(/основний контакт угоди в кошику/)).toBeTruthy()
    expect(screen.getByText('Ірина — вебінар')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Відновити' }))
    expect(await screen.findByText('«Ірина — вебінар» відновлено.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('cell', { name: 'Ірина — вебінар' })).toBeNull())
  })

  describe('контакт (тикет crm-deals/21)', () => {
    const trashedContact: TrashItem = {
      ...trashed,
      type: 'contact',
      id: contactId,
      title: 'Ірина Вигадана',
      registrations: 4,
    }
    async function openContacts(api: FakeListsApi) {
      api.trashItems = [trashedContact]
      await renderAt('/settings/trash', api)
      fireEvent.click(await screen.findByRole('tab', { name: 'Контакти' }))
    }

    it('восстановлен: видно, скольким сделкам он вернулся; ни одной — об этом ни слова', async () => {
      const api = fakeListsApi()
      api.returnedDeals = { [contactId]: 2 }
      await openContacts(api)
      fireEvent.click(await screen.findByRole('button', { name: 'Відновити' }))
      expect((await screen.findByRole('status')).textContent).toBe(
        '«Ірина Вигадана» відновлено. Угод, яким повернувся контакт: 2.',
      )
      cleanup()

      await openContacts(fakeListsApi())
      fireEvent.click(await screen.findByRole('button', { name: 'Відновити' }))
      expect((await screen.findByRole('status')).textContent).toBe('«Ірина Вигадана» відновлено.')
    })

    it('окончательное удаление: сказано про заявки с числом и что сделки остаются', async () => {
      await openContacts(fakeListsApi())
      fireEvent.click(await screen.findByRole('button', { name: 'Видалити остаточно' }))
      const dialog = await screen.findByRole('dialog', { name: 'Видалити остаточно' })
      expect(dialog.textContent).toContain('Разом із контактом зітруться його заявки: 4.')
      expect(dialog.textContent).toContain('Угоди цього контакту не видаляються')
      expect(dialog.textContent).not.toContain('поза вашим доступом')
    })

    it('окончательное удаление: о заявках вне доступа — без числа (тикет crm-deals/30)', async () => {
      const api = fakeListsApi()
      api.trashItems = [{ ...trashedContact, registrations: 0, registrationsHidden: true }]
      await renderAt('/settings/trash', api)
      fireEvent.click(await screen.findByRole('tab', { name: 'Контакти' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Видалити остаточно' }))
      const dialog = await screen.findByRole('dialog', { name: 'Видалити остаточно' })
      expect(dialog.textContent).toContain('Є заявки поза вашим доступом. Вони теж зітруться.')
      expect(dialog.textContent).not.toContain('його заявки:')
    })

    it('клиент API читает `returnedDeals` из ответа восстановления', async () => {
      const client = createListsApi(async () => Response.json({ id: contactId, returnedDeals: 3 }))
      expect(await client.restore('project-1', trashedContact)).toEqual({ returnedDeals: 3 })
    })
  })

  it('без права «Кошик: видаляти» нет кнопки окончательного удаления', async () => {
    const permissions = fullPermissions()
    permissions.actions.trash = ['view', 'edit']
    const api = fakeListsApi({}, permissions)
    api.trashItems = [trashed]
    await renderAt('/settings/trash', api)
    expect(await screen.findByRole('button', { name: 'Відновити' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Видалити остаточно' })).toBeNull()
  })

  it('окончательное удаление — после подтверждения', async () => {
    const api = fakeListsApi()
    api.trashItems = [trashed]
    await renderAt('/settings/trash', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Видалити остаточно' }))
    const dialog = await screen.findByRole('dialog', { name: 'Видалити остаточно' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Видалити остаточно' }))
    expect(await screen.findByText('«Ірина — вебінар» видалено остаточно.')).toBeTruthy()
    expect(api.calls.at(-1)).toMatchObject({ method: 'purge', entity: 'deal', value: trashed.id })
  })

  it('заметки и файлы — свои вкладки, ссылка на запись, восстановление и удаление', async () => {
    const api = fakeListsApi()
    api.trashItems = [trashed, trashedNote, trashedFile]
    await renderAt('/settings/trash', api)

    fireEvent.click(await screen.findByRole('tab', { name: 'Нотатки' }))
    expect(await screen.findByRole('cell', { name: /Передзвонити після 18:00/ })).toBeTruthy()
    const dealLink = screen.getByRole('link', { name: 'Угода' })
    expect(dealLink.getAttribute('href')).toMatch(new RegExp(`/deals/${dealId}$`))
    fireEvent.click(screen.getByRole('button', { name: 'Відновити' }))
    expect(await screen.findByText('«Передзвонити після 18:00» відновлено.')).toBeTruthy()
    expect(api.calls.at(-1)).toMatchObject({
      method: 'restore',
      entity: 'note',
      value: trashedNote.id,
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Файли' }))
    expect(await screen.findByRole('cell', { name: /договір\.pdf/ })).toBeTruthy()
    const contactLink = screen.getByRole('link', { name: 'Контакт' })
    expect(contactLink.getAttribute('href')).toMatch(new RegExp(`/contacts/${contactId}$`))
    fireEvent.click(screen.getByRole('button', { name: 'Видалити остаточно' }))
    const dialog = await screen.findByRole('dialog', { name: 'Видалити остаточно' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Видалити остаточно' }))
    expect(await screen.findByText('«договір.pdf» видалено остаточно.')).toBeTruthy()
    expect(api.calls.at(-1)).toMatchObject({
      method: 'purge',
      entity: 'file',
      value: trashedFile.id,
    })
  })

  // Тикет crm-pipedrive-sync/46.
  it('файл задачи: задача названа без ссылки; вкладка «Файли» видна и с одним правом на задачи', async () => {
    const taskId = '00000000-0000-4000-9b00-0000000000e1'
    const ofTask: TrashItem = { ...trashedFile, record: { type: 'task', id: taskId } }
    const permissions = fullPermissions()
    for (const part of ['deals', 'contacts', 'organizations'] as const) {
      permissions.actions[part] = []
    }
    const api = fakeListsApi({}, permissions)
    api.trashItems = [ofTask]
    await renderAt('/settings/trash', api)
    expect(screen.queryByRole('tab', { name: 'Нотатки' })).toBeNull()
    fireEvent.click(await screen.findByRole('tab', { name: 'Файли' }))
    const row = (await screen.findByRole('cell', { name: 'договір.pdf' })).closest('tr')
    expect(within(row as HTMLElement).getByRole('cell', { name: 'Задача' })).toBeTruthy()
    expect(within(row as HTMLElement).queryByRole('link')).toBeNull()

    const calls: string[] = []
    const client = createListsApi(async (input, init) => {
      calls.push(`${init?.method} ${String(input)}`)
      return Response.json({ id: ofTask.id })
    })
    await client.restore('project-1', ofTask)
    await client.purge('project-1', ofTask)
    const path = `/api/v1/tasks/${taskId}/files/${ofTask.id}`
    expect(calls).toEqual([`POST ${path}/restore`, `DELETE ${path}/permanent`])
  })

  it('вкладка «Задачі» показывает удалённую задачу, «Відновити» возвращает её', async () => {
    const trashedTask: TrashItem = {
      type: 'task',
      id: '00000000-0000-4000-9b00-000000000004',
      title: 'Передзвонити щодо курсу',
      deletedAt: '2026-11-23T10:00:00.000Z',
      deletedByName: 'Інтеграція n8n',
      purgeAt: '2026-12-23T10:00:00.000Z',
      record: null,
    }
    const api = fakeListsApi()
    api.trashItems = [trashed, trashedTask]
    await renderAt('/settings/trash', api)
    fireEvent.click(await screen.findByRole('tab', { name: 'Задачі' }))
    expect(await screen.findByRole('cell', { name: 'Передзвонити щодо курсу' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: 'Інтеграція n8n' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Відновити' }))
    expect(await screen.findByText('«Передзвонити щодо курсу» відновлено.')).toBeTruthy()
    expect(api.calls.at(-1)).toMatchObject({
      method: 'restore',
      entity: 'task',
      value: trashedTask.id,
    })
    await waitFor(() =>
      expect(screen.queryByRole('cell', { name: 'Передзвонити щодо курсу' })).toBeNull(),
    )
  })

  // Даты корзины — модулем формата по личным настройкам (тикет crm-pipedrive-look/40). Моменты
  // заданы по часам браузера: экран показывает их в поясе браузера.
  describe('формат дат по личным настройкам', () => {
    // Моменты — в поясе проекта (тикет crm-pipedrive-look/48): Europe/Kyiv, зимой UTC+2.
    const local: TrashItem = {
      ...trashed,
      deletedAt: '2026-11-20T13:13:00.000Z',
      purgeAt: '2026-12-20T13:13:00.000Z',
    }
    /** «Видалено» и «Видалиться» строки записи. */
    function dates(): string[] {
      const row = screen.getByRole('cell', { name: local.title }).closest('tr') as HTMLElement
      const cells = within(row).getAllByRole('cell')
      return [cells[1]?.textContent ?? '', cells[3]?.textContent ?? '']
    }

    it('dmy и 24h (по умолчанию): «20.11.2026 15:13», «20.12.2026»', async () => {
      const api = fakeListsApi()
      api.trashItems = [local]
      await renderAt('/settings/trash', api)
      await screen.findByRole('cell', { name: local.title })
      expect(dates()).toEqual(['20.11.2026 15:13', '20.12.2026'])
    })

    it('us и 12h: «Nov 20, 2026, 3:13 PM», «Dec 20, 2026»', async () => {
      const api = fakeListsApi()
      api.trashItems = [local]
      const preferences = fakePreferencesApi({
        language: 'uk',
        dateFormat: 'us',
        timeFormat: '12h',
      })
      await renderAt('/settings/trash', api, undefined, undefined, undefined, preferences)
      await screen.findByRole('cell', { name: local.title })
      await waitFor(() => expect(dates()).toEqual(['Nov 20, 2026, 3:13\u00a0PM', 'Dec 20, 2026']))
    })
  })

  it('без права «Задачі: бачити» вкладки задач нет', async () => {
    const permissions = fullPermissions()
    permissions.actions.tasks = []
    const api = fakeListsApi({}, permissions)
    await renderAt('/settings/trash', api)
    expect(await screen.findByRole('tab', { name: 'Угоди' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Задачі' })).toBeNull()
  })

  it('клиент API: заметка и файл восстанавливаются и удаляются по пути своей записи', async () => {
    const requests: string[] = []
    const client = createListsApi(async (input, init) => {
      requests.push(`${init?.method} ${String(input)}`)
      return new Response(null, { status: 204 })
    })
    await client.restore('project-1', trashedNote)
    await client.purge('project-1', trashedFile)
    await client.restore('project-1', trashed)
    await client.restore('project-1', { ...trashed, type: 'task' })
    await client.purge('project-1', { ...trashed, type: 'task' })
    expect(requests).toEqual([
      `POST /api/v1/deals/${dealId}/notes/${trashedNote.id}/restore`,
      `DELETE /api/v1/contacts/${contactId}/files/${trashedFile.id}/permanent`,
      `POST /api/v1/deals/${trashed.id}/restore`,
      `POST /api/v1/tasks/${trashed.id}/restore`,
      `DELETE /api/v1/tasks/${trashed.id}/permanent`,
    ])
  })
})

// Итог, «Показати ще» и действия корзины (тикет crm-pipedrive-look/59): happy-dom стили не
// считает, поэтому вид проверяется по правилам lists.css, как в ui/menu.test.tsx.
const listsCss = readFileSync(
  fileURLToPath(import.meta.url).replace(/lists\.test\.tsx$/, 'lists.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '')

/** Тело правила lists.css с селектором ровно `selector` (первое такое). */
function listsRule(selector: string): string {
  const found = [...listsCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim().replace(/\s+/g, ' ') === selector,
  )?.[2]
  expect(found, selector).toBeDefined()
  return found ?? ''
}

describe('итог, «Показати ще» и действия корзины на своих местах (тикет crm-pipedrive-look/59)', () => {
  it('итог в гривнах — под таблицей с отступом 12 px', () => {
    expect(listsRule('.list-totals')).toMatch(/margin:\s*var\(--s-3\) 0 0;/)
  })

  it('«Показати ще» — по центру под таблицей списка и корзины', () => {
    const more = listsRule('.list-page > .ui-button')
    expect(more).toMatch(/width:\s*fit-content;/)
    expect(more).toMatch(/margin:\s*var\(--s-3\) auto 0;/)
    expect(listsRule('.trash-tab > .ui-button')).toMatch(/justify-self:\s*center;/)
  })

  it('ячейка правки не растягивает строку таблицы выше 36 px; флажок по центру строки', () => {
    // Значения не переносятся: на узком экране таблица прокручивается вбок, строка не растёт.
    expect(listsRule('.list-table td, .trash-table td')).toMatch(/white-space:\s*nowrap;/)
    expect(listsRule('.list-table .list-cell')).toMatch(/min-height:\s*28px;/)
    expect(listsRule('.list-table__check .ui-check')).toMatch(/align-items:\s*center;/)
    expect(listsRule('.list-table__check .ui-check input')).toMatch(/margin:\s*0;/)
  })

  it('корзина: колонка действий и её заголовок — у правого края, без нарушений axe', async () => {
    expect(listsRule('.ui-table :is(td, th).trash-table__actions')).toMatch(/text-align:\s*right;/)
    expect(listsRule('.trash-actions')).toMatch(/justify-content:\s*flex-end;/)

    const api = fakeListsApi()
    api.trashItems = [
      {
        type: 'deal',
        id: '00000000-0000-4000-9b00-000000000059',
        title: 'Вигадана угода',
        deletedAt: '2026-11-22T10:00:00.000Z',
        deletedByName: null,
        purgeAt: '2026-12-22T10:00:00.000Z',
        record: null,
      },
    ]
    await renderAt('/settings/trash', api)
    const restore = await screen.findByRole('button', { name: 'Відновити' })
    // Кнопки — в обёртке с flex внутри ячейки: сама ячейка остаётся ячейкой таблицы.
    const wrapper = restore.parentElement as HTMLElement
    expect(wrapper.className).toBe('trash-actions')
    expect(wrapper.parentElement?.tagName).toBe('TD')
    expect(wrapper.parentElement?.className).toBe('trash-table__actions')
    const table = screen.getByRole('table')
    expect(
      within(table)
        .getByRole('columnheader', { name: 'Дії' })
        .classList.contains('trash-table__actions'),
    ).toBe(true)
    expect(await axeViolations(table)).toEqual([])
  })
})
