import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  CurrenciesApiError,
  CurrenciesApiProvider,
  CurrencySelect,
  createCurrenciesApi,
  useCurrencyChoice,
} from '../../components/currencies/currencies-api.tsx'
import {
  type FakeCurrenciesApi,
  fakeCurrenciesApi,
  projectCurrency,
} from '../../components/currencies/fake-currencies-api.ts'
import { FieldEditor } from '../../components/custom-fields/field-editor.tsx'
import { type FieldDraft, initialDraft } from '../../components/custom-fields/field-values.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Налаштування → Валюти» (тикет crm-build/38) в настоящем дереве маршрутов и выбор валюты у
// суммы: подставной список и права из `GET /project/access`.

const ARCHIVED_AT = '2026-12-01T10:00:00.000Z'

const list = () => [
  projectCurrency({ code: 'EUR', position: 1, isDefault: true, used: true }),
  projectCurrency({ code: 'UAH', position: 2, used: true }),
  projectCurrency({ code: 'USD', position: 3 }),
]

async function open({
  permissions = fullPermissions(),
  language = 'uk',
}: {
  permissions?: RolePermissions
  language?: Language
} = {}): Promise<FakeCurrenciesApi> {
  const api = fakeCurrenciesApi(list())
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/settings/currencies'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    fields: fakeFieldsApi({ permissions }),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CurrenciesApiProvider api={api}>
          <RouterProvider router={router} />
        </CurrenciesApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

async function rows(name = 'Валюти проєкту'): Promise<HTMLElement[]> {
  return within(await screen.findByRole('list', { name })).getAllByRole('listitem')
}

const texts = async (name?: string) =>
  (await rows(name)).map((row) => row.querySelector('span')?.textContent)

const row = async (code: string) =>
  (await rows()).find((item) => item.textContent?.startsWith(code)) as HTMLElement

const button = async (code: string, name: string) =>
  within(await row(code)).queryByRole('button', { name })

const click = async (code: string, name: string) =>
  fireEvent.click((await button(code, name)) as HTMLElement)

const codeField = (label = 'Код валюти, наприклад PLN') =>
  screen.findByRole<HTMLInputElement>('combobox', { name: label })

describe('экран «Валюти»', () => {
  it('список с названиями; в подсказках поля — коды, которых в списке ещё нет', async () => {
    await open()
    expect(await texts()).toEqual(['EUR — євро', 'UAH — українська гривня', 'USD — долар США'])
    expect((await row('EUR')).textContent).toContain('за замовчуванням')
    const field = await codeField()
    const hints = [...(document.getElementById(field.getAttribute('list') ?? '')?.children ?? [])]
    const codes = hints.map((option) => option.getAttribute('value'))
    expect(codes).toContain('PLN')
    expect(codes).not.toContain('EUR')
  })

  describe('добавление (тикет crm-build/40)', () => {
    async function add(code: string, label?: string) {
      const field = await codeField(label)
      fireEvent.change(field, { target: { value: code } })
      fireEvent.submit(field.closest('form') as HTMLFormElement)
    }
    const status = async () => (await screen.findByRole('status')).textContent

    it('курс есть: код — большими буквами, валюта в конце списка, поле очищено', async () => {
      const api = await open()
      await add(' pln ')
      expect(await status()).toBe('Валюту PLN додано.')
      expect(api.calls).toEqual([['add', 'PLN']])
      await waitFor(async () => expect((await texts()).at(-1)).toBe('PLN — польський злотий'))
      expect((await codeField()).value).toBe('')
    })

    it('НБУ не публикует и НБУ не ответил — разные предупреждения, валюта добавлена', async () => {
      const api = await open()
      api.rate = 'not_published'
      await add('XTS')
      expect(await status()).toMatch(
        /^Валюту XTS додано\. НБУ не публікує курс XTS\. Перевірте код/,
      )
      await waitFor(async () => expect(await rows()).toHaveLength(4))
      api.rate = 'unavailable'
      await add('PLN')
      await waitFor(async () =>
        expect(await status()).toMatch(/^Валюту PLN додано\. НБУ зараз не відповів/),
      )
      await waitFor(async () => expect(await rows()).toHaveLength(5))
    })

    it('архивная возвращается, действующая — «вже є»; отказ — сообщением, введённое остаётся', async () => {
      const api = await open()
      await click('USD', 'В архів')
      await waitFor(async () => expect((await row('USD')).textContent).toContain('в архіві'))
      await add('USD')
      await waitFor(async () => expect(await status()).toBe('Валюту USD повернуто з архіву.'))
      await add('USD')
      await waitFor(async () => expect(await status()).toBe('Валюта USD вже є в списку.'))
      await add('злотий')
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Код валюти — три латинські літери, наприклад PLN.',
      )
      expect((await codeField()).value).toBe('злотий')
      expect(api.currencies).toHaveLength(3)
    })

    it('сообщение о добавлении прокручено на экран, фокус остаётся в поле; у остальных действий — нет', async () => {
      const shown: { text: string | null; options: unknown }[] = []
      const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
      Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
        shown.push({ text: this.textContent, options })
      }
      try {
        const api = await open()
        api.rate = 'unavailable'
        const field = await codeField()
        field.focus()
        await add('PLN')
        const warning = await status()
        expect(warning).toMatch(/НБУ зараз не відповів/)
        expect(shown).toEqual([{ text: warning, options: { block: 'center' } }])
        expect(document.activeElement).toBe(field)

        await waitFor(async () => expect(await rows()).toHaveLength(4))
        await add('злотий')
        const refusal = (await screen.findByRole('alert')).textContent
        expect(shown.slice(1)).toEqual([{ text: refusal, options: { block: 'center' } }])

        await click('USD', 'В архів')
        await waitFor(async () => expect(await status()).toBe('Збережено.'))
        expect(shown).toHaveLength(2)
      } finally {
        if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
        else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      }
    })

    it('по-русски', async () => {
      const api = await open({ language: 'ru' })
      api.rate = 'unavailable'
      await add('PLN', 'Код валюты, например PLN')
      expect(await status()).toMatch(/^Валюта PLN добавлена\. НБУ сейчас не ответил/)
    })
  })

  it('порядок, валюта по умолчанию, архив и возврат', async () => {
    const api = await open()
    await click('EUR', 'Нижче: EUR')
    await waitFor(async () => expect((await texts())[1]).toBe('EUR — євро'))
    // Валюту по умолчанию не убрать, пока не назначена другая.
    expect(await button('EUR', 'В архів')).toBeNull()
    await click('UAH', 'Зробити UAH валютою за замовчуванням')
    await waitFor(async () => expect(await button('UAH', 'В архів')).toBeNull())
    await click('EUR', 'В архів')
    await waitFor(async () => expect((await row('EUR')).textContent).toContain('в архіві'))
    expect(await button('EUR', 'Зробити EUR валютою за замовчуванням')).toBeNull()
    await click('EUR', 'Повернути з архіву')
    await waitFor(async () => expect((await row('EUR')).textContent).not.toContain('в архіві'))
    expect(api.calls).toEqual([
      ['reorder', ['UAH', 'EUR', 'USD']],
      ['update', 'UAH', { isDefault: true }],
      ['update', 'EUR', { archived: true }],
      ['update', 'EUR', { archived: false }],
    ])
  })

  it('удалить можно только неиспользованную; отказ сервера — сообщением', async () => {
    const api = await open()
    expect(await button('UAH', 'Видалити UAH')).toBeNull()
    api.failNext = new CurrenciesApiError(409, 'CURRENCY_IN_USE')
    await click('USD', 'Видалити USD')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Цю валюту вже використовували: її можна лише прибрати в архів.',
    )
    expect(await rows()).toHaveLength(3)
    await click('USD', 'Видалити USD')
    await waitFor(async () => expect(await rows()).toHaveLength(2))
  })

  it('без права «налаштування проєкту» — «немає доступу»', async () => {
    const permissions = fullPermissions()
    permissions.standalone = []
    await open({ permissions })
    expect(await screen.findByRole('heading', { name: 'Немає доступу' })).toBeTruthy()
    expect(screen.queryByText(/EUR/)).toBeNull()
  })

  it('русский интерфейс', async () => {
    await open({ language: 'ru' })
    expect((await texts('Валюты проекта'))[0]).toBe('EUR — евро')
  })

  it('axe — без нарушений', async () => {
    await open()
    const section = (await rows())[0]?.closest('.directory') as Element
    expect(await axeViolations(section)).toEqual([])
  })
})

/** Валюта новой суммы. */
function NewAmount() {
  const [currency, setCurrency] = useCurrencyChoice('p1')
  return (
    <CurrencySelect
      projectId="p1"
      aria-label="Валюта"
      value={currency}
      onChange={(event) => setCurrency(event.target.value)}
    />
  )
}

/** Валюта записи, где сейчас USD. */
function Editor() {
  const [value, setValue] = useState('USD')
  return (
    <CurrencySelect
      projectId="p1"
      aria-label="Валюта"
      current="USD"
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  )
}

/** Своё поле «деньги» новой записи; каждый черновик — в `onDraft`. */
function Money({ onDraft }: { onDraft: (draft: FieldDraft) => void }) {
  const [draft, setDraft] = useState(initialDraft('money', undefined))
  return (
    <FieldEditor
      projectId="p1"
      field={{ type: 'money', options: [] }}
      label="Бюджет"
      draft={draft}
      onDraft={(next) => {
        setDraft(next)
        onDraft(next)
      }}
      value={undefined}
      members={[]}
    />
  )
}

describe('выбор валюты', () => {
  function wrap(api: FakeCurrenciesApi, children: ReactNode) {
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <CurrenciesApiProvider api={api}>{children}</CurrenciesApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
  }
  const select = () => screen.getByRole<HTMLSelectElement>('combobox')
  const offered = () => [...select().options].map((option) => option.textContent)
  const archivedUsd = () => [
    projectCurrency({ code: 'EUR', position: 1 }),
    projectCurrency({ code: 'UAH', position: 2, isDefault: true }),
    projectCurrency({ code: 'USD', position: 3, archivedAt: ARCHIVED_AT }),
  ]

  it('новая сумма: валюта проекта по умолчанию, архивной среди вариантов нет', async () => {
    wrap(fakeCurrenciesApi(archivedUsd()), <NewAmount />)
    await waitFor(() => expect(offered()).toEqual(['EUR', 'UAH']))
    expect(select().value).toBe('UAH')
    fireEvent.change(select(), { target: { value: 'EUR' } })
    expect(select().value).toBe('EUR')
  })

  it('у записи с архивной валютой она остаётся с пометкой, и к ней можно вернуться', async () => {
    wrap(fakeCurrenciesApi(archivedUsd()), <Editor />)
    await waitFor(() => expect(offered()).toEqual(['EUR', 'UAH', 'USD (в архіві)']))
    fireEvent.change(select(), { target: { value: 'EUR' } })
    expect(offered()).toContain('USD (в архіві)')
  })

  it('список не загрузился: валюта не угадывается, а у записи остаётся своя; повтор', async () => {
    const api = fakeCurrenciesApi(archivedUsd())
    const answer = api.list
    api.list = async () => {
      throw new CurrenciesApiError(500, '')
    }
    wrap(api, <NewAmount />)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Не вдалося завантажити список значень.',
    )
    expect(offered()).toEqual([])
    api.list = answer
    fireEvent.click(screen.getByRole('button', { name: 'Спробувати ще раз' }))
    await waitFor(() => expect(select().value).toBe('UAH'))
  })

  it('своё поле «деньги»: сумму набрали до ответа списка — встаёт валюта по умолчанию', async () => {
    const api = fakeCurrenciesApi(archivedUsd())
    const answer = api.list
    let ready = () => {}
    const wait = new Promise<void>((resolve) => (ready = resolve))
    api.list = async (projectId) => {
      await wait
      return answer(projectId)
    }
    const drafts: FieldDraft[] = []
    wrap(api, <Money onDraft={(draft) => drafts.push(draft)} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'Бюджет' }), { target: { value: '5' } })
    expect(drafts).toEqual([{ amount: '5', currency: '' }])
    ready()
    await waitFor(() => expect(drafts.at(-1)).toEqual({ amount: '5', currency: 'UAH' }))
    expect(drafts).toHaveLength(2)
  })
})

describe('клиент валют', () => {
  it('адреса и методы — как у API: правка и порядок — PUT', async () => {
    const sent: string[] = []
    const api = createCurrenciesApi(async (input, init) => {
      sent.push(`${init?.method} ${String(input)} ${init?.body ?? ''}`.trim())
      return init?.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json([])
    })
    await api.list('p1')
    await api.add('p1', 'PLN')
    await api.update('p1', 'USD', { archived: true })
    await api.reorder('p1', ['USD', 'EUR'])
    await api.remove('p1', 'USD')
    expect(sent).toEqual([
      'GET /api/v1/currencies?archived=true',
      'POST /api/v1/currencies {"code":"PLN"}',
      'PUT /api/v1/currencies/USD {"archived":true}',
      'PUT /api/v1/currencies/order {"codes":["USD","EUR"]}',
      'DELETE /api/v1/currencies/USD',
    ])
  })
})
