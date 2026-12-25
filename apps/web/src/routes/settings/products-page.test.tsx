import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  CurrenciesApiError,
  CurrenciesApiProvider,
} from '../../components/currencies/currencies-api.tsx'
import {
  type FakeCurrenciesApi,
  fakeCurrenciesApi,
  projectCurrency,
} from '../../components/currencies/fake-currencies-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { accessOf } from './fake-access.ts'
import { type FakeProductsApi, fakeProductsApi } from './fake-products-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Настройки → Товари» в настоящем дереве маршрутов (вошедший пользователь, подставные API).

/** Валюты проекта: PLN — раньше EUR, USD — в архиве. */
const withPln = () =>
  fakeCurrenciesApi([
    projectCurrency({ code: 'PLN', position: 1 }),
    projectCurrency({ code: 'EUR', position: 2, isDefault: true }),
    projectCurrency({ code: 'UAH', position: 3 }),
    projectCurrency({ code: 'USD', position: 4, archivedAt: '2026-12-01T10:00:00.000Z' }),
  ])

async function renderAt(
  path: '/settings' | '/settings/products',
  {
    language = 'uk',
    api = fakeProductsApi(),
    currencies = fakeCurrenciesApi(
      ['EUR', 'UAH', 'USD'].map((code, index) =>
        projectCurrency({ code, position: index + 1, isDefault: index === 0 }),
      ),
    ),
  }: { language?: Language; api?: FakeProductsApi; currencies?: FakeCurrenciesApi } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    products: api,
    fields: fakeFieldsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CurrenciesApiProvider api={currencies}>
          <RouterProvider router={router} />
        </CurrenciesApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

function priceOf(form: HTMLElement, currency: string): string {
  return (within(form).getByRole('spinbutton', { name: `Ціна, ${currency}` }) as HTMLInputElement)
    .value
}

describe('экран товаров', () => {
  it('каталог с тремя ценами; пустая цена — пустое поле', async () => {
    await renderAt('/settings/products')
    const course = await screen.findByRole('form', { name: 'Товар «Курс»' })
    expect(priceOf(course, 'EUR')).toBe('100')
    expect(priceOf(course, 'UAH')).toBe('4000')
    expect(priceOf(course, 'USD')).toBe('')
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Вебінар',
      'Курс',
      'Новий товар',
    ])
  })

  it('создание товара: введённые цены, пустые — без цены', async () => {
    const api = await renderAt('/settings/products')
    const form = await screen.findByRole('form', { name: 'Новий товар' })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Марафон' },
    })
    fireEvent.change(within(form).getByRole('spinbutton', { name: 'Ціна, USD' }), {
      target: { value: '12.5' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Створити товар' }))
    await screen.findByRole('form', { name: 'Товар «Марафон»' })
    expect(api.products.find((p) => p.name === 'Марафон')?.prices).toEqual({
      EUR: null,
      UAH: null,
      USD: 12.5,
    })
    expect(screen.getByRole('status').textContent).toBe('Збережено.')
  })

  it('изменение цены и архив с возвратом', async () => {
    const api = await renderAt('/settings/products')
    const form = await screen.findByRole('form', { name: 'Товар «Вебінар»' })
    fireEvent.change(within(form).getByRole('spinbutton', { name: 'Ціна, EUR' }), {
      target: { value: '' },
    })
    fireEvent.change(within(form).getByRole('spinbutton', { name: 'Ціна, UAH' }), {
      target: { value: '2100' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.products.find((p) => p.name === 'Вебінар')?.prices).toEqual({
        EUR: null,
        UAH: 2100,
        USD: null,
      }),
    )

    const card = screen.getByRole('article', { name: 'Вебінар' })
    fireEvent.click(within(card).getByRole('button', { name: 'В архів' }))
    await within(card).findByText(/в архіві/)
    expect(api.products.find((p) => p.name === 'Вебінар')?.archivedAt).not.toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Повернути з архіву' }))
    await waitFor(() =>
      expect(api.products.find((p) => p.name === 'Вебінар')?.archivedAt).toBeNull(),
    )
  })

  it('поля — по действующим валютам проекта в их порядке; цена в архивной — текстом, и её не отправляют', async () => {
    const api = fakeProductsApi()
    const course = api.products.find((p) => p.name === 'Курс')
    if (course) course.prices = { EUR: 100, UAH: null, USD: 12, PLN: 0 }
    await renderAt('/settings/products', { api, currencies: withPln() })
    const form = await screen.findByRole('form', { name: 'Товар «Курс»' })
    expect(
      within(form)
        .getAllByRole('spinbutton')
        .map((input) => [input.getAttribute('name'), (input as HTMLInputElement).value]),
    ).toEqual([
      ['PLN', '0'],
      ['EUR', '100'],
      ['UAH', ''],
    ])
    const card = screen.getByRole('article', { name: 'Курс' })
    expect(card.textContent?.replaceAll('\u00a0', ' ')).toContain('Ціни в архівних валютах: 12 $')
    expect(screen.getByRole('article', { name: 'Вебінар' }).textContent).not.toContain('архівних')

    fireEvent.change(within(form).getByRole('spinbutton', { name: 'Ціна, PLN' }), {
      target: { value: '45' },
    })
    let sent: unknown
    const update = api.update
    api.update = (projectId, id, change) => {
      sent = change
      return update(projectId, id, change)
    }
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(sent).toEqual({ name: 'Курс', prices: { PLN: 45, EUR: 100, UAH: null } }),
    )
    expect(api.products.find((p) => p.name === 'Курс')?.prices.USD).toBe(12)
  })

  it('только смотреть: все цены текстом в порядке валют проекта, пустых нет, ноль — есть', async () => {
    const api = fakeProductsApi({ access: accessOf('manager') })
    const course = api.products.find((p) => p.name === 'Курс')
    if (course) course.prices = { EUR: 100, UAH: null, USD: 12, PLN: 0 }
    await renderAt('/settings/products', { api, currencies: withPln() })
    const card = await screen.findByRole('article', { name: 'Курс' })
    expect(within(card).queryByRole('form')).toBeNull()
    expect(card.querySelector('p')?.textContent?.replaceAll('\u00a0', ' ')).toMatch(
      /^0 (PLN|zł) · 100 € · 12 \$$/,
    )
  })

  it('валюты не загрузились: сообщение, полей цен нет, название сохраняется без цен', async () => {
    const currencies = withPln()
    currencies.list = async () => {
      throw new CurrenciesApiError(500, '')
    }
    const api = await renderAt('/settings/products', { currencies })
    const form = await screen.findByRole('form', { name: 'Товар «Курс»' })
    expect(screen.getByRole('alert').textContent).toBe('Не вдалося завантажити валюти.')
    expect(within(form).queryAllByRole('spinbutton')).toEqual([])
    fireEvent.change(within(form).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Курс 2' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.products.find((p) => p.name === 'Курс 2')?.prices).toEqual({
        EUR: 100,
        UAH: 4000,
        USD: null,
      }),
    )
  })

  it('валюту убрали в архив, пока экран открыт: понятный отказ, и поле этой валюты уходит', async () => {
    const api = fakeProductsApi()
    const currencies = withPln()
    await renderAt('/settings/products', { api, currencies })
    const form = await screen.findByRole('form', { name: 'Товар «Курс»' })
    const pln = currencies.currencies.find((currency) => currency.code === 'PLN')
    if (pln) pln.archivedAt = '2026-12-02T10:00:00.000Z'
    api.failNextWith = 'CURRENCY_ARCHIVED'
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Валюта в архіві: нову ціну в ній не поставити.',
    )
    await waitFor(() =>
      expect(within(form).queryByRole('spinbutton', { name: 'Ціна, PLN' })).toBeNull(),
    )
  })

  it('без права менять — сообщение об отказе, введённое остаётся', async () => {
    const api = fakeProductsApi()
    await renderAt('/settings/products', { api })
    const form = await screen.findByRole('form', { name: 'Новий товар' })
    const name = within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Мій товар' } })
    api.failNextWith = 'PERMISSION_DENIED'
    fireEvent.click(within(form).getByRole('button', { name: 'Створити товар' }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Немає права змінювати товари в цьому проєкті.',
    )
    expect(name.value).toBe('Мій товар')
  })

  it('без права «Товари: бачити» — сообщение вместо каталога', async () => {
    await renderAt('/settings/products', { api: fakeProductsApi({ deny: true }) })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Немає права «Товари: бачити» в цьому проєкті.',
    )
  })

  it('по-русски; ссылка из настроек', async () => {
    await renderAt('/settings', { language: 'ru' })
    fireEvent.click(await screen.findByRole('link', { name: 'Товары' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Товары' })).toBeTruthy()
    expect(await screen.findByRole('form', { name: 'Новый товар' })).toBeTruthy()
  })
})
