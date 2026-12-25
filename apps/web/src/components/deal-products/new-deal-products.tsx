import {
  type CurrencyCode,
  lineTotal,
  MAX_NEW_DEAL_LINES,
  type ProductSummary,
  sumLineTotals,
} from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { Combobox } from '../../ui/combobox.tsx'
import {
  catalogPrice,
  fieldOfProblem,
  type LineDraft,
  type LineError,
  LineFields,
  type LineTerms,
  type LineValues,
  type Problem,
  readDraft,
} from './deal-products.tsx'
import './deal-products.css'

// Товары окна «Нова угода» (тикет crm-deals/31): строки ещё не записаны, их держит окно и шлёт вместе
// со сделкой. Поля и проверки — как у строки в карточке (deal-products.tsx). Товар из списка сразу
// становится строкой. Набранный, но не выбранный текст держит окно: молча создать сделку без этого
// товара оно не даст. Пустая цена — из каталога. Сумму сделки строки не меняют: рядом «Сума по
// товарах» и «Підставити».

/** Строка окна: поля ввода и товар каталога. */
export interface NewProductLine {
  key: number
  product: ProductSummary
  draft: LineDraft
  /** Открыты скидка, налог и примечание. */
  termsOpen: boolean
}

/** Строка в `products` запроса; нет цены — из каталога, нет остального — как у пустых полей. */
export type NewLineInput = Pick<LineValues, 'quantity'> &
  Partial<Omit<LineValues, 'quantity'>> & { productId: string }

const EMPTY_DRAFT: LineDraft = {
  quantity: '1',
  unitPrice: '',
  discount: '',
  discountType: 'percentage',
  tax: '',
  taxMethod: 'none',
  comment: '',
}

/** Чего не хватает строке: ошибка полей или нет цены ни в поле, ни в каталоге. */
export type NewLineProblem = Problem | 'noCatalogPrice'

export function readNewLine(
  { product, draft }: Pick<NewProductLine, 'product' | 'draft'>,
  currency: CurrencyCode,
): { input: NewLineInput; total: number } | { problem: NewLineProblem } {
  const typed = draft.unitPrice.trim() !== ''
  const price = catalogPrice(product, currency)
  if (!typed && price === null) return { problem: 'noCatalogPrice' }
  const read = readDraft(typed ? draft : { ...draft, unitPrice: String(price) })
  if ('problem' in read) return read
  const { quantity, unitPrice, discount, discountType, tax, taxMethod, comment } = read.values
  return {
    total: lineTotal(read.values),
    input: {
      productId: product.id,
      quantity,
      ...(typed ? { unitPrice } : {}),
      ...(discount === 0 ? {} : { discount, discountType }),
      ...(tax === 0 && taxMethod === 'none' ? {} : { tax, taxMethod }),
      ...(comment === null ? {} : { comment }),
    },
  }
}

/** Тексты ошибок строки: разбора полей до запроса и отказа API. */
export function useNewLineErrors() {
  const { t } = useTranslation('deal-card')
  const ofProblem = (problem: NewLineProblem, currency: CurrencyCode): LineError =>
    problem === 'noCatalogPrice'
      ? { field: 'unitPrice', text: t('products.noCatalogPrice', { currency }) }
      : { field: fieldOfProblem(problem), text: t(`products.problems.${problem}`) }
  /** `field` — конец пути отказа: `products.1.discount` → `discount`. */
  const ofRefusal = (code: string, field: string | undefined): LineError => {
    const known = (['quantity', 'unitPrice', 'discount', 'tax'] as const).find((f) => f === field)
    return {
      field: known ?? null,
      text:
        code === 'INVALID_DEAL' && known
          ? t(`products.problems.${known}`)
          : t(`errors.${code}`, { defaultValue: t('errors.unknown') }),
    }
  }
  return { ofProblem, ofRefusal }
}

const filledTerms = (draft: LineDraft): LineTerms => ({
  discount: draft.discount.trim() !== '',
  tax: draft.tax.trim() !== '' || draft.taxMethod !== 'none',
  comment: draft.comment.trim() !== '',
})

export function NewDealProducts({
  lines,
  onLines,
  errors,
  search,
  onSearch,
  searchError,
  catalogue,
  currency,
  amount,
  onApplyTotal,
}: {
  lines: readonly NewProductLine[]
  onLines: (lines: NewProductLine[]) => void
  /** Ошибки по `key` строки. */
  errors: Readonly<Record<number, LineError>>
  /** Текст в поле «Додати товар». */
  search: string
  onSearch: (search: string) => void
  /** Создать сделку пытались, а набранный товар из списка не выбран. */
  searchError: boolean
  /** Каталог; undefined — ещё загружается. */
  catalogue: readonly ProductSummary[] | undefined
  /** '' — валюты проекта ещё не пришли. */
  currency: CurrencyCode
  /** Сумма сделки в поле окна; null — там не число. */
  amount: number | null
  onApplyTotal: (total: number) => void
}) {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const money = (value: number) =>
    currency === '' ? format.formatNumber(value) : format.formatMoney(value, currency)
  const needle = search.trim().toLocaleLowerCase()
  // Архивный товар в новую строку не ставится — его и не предлагаем.
  const found = (catalogue ?? []).filter(
    (product) => product.archivedAt === null && product.name.toLocaleLowerCase().includes(needle),
  )
  const totals = lines.map((line) => {
    const read = readNewLine(line, currency)
    return 'total' in read ? read.total : null
  })
  const total = totals.includes(null) ? null : sumLineTotals(totals.map((value) => value ?? 0))
  const change = (key: number, next: Partial<NewProductLine>) =>
    onLines(lines.map((line) => (line.key === key ? { ...line, ...next } : line)))

  return (
    <div className="deal-products">
      {lines.length > 0 && (
        <ul className="deal-products__lines">
          {lines.map(({ key, product, draft, termsOpen }, index) => {
            const sum = totals[index] ?? null
            const price = catalogPrice(product, currency)
            return (
              <li key={key} className="deal-products__line">
                <fieldset
                  className="deal-products__line-form deal-products__line-group"
                  aria-label={t('products.line', { name: product.name })}
                >
                  <LineFields
                    name={product.name}
                    draft={draft}
                    onDraft={(next) => change(key, { draft: { ...draft, ...next } })}
                    currency={currency}
                    pricePlaceholder={price === null ? '' : String(price)}
                    total={sum === null ? '—' : money(sum)}
                    error={errors[key] ?? null}
                    filled={filledTerms(draft)}
                    open={termsOpen}
                    onOpen={(open) => change(key, { termsOpen: open })}
                    onRemove={() => onLines(lines.filter((line) => line.key !== key))}
                  />
                </fieldset>
              </li>
            )
          })}
        </ul>
      )}
      {lines.length < MAX_NEW_DEAL_LINES && (
        <Combobox
          label={t('products.addButton')}
          openOnFocus
          value={search}
          onValueChange={onSearch}
          options={found.map((product) => {
            const price = catalogPrice(product, currency)
            return {
              id: product.id,
              label: product.name,
              ...(price === null ? {} : { hint: money(price) }),
            }
          })}
          onSelect={({ id }) => {
            const product = found.find((item) => item.id === id)
            if (!product) return
            const key = Math.max(0, ...lines.map((line) => line.key)) + 1
            onLines([...lines, { key, product, draft: EMPTY_DRAFT, termsOpen: false }])
            onSearch('')
          }}
          placeholder={t('products.choose')}
          {...(searchError ? { error: t('products.notChosen') } : {})}
          {...(catalogue === undefined ? {} : { emptyText: t('products.notFound') })}
        />
      )}
      {lines.length > 0 && (
        <>
          <p className="deal-products__hint">{t('products.priceHint')}</p>
          <p className="deal-products__total">
            <span>{t('products.total')}</span>
            <b data-testid="products-total">{total === null ? '—' : money(total)}</b>
          </p>
          {total !== null && amount !== null && total !== amount && (
            <p className="deal-products__differs">
              <span>{t('products.differs', { amount: money(amount) })}</span>
              <Button size="sm" onClick={() => onApplyTotal(total)}>
                {t('products.apply')}
              </Button>
            </p>
          )}
        </>
      )}
    </div>
  )
}
