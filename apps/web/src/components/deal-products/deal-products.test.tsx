import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { DealProducts, type ProductLine } from './deal-products.tsx'

// Строка товара на экране (тикет crm-deals/22): дробное количество, скидка, налог, примечание.
// Формула суммы — packages/shared/src/deal-lines.test.ts. Данные — выдуманные.

const line = (more: Partial<ProductLine> = {}): ProductLine => ({
  id: 'line-1',
  productId: 'course',
  name: 'Курс',
  quantity: 2,
  unitPrice: 100,
  discount: 0,
  discountType: 'percentage',
  tax: 0,
  taxMethod: 'none',
  comment: null,
  total: 200,
  ...more,
})

const FULL = line({
  quantity: 2.5,
  discount: 10,
  discountType: 'amount',
  tax: 20,
  taxMethod: 'exclusive',
  comment: 'Перша консультація',
  total: 288,
})

async function show(
  lines: ProductLine[],
  {
    canEdit = true,
    language = 'uk',
    currency = 'EUR',
    onUpdate = vi.fn(async () => undefined),
    onAdd = vi.fn(async () => undefined),
  }: {
    canEdit?: boolean
    language?: Language
    currency?: string
    onUpdate?: ReturnType<typeof vi.fn<(id: string, change: object) => Promise<unknown>>>
    onAdd?: ReturnType<typeof vi.fn<(input: object) => Promise<unknown>>>
  } = {},
) {
  const i18n = await createI18n(language)
  render(
    <I18nextProvider i18n={i18n}>
      <DealProducts
        lines={lines}
        productsTotal={lines.reduce((sum, item) => sum + item.total, 0)}
        amount={777}
        currency={currency}
        canEdit={canEdit}
        catalogue={[
          {
            id: 'course',
            name: 'Курс',
            prices: { EUR: 100, UAH: null, USD: null, PLN: 0 },
            archivedAt: null,
            createdAt: '2026-11-01T10:00:00.000Z',
          },
        ]}
        onAdd={onAdd}
        onUpdate={onUpdate}
        onRemove={async () => undefined}
        onApplyTotal={async () => undefined}
        errorText={() => 'Відмова сервера'}
      />
    </I18nextProvider>,
  )
  return { onUpdate, onAdd }
}

const form = () => within(screen.getByRole('form', { name: /^(Рядок|Строка) «Курс»$/ }))
const type = (label: string, value: string) =>
  fireEvent.change(form().getByLabelText(label), { target: { value } })
const save = () => fireEvent.click(form().getByRole('button', { name: 'Зберегти' }))
const openTerms = () =>
  fireEvent.click(form().getByRole('button', { name: 'Знижка, податок, примітка: Курс' }))
const plain = (element: Element | null) => element?.textContent?.replaceAll(' ', ' ')
const sum = () => plain(document.querySelector('.deal-products__sum'))

describe('строка товара', () => {
  it.each([
    ['EUR', '100', 'Порожньо — ціна з каталогу.'],
    ['PLN', '0', 'Порожньо — ціна з каталогу.'],
    ['UAH', '', 'У каталозі немає ціни в UAH — введіть ціну.'],
    ['CZK', '', 'У каталозі немає ціни в CZK — введіть ціну.'],
  ])('новая строка сделки в %s: цена каталога «%s»', async (currency, price, hint) => {
    await show([], { currency })
    const added = within(screen.getByRole('form', { name: 'Новий рядок товару' }))
    fireEvent.change(added.getByRole('combobox'), { target: { value: 'course' } })
    expect(added.getByLabelText('Ціна').getAttribute('placeholder')).toBe(price)
    expect(added.getByText(hint)).toBeTruthy()
  })

  it('простая строка: пустых скидки, налога и примечания не видно, открываются кнопкой', async () => {
    await show([line()])
    expect(form().queryByLabelText('Знижка')).toBeNull()
    expect(form().queryByLabelText('Податок, %')).toBeNull()
    expect(form().queryByLabelText('Примітка')).toBeNull()
    openTerms()
    for (const label of ['Знижка', 'Вид знижки', 'Податок, %', 'Як рахувати податок', 'Примітка']) {
      expect(form().getByLabelText(label)).toBeTruthy()
    }
  })

  it('заполненное видно сразу, пустое — нет; заполнено всё — кнопки нет', async () => {
    await show([line({ discount: 10, total: 180 })])
    expect((form().getByLabelText('Знижка') as HTMLInputElement).value).toBe('10')
    expect(form().queryByLabelText('Примітка')).toBeNull()
    document.body.replaceChildren()
    await show([FULL])
    expect((form().getByLabelText('Кількість') as HTMLInputElement).value).toBe('2.5')
    expect((form().getByLabelText('Вид знижки') as HTMLSelectElement).value).toBe('amount')
    expect((form().getByLabelText('Як рахувати податок') as HTMLSelectElement).value).toBe(
      'exclusive',
    )
    expect(form().queryByRole('button', { name: /^Знижка, податок, примітка/ })).toBeNull()
  })

  it.each(['2,5', '2.5', ' 2,5 ', '2,50'])(
    'количество «%s» — 2,5; отправлено только оно',
    async (text) => {
      const { onUpdate } = await show([line()])
      type('Кількість', text)
      expect(sum()).toBe('250 €')
      save()
      await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('line-1', { quantity: 2.5 }))
    },
  )

  it('сумма строки считается, пока правят; сохраняются только изменённые поля', async () => {
    const { onUpdate } = await show([line()])
    openTerms()
    type('Знижка', '10')
    expect(sum()).toBe('180 €')
    type('Вид знижки', 'amount')
    expect(sum()).toBe('190 €')
    type('Податок, %', '20')
    expect(sum()).toBe('190 €')
    type('Як рахувати податок', 'exclusive')
    expect(sum()).toBe('228 €')
    type('Примітка', '  Домовились \n')
    save()
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith('line-1', {
        discount: 10,
        discountType: 'amount',
        tax: 20,
        taxMethod: 'exclusive',
        comment: 'Домовились',
      }),
    )
  })

  it('очистить поле — убрать скидку, налог и примечание', async () => {
    const { onUpdate } = await show([FULL])
    type('Знижка', '')
    type('Податок, %', '')
    type('Примітка', '')
    save()
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith('line-1', { discount: 0, tax: 0, comment: null }),
    )
  })

  it.each([
    ['Кількість', '0', 'Кількість — число більше нуля, не більше 1 000 000.'],
    ['Кількість', '-1', 'Кількість — число більше нуля, не більше 1 000 000.'],
    ['Кількість', 'дві', 'Кількість — число більше нуля, не більше 1 000 000.'],
    ['Кількість', '1000001', 'Кількість — число більше нуля, не більше 1 000 000.'],
    ['Ціна', '', 'Ціна — число від нуля.'],
    ['Знижка', '-5', 'Знижка — число від нуля, у відсотках — не більше 100.'],
    ['Знижка', '250.01', 'Знижка більша за суму рядка.'],
    ['Податок, %', '101', 'Податок — від 0 до 100 %.'],
  ])('%s «%s» — сообщение после «Зберегти», запроса нет', async (label, value, message) => {
    const { onUpdate } = await show([FULL])
    type(label, value)
    expect(screen.queryByRole('alert')).toBeNull()
    save()
    expect(screen.getByRole('alert').textContent).toBe(message)
    expect(form().getByLabelText(label).getAttribute('aria-invalid')).toBe('true')
    expect(onUpdate).not.toHaveBeenCalled()
    // Исправили — сообщение ушло.
    type(label, '100')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['Кількість', 'Кількість — число більше нуля, не більше 1 000 000.'],
    ['Ціна', 'Ціна — число від нуля.'],
    ['Знижка', 'Знижка — число від нуля, у відсотках — не більше 100.'],
    ['Податок, %', 'Податок — від 0 до 100 %.'],
  ])('%s из 400 цифр — сообщение, экран не падает', async (label, message) => {
    const { onUpdate } = await show([FULL])
    type(label, '9'.repeat(400))
    save()
    expect(screen.getByRole('alert').textContent).toBe(message)
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['Кількість', '2,0', '2'],
    ['Ціна', ' 100.00', '100'],
    ['Знижка', '0', ''],
    ['Податок, %', '0,0', ''],
    ['Примітка', ' ', ''],
  ])('%s «%s» — то же значение: запроса нет, поле прежнее', async (label, value, shown) => {
    const { onUpdate } = await show([line()])
    openTerms()
    type(label, value)
    save()
    expect(onUpdate).not.toHaveBeenCalled()
    expect((form().getByLabelText(label) as HTMLInputElement).value).toBe(shown)
    expect(form().queryByRole('button', { name: 'Зберегти' })).toBeNull()
    // Следующая правка снова молчит до «Зберегти».
    type('Кількість', '0')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('скидка уже не помещается в строку (цену снизил перенос) — примечание сохраняется', async () => {
    const { onUpdate } = await show([
      line({ discount: 300, discountType: 'amount', comment: 'Стара', total: -100 }),
    ])
    expect(sum()).toBe('-100 €')
    type('Примітка', 'Перевірити')
    save()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('line-1', { comment: 'Перевірити' }))
  })

  it('отказ сервера виден, набранное остаётся', async () => {
    await show([line()], { onUpdate: vi.fn(() => Promise.reject(new Error('422'))) })
    type('Кількість', '3,5')
    save()
    expect((await screen.findByRole('alert')).textContent).toBe('Відмова сервера')
    expect((form().getByLabelText('Кількість') as HTMLInputElement).value).toBe('3,5')
  })

  it('без права менять — расчёт словами, полей нет; пустого не называем', async () => {
    await show([FULL, line({ id: 'line-2', name: 'Вебінар' })], { canEdit: false })
    expect(screen.queryByRole('form')).toBeNull()
    const [full, simple] = screen.getAllByRole('listitem')
    expect(plain(full ?? null)).toBe(
      'Курс2,5 × 100 €, знижка 10 €, податок 20 % (зверху)288 €Перша консультація',
    )
    expect(plain(simple ?? null)).toBe('Вебінар2 × 100 €200 €')
  })

  it('по-русски', async () => {
    await show([line({ ...FULL, taxMethod: 'inclusive', total: 240 })], {
      canEdit: false,
      language: 'ru',
    })
    expect(plain(screen.getByRole('listitem'))).toContain('скидка 10 €, налог 20 % (в цене)')
  })
})

describe('новая строка', () => {
  it('цена из 400 цифр — сообщение, экран не падает', async () => {
    const { onAdd } = await show([])
    fireEvent.change(field('Товар'), { target: { value: 'course' } })
    fireEvent.change(field('Ціна'), { target: { value: '9'.repeat(400) } })
    fireEvent.click(screen.getByRole('button', { name: 'Додати товар' }))
    expect(screen.getByRole('alert').textContent).toBe('Ціна — число від нуля.')
    expect(onAdd).not.toHaveBeenCalled()
  })

  const field = (label: string) =>
    within(screen.getByRole('form', { name: 'Новий рядок товару' })).getByLabelText(label)

  it('дробное количество с запятой; неверная цена — сообщение, а не цена каталога', async () => {
    const { onAdd } = await show([])
    fireEvent.change(field('Товар'), { target: { value: 'course' } })
    fireEvent.change(field('Кількість'), { target: { value: '0,5' } })
    fireEvent.change(field('Ціна'), { target: { value: 'сто' } })
    fireEvent.click(screen.getByRole('button', { name: 'Додати товар' }))
    expect(screen.getByRole('alert').textContent).toBe('Ціна — число від нуля.')
    expect(onAdd).not.toHaveBeenCalled()
    fireEvent.change(field('Ціна'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Додати товар' }))
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith({ productId: 'course', quantity: 0.5 }))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
