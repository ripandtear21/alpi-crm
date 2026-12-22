import type { ProductSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { CurrentProjectProvider } from '../../../components/project-switcher/current-project.tsx'
import { PROJECT_ALPI } from '../../../components/project-switcher/fake-projects-api.ts'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { apiHistoryFields } from '../../../test/api-history-fields.ts'
import { currenciesAt, useDescribeChange } from './deal-changes.tsx'

// Строка «було → стало» в ленте сделки для поля `labels` (тикет crm-pipedrive-look/43): API
// пишет изменение меток списками id (apps/api/src/deals/labels.ts), лента показывает названия
// из справочника проекта; id, которого в справочнике нет, — «видалена мітка».

type Change = NonNullable<TimelineItem['change']>

const VIP = dealLabel({ id: '00000000-0000-4000-9600-000000000001', name: 'VIP', position: 1 })
const MEETING = dealLabel({
  id: '00000000-0000-4000-9600-000000000002',
  name: 'Призначена зустріч',
  color: 'blue',
  position: 2,
})
const DELETED_ID = '00000000-0000-4000-9600-0000000000ff'

type LoadProducts = () => Promise<ProductSummary[]>

type Currencies = ReturnType<typeof currenciesAt>

function Row({
  change,
  loadProducts,
  currencies,
}: {
  change: Change
  loadProducts: LoadProducts
  currencies: Currencies
}) {
  const describe = useDescribeChange({
    pipelines: [],
    reasons: [],
    ownerName: () => '—',
    loadProducts,
  })
  return <div data-testid="change">{describe(change, currencies)}</div>
}

function setup(
  change: Change,
  {
    labels = fakeDealLabelsApi({ labels: [VIP, MEETING] }),
    language = 'uk',
    loadProducts = async () => [],
    currencies = { before: 'EUR', after: 'EUR' },
  }: {
    labels?: FakeDealLabelsApi
    language?: Language
    loadProducts?: LoadProducts
    currencies?: Currencies
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({
    component: () => (
      <CurrentProjectProvider projects={[PROJECT_ALPI]} code="alpi" queryClient={queryClient}>
        <Row change={change} loadProducts={loadProducts} currencies={currencies} />
      </CurrentProjectProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <DealLabelsApiProvider api={labels}>
          <RouterProvider router={router} />
        </DealLabelsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { labels }
}

const row = () => screen.findByTestId('change')
/** Строка истории дошла до текста `text`: названия меток приходят со справочником. */
const expectRow = (text: string) =>
  waitFor(() => expect(screen.getByTestId('change').textContent).toBe(text))

describe('история сделки: изменение меток', () => {
  it('показывает названия меток «було → стало» в порядке записи', async () => {
    setup({ field: 'labels', before: [VIP.id], after: [VIP.id, MEETING.id] })
    await expectRow('Мітки: VIP → VIP, Призначена зустріч')
  })

  it('пустой список — прочерк', async () => {
    setup({ field: 'labels', before: [], after: [MEETING.id] })
    await expectRow('Мітки: — → Призначена зустріч')
  })

  it('метки, которой больше нет в справочнике, — «видалена мітка»', async () => {
    setup({ field: 'labels', before: [VIP.id, DELETED_ID], after: [VIP.id] })
    await expectRow('Мітки: VIP, видалена мітка → VIP')
  })

  it('по-русски — «Метки» и «удалённая метка»', async () => {
    setup({ field: 'labels', before: [DELETED_ID], after: [] }, { language: 'ru' })
    await expectRow('Метки: удалённая метка → —')
  })

  it('пока справочник не пришёл, удалённой метку не называет', async () => {
    const labels = fakeDealLabelsApi({ labels: [VIP] })
    labels.list = () => new Promise(() => {})
    setup({ field: 'labels', before: [], after: [VIP.id] }, { labels })
    const text = (await row()).textContent ?? ''
    expect(text).toMatch(/^Мітки: /)
    expect(text).not.toContain('видалена мітка')
    expect(text).not.toContain(VIP.id)
  })

  it('строка другого поля справочник меток не запрашивает', async () => {
    const { labels } = setup({ field: 'title', before: 'Стара', after: 'Нова' })
    await expectRow('Назва: Стара → Нова')
    expect(labels.calls.filter((call) => call.method === 'list')).toEqual([])
  })
})

// Тикет crm-pipedrive-look/70: у проигрыша со своей причиной и комментарием были технические имена.
describe('история сделки: подписи полей', () => {
  it('своя причина проигрыша и комментарий — с подписями', async () => {
    setup({ field: 'lostReasonText', before: null, after: 'Обрали інший курс' })
    await expectRow('Інша причина програшу: — → Обрали інший курс')
    cleanup()
    setup({ field: 'lostComment', before: 'Передзвонити', after: 'Повернеться навесні' })
    await expectRow('Коментар до програшу: Передзвонити → Повернеться навесні')
  })

  it('«Не дубль» сделки — подпись и «інша угода» вместо id', async () => {
    setup({ field: 'notDuplicateOf', before: null, after: DELETED_ID })
    await expectRow('Не дубль угоди: — → інша угода')
  })

  it('по-русски', async () => {
    setup({ field: 'lostReasonText', before: null, after: 'Другой курс' }, { language: 'ru' })
    await expectRow('Другая причина проигрыша: — → Другой курс')
    cleanup()
    setup({ field: 'lostComment', before: null, after: 'Весной' }, { language: 'ru' })
    await expectRow('Комментарий к проигрышу: — → Весной')
    cleanup()
    setup({ field: 'notDuplicateOf', before: DELETED_ID, after: null }, { language: 'ru' })
    await expectRow('Не дубль сделки: другая сделка → —')
  })

  // Список полей — из исходников API: новое поле истории без подписи роняет этот тест.
  it.each(apiHistoryFields().deal)(
    'поле %s, которое пишет API, — не техническим именем',
    async (field) => {
      for (const language of ['uk', 'ru'] as const) {
        setup({ field, before: null, after: null }, { language })
        const text = (await row()).textContent ?? ''
        expect(text).toMatch(/^[А-ЯІЇЄҐ]/)
        expect(text).not.toContain(field)
        cleanup()
      }
    },
  )
})

// Поле `products` (тикет crm-integrations-api/26): API пишет «было → стало» всем списком строк
// (apps/api/src/deals/lines.ts), лента показывает только разницу.
describe('история сделки: изменение товаров', () => {
  const uuid = (block: string, n: number) =>
    `00000000-0000-4000-${block}-${String(n).padStart(12, '0')}`
  const line = (n: number, more: Record<string, unknown> = {}) => ({
    id: uuid('9700', n),
    productId: uuid('9800', n),
    name: `Курс ${n}`,
    quantity: 1,
    unitPrice: 100,
    total: 100,
    createdAt: '2026-11-01T10:00:00.000Z',
    ...more,
  })
  const products = (before: unknown, after: unknown): Change => ({
    field: 'products',
    before,
    after,
  })
  /** Неразрывные пробелы сумм — обычными. */
  const plain = (element: HTMLElement) => element.textContent?.replaceAll(' ', ' ')
  const items = () => screen.getAllByRole('listitem').map(plain)
  const expectText = (text: string) =>
    waitFor(() => expect(plain(screen.getByTestId('change'))).toBe(text))

  it('добавленная строка — товар, количество и цена с валютой', async () => {
    setup(products([line(1)], [line(1), line(2, { quantity: 1200, unitPrice: 1234.5 })]))
    await expectText('Товари: додано Курс 2, 1 200 × 1 234,50 €')
  })

  it('убранная строка — «прибрано»', async () => {
    setup(products([line(1), line(2, { quantity: 3 })], [line(1)]))
    await expectText('Товари: прибрано Курс 2, 3 × 100 €')
  })

  it('изменённая строка — только то, что изменилось', async () => {
    setup(products([line(1), line(2)], [line(1), line(2, { quantity: 2 })]))
    await expectText('Товари: змінено Курс 2: кількість 1 → 2')
  })

  it('количество и цена сразу, по-русски', async () => {
    setup(products([line(1)], [line(1, { quantity: 2, unitPrice: 90 })]), { language: 'ru' })
    await expectText('Товары: изменено Курс 1: количество 1 → 2, цена 100 € → 90 €')
  })

  it('валюта сменилась тем же действием — у каждой цены своя', async () => {
    setup(products([line(1), line(2)], [line(1, { unitPrice: 90 }), line(3)]), {
      currencies: { before: 'USD', after: 'EUR' },
    })
    await row()
    expect(items()).toEqual([
      'додано Курс 3, 1 × 100 €',
      'прибрано Курс 2, 1 × 100 $',
      'змінено Курс 1: ціна 100 $ → 90 €',
    ])
  })

  it('две строки одного товара различаются по id строки', async () => {
    const twin = line(2, { productId: line(1).productId, name: 'Курс 1', quantity: 2 })
    setup(products([line(1), twin], [line(1), { ...twin, unitPrice: 50 }]))
    await expectText('Товари: змінено Курс 1: ціна 100 € → 50 €')
  })

  it('несколько изменений — списком: добавлено, убрано, изменено', async () => {
    setup(products([line(1), line(2), line(3)], [line(1), line(3, { quantity: 5 }), line(4)]))
    await row()
    expect(items()).toEqual([
      'додано Курс 4, 1 × 100 €',
      'прибрано Курс 2, 1 × 100 €',
      'змінено Курс 3: кількість 1 → 5',
    ])
  })

  it('больше пяти изменений — первые пять и «ще N»; ровно пять — без «ще»', async () => {
    const added = (n: number) => `додано Курс ${n}, 1 × 100 €`
    setup(
      products(
        [],
        [1, 2, 3, 4, 5, 6, 7, 8].map((n) => line(n)),
      ),
    )
    await row()
    expect(items()).toEqual([...[1, 2, 3, 4, 5].map(added), 'ще 3'])
    cleanup()
    setup(
      products(
        [],
        [1, 2, 3, 4, 5].map((n) => line(n)),
      ),
    )
    await row()
    expect(items()).toEqual([1, 2, 3, 4, 5].map(added))
  })

  it('названия нет в истории — из каталога; нет и там — «невідомий товар»', async () => {
    const known: ProductSummary = {
      id: line(2).productId,
      name: 'З каталогу',
      prices: { EUR: 100, UAH: null, USD: null },
      archivedAt: null,
      createdAt: '2026-11-01T10:00:00.000Z',
    }
    setup(products([line(1, { name: undefined })], [line(2, { name: '' })]), {
      loadProducts: async () => [known],
    })
    await row()
    await waitFor(() =>
      expect(items()).toEqual([
        'додано З каталогу, 1 × 100 €',
        'прибрано невідомий товар, 1 × 100 €',
      ]),
    )
  })

  it('каталог грузится — «…», недоступен — «невідомий товар»', async () => {
    let refuse = (_: Error) => {}
    const loadProducts = () =>
      new Promise<ProductSummary[]>((_, reject) => {
        refuse = reject
      })
    setup(products([], [line(1, { name: null })]), { loadProducts })
    await expectText('Товари: додано …, 1 × 100 €')
    refuse(new Error('403'))
    await expectText('Товари: додано невідомий товар, 1 × 100 €')
  })

  it('названия есть в истории — каталог не запрашивается', async () => {
    let calls = 0
    setup(products([], [line(1)]), {
      loadProducts: async () => {
        calls += 1
        return []
      },
    })
    await expectText('Товари: додано Курс 1, 1 × 100 €')
    expect(calls).toBe(0)
  })

  it('неполная строка и значение не списком — без «[object Object]»', async () => {
    setup(products(null, [{ quantity: 2 }]))
    await expectText('Товари: додано невідомий товар, 2')
    cleanup()
    setup(products('x', { a: 1 }))
    await expectText('Товари: x → a: 1')
  })

  it('видимой разницы нет — так и сказано', async () => {
    setup(products([line(1)], [line(1, { total: 101 })]))
    await expectText('Товари: рядки не змінилися')
  })
})

describe('история сделки: незнакомое поле', () => {
  it('объект — словами, а не «[object Object]»', async () => {
    setup({ field: 'custom.gone', before: null, after: { amount: 5, currency: 'EUR' } })
    await expectRow('custom.gone: — → amount: 5, currency: EUR')
  })
})

describe('валюта цен в истории сделки', () => {
  const change = (day: number, field: string, before: unknown, more = {}): TimelineItem => ({
    kind: 'change',
    id: `${field}-${day}`,
    occurredAt: `2026-11-0${day}T10:00:00.000Z`,
    actorId: null,
    actorName: null,
    change: { field, before, after: null, ...more } as Change,
  })
  const item = change(5, 'products', [])
  const both = (currency: string | null) => ({ before: currency, after: currency })

  it('валюту не меняли — валюта сделки', () => {
    expect(currenciesAt(item, [change(6, 'title', 'x'), item], 'EUR')).toEqual(both('EUR'))
  })

  it('валюту меняли позже — та, что была при изменении товаров', () => {
    const items = [change(8, 'currency', 'USD'), change(7, 'currency', 'UAH'), item]
    expect(currenciesAt(item, items, 'EUR')).toEqual(both('UAH'))
  })

  it('более ранняя смена не влияет', () => {
    expect(currenciesAt(item, [item, change(4, 'currency', 'USD')], 'EUR')).toEqual(both('EUR'))
  })

  it('смена тем же действием: «было» — прежняя валюта, «стало» — новая, в любом порядке записей', () => {
    const same = change(5, 'currency', 'USD')
    const later = change(7, 'currency', 'UAH')
    const expected = { before: 'USD', after: 'UAH' }
    expect(currenciesAt(item, [later, same, item], 'EUR')).toEqual(expected)
    expect(currenciesAt(item, [later, item, same], 'EUR')).toEqual(expected)
  })

  it('у слитой сделки валюта неизвестна; её смены валюты к этой сделке не относятся', () => {
    const merged = { mergedDealId: 'other' }
    expect(currenciesAt(change(5, 'products', [], merged), [], 'EUR')).toEqual(both(null))
    const items = [change(6, 'currency', 'UAH', merged), item, change(5, 'currency', 'USD', merged)]
    expect(currenciesAt(item, items, 'EUR')).toEqual(both('EUR'))
  })
})
