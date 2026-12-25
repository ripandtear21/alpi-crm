import type { ProductSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../../components/deal-labels/fake-deal-labels-api.ts'
import {
  CurrentProjectProvider,
  projectQueryKey,
} from '../../../components/project-switcher/current-project.tsx'
import { PROJECT_ALPI } from '../../../components/project-switcher/fake-projects-api.ts'
import type { RecordNameSource } from '../../../components/timeline/record-name.tsx'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { apiHistoryFields } from '../../../test/api-history-fields.ts'
import { InZones } from '../../../test/in-zones.tsx'
import { currenciesAt, useDescribeChange } from './deal-changes.tsx'
import { accessOf } from './fake-deal-card-api.ts'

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

/** Организации и контакты, которых у пользователя нет: API отвечает 404. */
const NO_RECORDS: RecordNameSource = {
  api: {
    organization: () => Promise.reject(new Error('404')),
    contact: () => Promise.reject(new Error('404')),
  },
  projectId: PROJECT_ALPI.id,
  permissions: accessOf('admin').permissions,
}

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
    records: NO_RECORDS,
  })
  return <div data-testid="change">{describe(change, currencies)}</div>
}

/** Строки истории: `changes` сразу, `later` — после «ще», как следующая страница ленты. */
function Rows({
  records,
  changes,
  later,
}: {
  records: RecordNameSource
  changes: Change[]
  later: Change[]
}) {
  const [more, setMore] = useState(false)
  const describeChange = useDescribeChange({
    pipelines: [],
    reasons: [],
    ownerName: () => '—',
    loadProducts: async () => [],
    records,
  })
  return (
    <>
      <ol>
        {[...changes, ...(more ? later : [])].map((change, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: строки не переставляются
          <li key={index}>{describeChange(change, { before: null, after: null })}</li>
        ))}
      </ol>
      <button type="button" onClick={() => setMore(true)}>
        ще
      </button>
    </>
  )
}

function setup(
  change: Change,
  {
    labels = fakeDealLabelsApi({ labels: [VIP, MEETING] }),
    language = 'uk',
    loadProducts = async () => [],
    currencies = { before: 'EUR', after: 'EUR' },
    personal,
  }: {
    labels?: FakeDealLabelsApi
    language?: Language
    loadProducts?: LoadProducts
    currencies?: Currencies
    /** Личный пояс; null — человек с часами проекта. */
    personal?: string | null
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({
    component: () => (
      <CurrentProjectProvider projects={[PROJECT_ALPI]} code="alpi" queryClient={queryClient}>
        {personal === undefined ? (
          <Row change={change} loadProducts={loadProducts} currencies={currencies} />
        ) : (
          <InZones personal={personal}>
            <Row change={change} loadProducts={loadProducts} currencies={currencies} />
          </InZones>
        )}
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

describe('история сделки: дата выигрыша (тикет crm-build/35)', () => {
  it('часами проекта; подпись пояса — только тому, у кого часы другие', async () => {
    const change = { field: 'wonAt', before: null, after: '2026-11-05T23:30:00.000Z' }
    setup(change, { personal: 'America/New_York' })
    await expectRow('Дата виграшу: — → 06.11.2026 01:30 GMT+2')
    cleanup()
    setup(change, { personal: null })
    await expectRow('Дата виграшу: — → 06.11.2026 01:30')
  })
})

describe('история сделки: изменение меток', () => {
  it('показывает названия меток «було → стало» в порядке записи', async () => {
    setup({ field: 'labels', before: [VIP.id], after: [VIP.id, MEETING.id] })
    await expectRow('Мітки: VIP → VIP, Призначена зустріч')
  })

  it('меток больше десяти — только снятые и поставленные и число остальных (тикет crm-fields/10)', async () => {
    const many = Array.from({ length: 11 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 10 }),
    )
    const labels = fakeDealLabelsApi({ labels: [VIP, MEETING, ...many] })
    const ids = many.map((label) => label.id)
    setup({ field: 'labels', before: [VIP.id, ...ids], after: [MEETING.id, ...ids] }, { labels })
    await expectRow('Мітки: VIP → Призначена зустріч (без змін: 11)')
    cleanup()
    setup({ field: 'labels', before: ids, after: [VIP.id, ...ids] }, { labels })
    await expectRow('Мітки: — → VIP (без змін: 11)')
    cleanup()
    // Ровно десять — списки целиком.
    setup({ field: 'labels', before: ids.slice(0, 9), after: ids.slice(0, 10) }, { labels })
    const nine = many.slice(0, 9).map((label) => label.name)
    await expectRow(`Мітки: ${nine.join(', ')} → ${[...nine, 'Мітка 10'].join(', ')}`)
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

  // Копия и допродажа (тикет crm-deals/32): ссылка вместо «було → стало», без id и названия сделки.
  it.each([
    ['copiedFromDealId', 'uk', 'Копія угоди: відкрити вихідну угоду'],
    ['copiedFromDealId', 'ru', 'Копия сделки: открыть исходную сделку'],
    ['upsellOfDealId', 'uk', 'Допродаж з угоди: відкрити вихідну угоду'],
    ['upsellOfDealId', 'ru', 'Допродажа из сделки: открыть исходную сделку'],
  ] as const)('%s (%s) — ссылка на исходную сделку', async (field, language, text) => {
    setup({ field, before: null, after: DELETED_ID }, { language })
    await expectRow(text)
    expect(screen.getByRole('link').getAttribute('href')).toBe(`/p/alpi/deals/${DELETED_ID}`)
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

// Тикет crm-pipedrive-look/75: название — только той записи, которую API отдаёт этому
// пользователю (GET /v1/organizations/:id, GET /v1/contacts/:id); иначе прежнее «інший запис».
describe('история сделки: организация и основной контакт', () => {
  const STUDIO = '00000000-0000-4000-9900-000000000001'
  const SCHOOL = '00000000-0000-4000-9900-000000000002'
  const GONE = '00000000-0000-4000-9900-0000000000ff'
  const IRYNA = '00000000-0000-4000-9950-000000000001'
  const PHONE = '00000000-0000-4000-9950-000000000002'
  const EMAIL = '00000000-0000-4000-9950-000000000003'
  const organization = (before: unknown, after: unknown): Change => ({
    field: 'organizationId',
    before,
    after,
  })
  const contact = (before: unknown, after: unknown): Change => ({
    field: 'primaryContactId',
    before,
    after,
  })

  /** Клиент записей; `asked` — что запросили, по порядку. */
  function fakeRecords(more: Partial<RecordNameSource['api']> = {}) {
    const asked: string[] = []
    const organizations: Record<string, string> = {
      [STUDIO]: 'Студія Вигадана',
      [SCHOOL]: 'Школа Вигадана',
    }
    const contacts: Record<string, { firstName: string; lastName: string | null }> = {
      [IRYNA]: { firstName: 'Ірина', lastName: 'Вигадана' },
      [PHONE]: { firstName: '+380 50', lastName: '123 45 67' },
      [EMAIL]: { firstName: 'iryna@example.com', lastName: null },
    }
    const answer = async <T,>(found: T | undefined): Promise<T> => {
      // Как у сети: ответ позже открытия карточки, а не в ту же миллисекунду.
      await new Promise((done) => setTimeout(done, 5))
      if (found === undefined) throw new Error('404')
      return found
    }
    const api: RecordNameSource['api'] = {
      organization: (_projectId, id) => {
        asked.push(id)
        const name = organizations[id]
        return more.organization?.(_projectId, id) ?? answer(name ? { name } : undefined)
      },
      contact: (_projectId, id) => {
        asked.push(id)
        return more.contact?.(_projectId, id) ?? answer(contacts[id])
      },
    }
    return { api, asked, organizations }
  }

  function show(
    changes: Change[],
    {
      api,
      later = [],
      permissions = accessOf('admin').permissions,
      language = 'uk',
      cache = new QueryClient(),
    }: {
      api: RecordNameSource['api']
      later?: Change[]
      permissions?: RecordNameSource['permissions']
      language?: Language
      cache?: QueryClient
    },
  ) {
    const records = { api, projectId: PROJECT_ALPI.id, permissions }
    render(
      <I18nextProvider i18n={createI18n(language)}>
        <QueryClientProvider client={cache}>
          <Rows records={records} changes={changes} later={later} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
    return cache
  }
  const lines = () => screen.getAllByRole('listitem').map((item) => item.textContent)
  const expectLines = (expected: string[]) => waitFor(() => expect(lines()).toEqual(expected))
  /** Все запросы завершены: названий больше не прибавится. */
  const settled = (cache: QueryClient) => waitFor(() => expect(cache.isFetching()).toBe(0))

  it('контакт поставлен и убран (тикет crm-deals/21): пустая сторона — прочерк', async () => {
    const { api } = fakeRecords()
    show([contact(null, IRYNA), contact(IRYNA, null)], { api })
    await expectLines(['Контакт: — → Ірина Вигадана', 'Контакт: Ірина Вигадана → —'])
  })

  it('видимая организация — названием, удалённая или закрытая — «інший запис»', async () => {
    const { api } = fakeRecords()
    const cache = show([organization(null, STUDIO), organization(STUDIO, GONE)], { api })
    await expectLines([
      'Організація: — → Студія Вигадана',
      'Організація: Студія Вигадана → інший запис',
    ])
    await settled(cache)
    expect(lines()[1]).toBe('Організація: Студія Вигадана → інший запис')
  })

  it('основной контакт — именем; с телефоном или email вместо имени — «Без імені»', async () => {
    const { api } = fakeRecords()
    show([contact(GONE, IRYNA), contact(IRYNA, PHONE), contact(PHONE, EMAIL)], { api })
    await expectLines([
      'Контакт: інший запис → Ірина Вигадана',
      'Контакт: Ірина Вигадана → Без імені',
      'Контакт: Без імені → Без імені',
    ])
  })

  it('по-русски нейтральный текст — «другая запись»', async () => {
    const { api } = fakeRecords()
    show([organization(GONE, STUDIO)], { api, language: 'ru' })
    await expectLines(['Организация: другая запись → Студія Вигадана'])
  })

  it('запросов не больше, чем разных организаций, — и у строк, появившихся позже', async () => {
    const { api, asked } = fakeRecords()
    const cache = show(
      [organization(null, STUDIO), organization(STUDIO, SCHOOL), organization(SCHOOL, GONE)],
      { api, later: [organization(GONE, STUDIO), organization(SCHOOL, null)] },
    )
    await expectLines([
      'Організація: — → Студія Вигадана',
      'Організація: Студія Вигадана → Школа Вигадана',
      'Організація: Школа Вигадана → інший запис',
    ])
    await settled(cache)
    fireEvent.click(screen.getByRole('button', { name: 'ще' }))
    // Ответ уже есть: название сразу, без нейтрального текста на время запроса.
    expect(lines().slice(3)).toEqual([
      'Організація: інший запис → Студія Вигадана',
      'Організація: Школа Вигадана → —',
    ])
    await settled(cache)
    expect(asked.toSorted()).toEqual([STUDIO, SCHOOL, GONE])
  })

  it('строк об организации и контакте нет — запросов нет', async () => {
    const { api, asked } = fakeRecords()
    show([{ field: 'title', before: 'Стара', after: 'Нова' }, organization(null, null)], { api })
    await expectLines(['Назва: Стара → Нова', 'Організація: — → —'])
    expect(asked).toEqual([])
  })

  it('без права «бачити» названия нет, и запроса нет', async () => {
    const { api, asked } = fakeRecords()
    const { permissions } = accessOf('admin')
    permissions.actions.organizations = []
    permissions.actions.contacts = []
    show([organization(null, STUDIO), contact(IRYNA, PHONE)], { api, permissions })
    await expectLines(['Організація: — → інший запис', 'Контакт: інший запис → інший запис'])
    expect(asked).toEqual([])
  })

  describe('в кэше — название, полученное до открытия карточки', () => {
    const key = projectQueryKey(PROJECT_ALPI.id, 'organization', STUDIO)

    function showStale(later: Change[] = []) {
      let resolve: (record: { name: string }) => void = () => {}
      let reject: (error: Error) => void = () => {}
      const { api, asked } = fakeRecords({
        organization: () =>
          new Promise((done, fail) => {
            resolve = done
            reject = fail
          }),
      })
      const cache = new QueryClient()
      cache.setQueryData(key, { name: 'Стара назва' }, { updatedAt: Date.now() - 60_000 })
      show([organization(null, STUDIO)], { api, cache, later })
      return { asked, cache, resolve: () => resolve, reject: () => reject }
    }

    it('до ответа — «інший запис», после — название из ответа', async () => {
      const { cache, resolve } = showStale()
      await waitFor(() => expect(cache.isFetching({ queryKey: key })).toBe(1))
      expect(lines()).toEqual(['Організація: — → інший запис'])
      resolve()({ name: 'Нова назва' })
      await expectLines(['Організація: — → Нова назва'])
    })

    it('отказ — прежнего названия нет ни в этой строке, ни в появившейся позже', async () => {
      const { asked, cache, reject } = showStale([organization(STUDIO, null)])
      await waitFor(() => expect(cache.isFetching({ queryKey: key })).toBe(1))
      reject()(new Error('403'))
      await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('error'))
      expect(cache.getQueryData(key)).toEqual({ name: 'Стара назва' })
      await settled(cache)
      fireEvent.click(screen.getByRole('button', { name: 'ще' }))
      expect(lines()).toEqual(['Організація: — → інший запис', 'Організація: інший запис → —'])
      expect(asked).toEqual([STUDIO])
    })
  })

  it('организацию закрыли после показа — после перечитывания названия нет', async () => {
    const { api, organizations } = fakeRecords()
    const cache = show([organization(null, STUDIO)], { api })
    await expectLines(['Організація: — → Студія Вигадана'])
    delete organizations[STUDIO]
    void cache.invalidateQueries()
    await expectLines(['Організація: — → інший запис'])
  })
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

  // Тикет crm-deals/22: у прежних записей (line) скидки, налога и примечания нет.
  it('скидка, налог, примечание и дробь — было и стало', async () => {
    const terms = {
      quantity: 2.5,
      discount: 12.5,
      discountType: 'percentage',
      tax: 20,
      taxMethod: 'exclusive',
      comment: 'Рання оплата',
    }
    setup(products([line(1)], [line(1, terms)]))
    await expectText(
      'Товари: змінено Курс 1: кількість 1 → 2,5, знижка — → 12,5 %, податок — → 20 % (зверху), примітка — → Рання оплата',
    )
    cleanup()
    const next = { ...terms, discount: 10, discountType: 'amount', taxMethod: 'inclusive' }
    setup(products([line(1, terms)], [line(1, { ...next, comment: null })]), { language: 'ru' })
    await expectText(
      'Товары: изменено Курс 1: скидка 12,5 % → 10 €, налог 20 % (сверху) → 20 % (в цене), примечание Рання оплата → —',
    )
    cleanup()
    setup(products([], [line(1, terms)]))
    await expectText(
      'Товари: додано Курс 1, 2,5 × 100 €, знижка 12,5 %, податок 20 % (зверху), примітка Рання оплата',
    )
  })

  it('примечание «—» — это примечание, а не пустое место', async () => {
    setup(products([], [line(1, { comment: '—' })]))
    await expectText('Товари: додано Курс 1, 1 × 100 €, примітка —')
  })

  it('прежняя запись без новых полей и новая с пустыми — не изменение; мелкая дробь не округляется', async () => {
    const empty = { discount: 0, discountType: 'amount', tax: 0, taxMethod: 'none', comment: null }
    setup(products([line(1), line(2)], [line(1, empty), line(2, { quantity: 0.333333 })]))
    await expectText('Товари: змінено Курс 2: кількість 1 → 0,333333')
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
