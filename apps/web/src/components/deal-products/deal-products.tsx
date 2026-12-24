import {
  DISCOUNT_TYPES,
  type DiscountType,
  discountFits,
  LINE_DISCOUNT_FIELDS,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  LINE_VALUE_FIELDS,
  lineTotal,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  type ProductSummary,
  roundDecimal,
  TAX_METHODS,
  type TaxMethod,
} from '@alpi/shared'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { Field, Input, Select, Textarea } from '../../ui/field.tsx'
import { useLineFormat } from './line-format.ts'
import './deal-products.css'

// Товары сделки (тикеты crm-deals/06 и 13): строки — товар, количество, цена, итог строки;
// добавить, изменить, убрать. «Сума по товарах» сумму сделки не меняет (ответ владельца
// 13.0.4): если они расходятся, кнопка «Підставити» ставит сумму строк в сумму сделки.
// Скидка, налог, примечание и дробное количество — тикет crm-deals/22; сумму строки считает
// lineTotal (packages/shared/src/deal-lines.ts), та же, что на сервере.

export interface ProductLine {
  id: string
  productId: string
  name: string
  quantity: number
  unitPrice: number
  discount: number
  discountType: DiscountType
  tax: number
  taxMethod: TaxMethod
  comment: string | null
  total: number
}

export interface DealProductsProps {
  lines: ProductLine[]
  /** «Сума по товарах»: сумма строк в валюте сделки. */
  productsTotal: number
  /** Сумма сделки. */
  amount: number
  currency: 'EUR' | 'UAH' | 'USD'
  canEdit: boolean
  /** Каталог проекта для новой строки; undefined — ещё загружается. */
  catalogue: ProductSummary[] | undefined
  onAdd: (input: { productId: string; quantity: number; unitPrice?: number }) => Promise<unknown>
  onUpdate: (lineId: string, change: Partial<LineValues>) => Promise<unknown>
  onRemove: (lineId: string) => Promise<unknown>
  onApplyTotal: () => Promise<unknown>
  errorText: (error: unknown) => string
}

/**
 * Число в поле ввода, округлённое до `decimals` знаков: запятая и точка равны, пробелы не мешают.
 * Пусто, не число (и такое длинное, что стало Infinity), меньше нуля или больше `max` — undefined.
 */
function readNumber(value: string, decimals: number, max: number): number | undefined {
  const text = value.replace(/\s/g, '').replace(',', '.')
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) return undefined
  const number = Number(text)
  if (!Number.isFinite(number)) return undefined
  const rounded = roundDecimal(number, decimals)
  return rounded <= max ? rounded : undefined
}

const readPrice = (value: string) => readNumber(value, 2, Number.MAX_VALUE)
const readPercent = (value: string) => readNumber(value, LINE_PERCENT_DECIMALS, 100)
/** Ноль — не количество. */
const readQuantity = (value: string) =>
  readNumber(value, LINE_QUANTITY_DECIMALS, MAX_LINE_QUANTITY) || undefined

export function DealProducts(props: DealProductsProps) {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const money = (value: number) => format.formatMoney(value, props.currency)

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setError(null)
    setBusy(true)
    try {
      await action()
      return true
    } catch (failure) {
      setError(props.errorText(failure))
      return false
    } finally {
      setBusy(false)
    }
  }

  const differs = props.lines.length > 0 && props.productsTotal !== props.amount

  return (
    <div className="deal-products">
      {props.lines.length === 0 ? (
        <p className="deal-products__empty">{t('products.empty')}</p>
      ) : (
        <ul className="deal-products__lines">
          {props.lines.map((line) =>
            props.canEdit ? (
              <LineItem
                key={[line.id, ...LINE_VALUE_FIELDS.map((key) => line[key])].join('|')}
                line={line}
                currency={props.currency}
                money={money}
                busy={busy}
                onSave={(change) => run(() => props.onUpdate(line.id, change))}
                onRemove={() => run(() => props.onRemove(line.id))}
              />
            ) : (
              <LineView key={line.id} line={line} money={money} />
            ),
          )}
        </ul>
      )}
      <p className="deal-products__total">
        <span>{t('products.total')}</span>
        <b data-testid="products-total">{money(props.productsTotal)}</b>
      </p>
      {differs && props.canEdit && (
        <p className="deal-products__differs">
          <span>{t('products.differs', { amount: money(props.amount) })}</span>
          <Button size="sm" busy={busy} onClick={() => run(props.onApplyTotal)}>
            {t('products.apply')}
          </Button>
        </p>
      )}
      {error && (
        <p className="ui-notice" role="alert">
          {error}
        </p>
      )}
      {props.canEdit && (
        <NewLine
          catalogue={props.catalogue}
          currency={props.currency}
          busy={busy}
          onAdd={(input) => run(() => props.onAdd(input))}
        />
      )}
    </div>
  )
}

/** То, что в строке правит человек. */
export type LineValues = Pick<ProductLine, (typeof LINE_VALUE_FIELDS)[number]>

/** Строка в полях ввода; пустые скидка и налог — пустые поля, а не нули. */
interface LineDraft {
  quantity: string
  unitPrice: string
  discount: string
  discountType: DiscountType
  tax: string
  taxMethod: TaxMethod
  comment: string
}

const draftOf = (line: ProductLine): LineDraft => ({
  quantity: String(line.quantity),
  unitPrice: String(line.unitPrice),
  discount: line.discount === 0 ? '' : String(line.discount),
  discountType: line.discountType,
  tax: line.tax === 0 ? '' : String(line.tax),
  taxMethod: line.taxMethod,
  comment: line.comment ?? '',
})

/** Что в полях не так: ключ текста `products.problems`. */
type Problem = 'quantity' | 'unitPrice' | 'discount' | 'discountTooLarge' | 'tax'

/**
 * Поля ввода → значения строки; границы — как в API (apps/api/src/deals/lines.ts). Скидка, которая
 * уже не помещается в строку, не мешает править примечание и налог.
 */
function readDraft(
  line: ProductLine,
  draft: LineDraft,
): { values: LineValues } | { problem: Problem } {
  const quantity = readQuantity(draft.quantity)
  if (quantity === undefined) return { problem: 'quantity' }
  const unitPrice = readPrice(draft.unitPrice)
  if (unitPrice === undefined) return { problem: 'unitPrice' }
  const discount =
    draft.discount.trim() === ''
      ? 0
      : draft.discountType === 'percentage'
        ? readPercent(draft.discount)
        : readPrice(draft.discount)
  if (discount === undefined) return { problem: 'discount' }
  const tax = draft.tax.trim() === '' ? 0 : readPercent(draft.tax)
  if (tax === undefined) return { problem: 'tax' }
  const values: LineValues = {
    quantity,
    unitPrice,
    discount,
    discountType: draft.discountType,
    tax,
    taxMethod: draft.taxMethod,
    comment: draft.comment.trim() || null,
  }
  const samePrice = LINE_DISCOUNT_FIELDS.every((key) => values[key] === line[key])
  return samePrice || discountFits(values) ? { values } : { problem: 'discountTooLarge' }
}

/** Только изменённые поля: остальное мог поменять кто-то ещё. */
function changedValues(line: ProductLine, values: LineValues): Partial<LineValues> {
  const changed = LINE_VALUE_FIELDS.filter((key) => values[key] !== line[key])
  return Object.fromEntries(changed.map((key) => [key, values[key]]))
}

/** Строка без права менять: расчёт словами, пустого нет. */
function LineView({ line, money }: { line: ProductLine; money: (value: number) => string }) {
  const { t } = useTranslation('deal-card')
  const terms = useLineFormat()
  const discount = terms.discount(line, money)
  const tax = terms.tax(line)
  const parts = [
    `${terms.quantity(line.quantity)} × ${money(line.unitPrice)}`,
    ...(discount === null ? [] : [t('products.discountOf', { value: discount })]),
    ...(tax === null ? [] : [t('products.taxOf', { value: tax })]),
  ]
  return (
    <li className="deal-products__line">
      <span className="deal-products__name">{line.name}</span>
      <span className="deal-products__calc">{parts.join(', ')}</span>
      <b className="deal-products__sum">{money(line.total)}</b>
      {line.comment !== null && <p className="deal-products__comment">{line.comment}</p>}
    </li>
  )
}

function LineItem({
  line,
  currency,
  money,
  busy,
  onSave,
  onRemove,
}: {
  line: ProductLine
  currency: DealProductsProps['currency']
  money: (value: number) => string
  busy: boolean
  onSave: (change: Partial<LineValues>) => Promise<boolean>
  onRemove: () => void
}) {
  const { t } = useTranslation('deal-card')
  const [draft, setDraft] = useState(() => draftOf(line))
  const [open, setOpen] = useState(false)
  // Ошибка видна после «Зберегти», а не пока число ещё набирают.
  const [submitted, setSubmitted] = useState(false)
  const problemId = useId()
  const set = (change: Partial<LineDraft>) => setDraft((now) => ({ ...now, ...change }))

  const initial = draftOf(line)
  const changed = LINE_VALUE_FIELDS.some((key) => draft[key] !== initial[key])
  const read = readDraft(line, draft)
  const problem = submitted && 'problem' in read ? read.problem : null
  // Пока правят, сумма строки — та же функция, что на сервере.
  const total = changed && 'values' in read ? lineTotal(read.values) : line.total

  // Пустые скидка, налог и примечание открываются кнопкой; заполненные видны всегда.
  const filled = {
    discount: line.discount !== 0,
    tax: line.tax !== 0 || line.taxMethod !== 'none',
    comment: line.comment !== null,
  }
  const allFilled = filled.discount && filled.tax && filled.comment
  const withTerms = open || filled.discount || filled.tax || filled.comment

  const save = (event: FormEvent) => {
    event.preventDefault()
    setSubmitted(true)
    if (!('values' in read)) return
    const change = changedValues(line, read.values)
    if (Object.keys(change).length > 0) {
      onSave(change)
      return
    }
    // Набрали то же самое иначе («2,0» вместо «2»): менять нечего, поля — как были.
    setDraft(initial)
    setSubmitted(false)
  }
  const invalid = (...problems: Problem[]) =>
    problem !== null && problems.includes(problem)
      ? { 'aria-invalid': true, 'aria-describedby': problemId }
      : {}
  const saveButton = changed && (
    <Button type="submit" size="sm" busy={busy}>
      {t('products.save')}
    </Button>
  )

  return (
    <li className="deal-products__line">
      <form
        className="deal-products__line-form"
        aria-label={t('products.line', { name: line.name })}
        onSubmit={save}
      >
        <span className="deal-products__name">{line.name}</span>
        <Input
          size="sm"
          inputMode="decimal"
          aria-label={t('products.quantity')}
          {...invalid('quantity')}
          value={draft.quantity}
          onChange={(event) => set({ quantity: event.target.value })}
        />
        <Input
          size="sm"
          inputMode="decimal"
          aria-label={t('products.unitPrice')}
          {...invalid('unitPrice')}
          value={draft.unitPrice}
          onChange={(event) => set({ unitPrice: event.target.value })}
        />
        <span className="deal-products__end">
          <b className="deal-products__sum">{money(total)}</b>
          {!withTerms && saveButton}
          {!allFilled && (
            <Button
              size="sm"
              variant="quiet"
              icon
              aria-expanded={open}
              aria-label={t('products.termsOf', { name: line.name })}
              title={t('products.terms')}
              onClick={() => setOpen(!open)}
            >
              <span aria-hidden="true">⋯</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="quiet"
            icon
            busy={busy}
            aria-label={t('products.remove', { name: line.name })}
            title={t('products.remove', { name: line.name })}
            onClick={onRemove}
          >
            <span aria-hidden="true">✕</span>
          </Button>
        </span>
        {withTerms && (
          <div className="deal-products__terms">
            {(open || filled.discount) && (
              <div className="deal-products__term">
                <span aria-hidden="true">{t('products.discount')}</span>
                <Input
                  size="sm"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label={t('products.discount')}
                  {...invalid('discount', 'discountTooLarge')}
                  value={draft.discount}
                  onChange={(event) => set({ discount: event.target.value })}
                />
                <Select
                  size="sm"
                  aria-label={t('products.discountType')}
                  value={draft.discountType}
                  onChange={(event) => {
                    const discountType = DISCOUNT_TYPES.find((v) => v === event.target.value)
                    if (discountType) set({ discountType })
                  }}
                >
                  <option value="percentage">%</option>
                  <option value="amount">{currency}</option>
                </Select>
              </div>
            )}
            {(open || filled.tax) && (
              <div className="deal-products__term">
                <span aria-hidden="true">{t('products.tax')}</span>
                <Input
                  size="sm"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label={t('products.taxRate')}
                  {...invalid('tax')}
                  value={draft.tax}
                  onChange={(event) => set({ tax: event.target.value })}
                />
                <Select
                  size="sm"
                  aria-label={t('products.taxMethod')}
                  value={draft.taxMethod}
                  onChange={(event) => {
                    const taxMethod = TAX_METHODS.find((v) => v === event.target.value)
                    if (taxMethod) set({ taxMethod })
                  }}
                >
                  {TAX_METHODS.map((method) => (
                    <option key={method} value={method}>
                      {t(`products.taxMethods.${method}`)}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {(open || filled.comment) && (
              <Textarea
                className="deal-products__comment-input"
                rows={2}
                maxLength={MAX_LINE_COMMENT_LENGTH}
                aria-label={t('products.comment')}
                placeholder={t('products.comment')}
                value={draft.comment}
                onChange={(event) => set({ comment: event.target.value })}
              />
            )}
            {saveButton}
          </div>
        )}
        {problem && (
          <p id={problemId} className="deal-products__problem" role="alert">
            {t(`products.problems.${problem}`)}
          </p>
        )}
      </form>
    </li>
  )
}

function NewLine({
  catalogue,
  currency,
  busy,
  onAdd,
}: {
  catalogue: ProductSummary[] | undefined
  currency: DealProductsProps['currency']
  busy: boolean
  onAdd: (input: { productId: string; quantity: number; unitPrice?: number }) => Promise<boolean>
}) {
  const { t } = useTranslation('deal-card')
  const [productId, setProductId] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [price, setPrice] = useState('')
  const [problem, setProblem] = useState<Problem | null>(null)
  const hintId = useId()
  // Архивный товар в новую строку не ставится (API ответит 422) — его и не предлагаем.
  const active = (catalogue ?? []).filter((product) => product.archivedAt === null)
  const chosen = active.find((product) => product.id === productId)
  const catalogPrice = chosen?.prices[currency] ?? null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const count = readQuantity(quantity)
    const unitPrice = readPrice(price)
    if (!chosen) return
    // Пустая цена — из каталога; набранная и неверная — не она.
    const wrong =
      count === undefined
        ? 'quantity'
        : unitPrice === undefined && price.trim() !== ''
          ? 'unitPrice'
          : null
    setProblem(wrong)
    if (wrong || count === undefined) return
    const added = await onAdd({
      productId: chosen.id,
      quantity: count,
      ...(unitPrice === undefined ? {} : { unitPrice }),
    })
    if (added) {
      setProductId('')
      setQuantity('1')
      setPrice('')
    }
  }

  return (
    // Поля и «Додати товар» — одной строкой по верху; подсказка цены — под всей строкой, чтобы
    // не выталкивать поле «Ціна» выше соседних (тикет crm-pipedrive-look/54).
    <form className="deal-products__new" aria-label={t('products.add')} onSubmit={submit}>
      <div className="deal-products__new-row">
        <Field label={t('products.product')}>
          <Select
            size="sm"
            value={productId}
            onChange={(event) => setProductId(event.target.value)}
            disabled={catalogue === undefined}
          >
            <option value="">{t('products.choose')}</option>
            {active.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('products.quantity')}>
          <Input
            size="sm"
            inputMode="decimal"
            aria-invalid={problem === 'quantity' || undefined}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        <Field label={t('products.unitPrice')}>
          <Input
            size="sm"
            inputMode="decimal"
            aria-invalid={problem === 'unitPrice' || undefined}
            aria-describedby={hintId}
            placeholder={catalogPrice === null ? '' : String(catalogPrice)}
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
        </Field>
        <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!chosen}>
          {t('products.addButton')}
        </Button>
      </div>
      <p id={hintId} className="deal-products__hint">
        {chosen && catalogPrice === null
          ? t('products.noCatalogPrice', { currency })
          : t('products.priceHint')}
      </p>
      {problem && (
        <p className="deal-products__problem" role="alert">
          {t(`products.problems.${problem}`)}
        </p>
      )}
    </form>
  )
}
