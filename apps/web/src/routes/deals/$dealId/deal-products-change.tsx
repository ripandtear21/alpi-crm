import {
  DISCOUNT_TYPES,
  type DiscountType,
  type ProductSummary,
  TAX_METHODS,
  type TaxMethod,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { Fragment, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useLineFormat } from '../../../components/deal-products/line-format.ts'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../../components/project-switcher/current-project.tsx'
import { rawValue } from '../../../components/timeline/raw-value.ts'
import { useFormat } from '../../../format/format-provider.tsx'

// Изменение товаров в ленте сделки (тикет crm-integrations-api/26): API пишет поле `products`
// «было → стало» всем списком строк (apps/api/src/deals/lines.ts), лента показывает только
// разницу: что добавлено, убрано и что изменено в строке. Строки сопоставляются по id: один товар
// может стоять в сделке дважды.

/** Сколько изменившихся строк видно; остальные — «ще N». */
const SHOWN = 5

/** Строка товара из истории; чего в записи нет — null. */
interface Line {
  key: string
  productId: string | null
  name: string | null
  quantity: number | null
  unitPrice: number | null
  /** Скидка, налог и примечание; в записях до тикета crm-deals/22 их нет — как пустые. */
  discount: number
  discountType: DiscountType
  tax: number
  taxMethod: TaxMethod
  comment: string | null
}

interface LineChange {
  kind: 'added' | 'removed' | 'changed'
  before: Line | null
  after: Line | null
}

const textOrNull = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null)
const numberOrNull = (value: unknown) => (typeof value === 'number' ? value : null)

/** Строки товаров из значения истории; null — это не список строк. */
function readLines(value: unknown): Line[] | null {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) return null
  return value.map((item: unknown, index) => {
    const line = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
    return {
      key: textOrNull(line.id) ?? `#${index}`,
      productId: textOrNull(line.productId),
      name: textOrNull(line.name),
      quantity: numberOrNull(line.quantity),
      unitPrice: numberOrNull(line.unitPrice),
      discount: numberOrNull(line.discount) ?? 0,
      discountType: DISCOUNT_TYPES.find((type) => type === line.discountType) ?? 'percentage',
      tax: numberOrNull(line.tax) ?? 0,
      taxMethod: TAX_METHODS.find((method) => method === line.taxMethod) ?? 'none',
      comment: textOrNull(line.comment),
    }
  })
}

/** Что изменилось в строке. Вид нулевой скидки не важен: её нет. */
const LINE_PARTS = {
  quantity: (a: Line, b: Line) => a.quantity !== b.quantity,
  price: (a: Line, b: Line) => a.unitPrice !== b.unitPrice,
  discount: (a: Line, b: Line) =>
    a.discount !== b.discount || (a.discount !== 0 && a.discountType !== b.discountType),
  tax: (a: Line, b: Line) => a.tax !== b.tax || a.taxMethod !== b.taxMethod,
  comment: (a: Line, b: Line) => a.comment !== b.comment,
}
type LinePart = keyof typeof LINE_PARTS

const changedParts = (before: Line, after: Line) =>
  (Object.keys(LINE_PARTS) as LinePart[]).filter((part) => LINE_PARTS[part](before, after))

/** Разница списков: добавленные, убранные, изменённые. */
function diffLines(before: Line[], after: Line[]): LineChange[] {
  const old = new Map(before.map((line) => [line.key, line]))
  const kept = new Set(after.map((line) => line.key))
  const added = after.filter((line) => !old.has(line.key))
  const removed = before.filter((line) => !kept.has(line.key))
  const changed = after.flatMap((line): LineChange[] => {
    const was = old.get(line.key)
    if (!was || changedParts(was, line).length === 0) return []
    return [{ kind: 'changed', before: was, after: line }]
  })
  return [
    ...added.map((line): LineChange => ({ kind: 'added', before: null, after: line })),
    ...removed.map((line): LineChange => ({ kind: 'removed', before: line, after: null })),
    ...changed,
  ]
}

/** Валюта цен «было» и «стало»; null — неизвестна, цена показывается без валюты. */
export interface ChangeCurrencies {
  before: string | null
  after: string | null
}

export function ProductsChange({
  before,
  after,
  currencies,
  loadProducts,
}: {
  before: unknown
  after: unknown
  currencies: ChangeCurrencies
  /** Каталог проекта: запрашивается, только если в истории нет названия товара. */
  loadProducts: () => Promise<ProductSummary[]>
}) {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const projectId = useCurrentProject().current?.id ?? ''
  const oldLines = readLines(before)
  const newLines = readLines(after)
  const changes = oldLines && newLines ? diffLines(oldLines, newLines) : []
  const shown = changes.slice(0, SHOWN)
  const nameless = shown.some(({ before, after }) => {
    const line = after ?? before
    return line !== null && line.name === null && line.productId !== null
  })
  const catalogue = useQuery({
    queryKey: projectQueryKey(projectId, 'products'),
    queryFn: loadProducts,
    enabled: nameless,
    retry: false,
  })

  const terms = useLineFormat()
  const number = (value: number | null) => (value === null ? '—' : terms.quantity(value))
  const money = (value: number | null, currency: string | null) =>
    value === null || currency === null ? number(value) : format.formatMoney(value, currency)
  const name = (line: Line): string => {
    if (line.name !== null) return line.name
    const known = catalogue.data?.find((product) => product.id === line.productId)
    // Пока каталог не пришёл, товар неизвестным не называем.
    if (!known && line.productId !== null && catalogue.isLoading) return '…'
    return known?.name ?? t('changes.products.unknown')
  }

  /** Значение части строки: «2,5», «100 €», «10 %», «20 % (зверху)»; пусто — null. */
  const partValue = (part: LinePart, line: Line, currency: string | null): string | null => {
    switch (part) {
      case 'quantity':
        return number(line.quantity)
      case 'price':
        return money(line.unitPrice, currency)
      case 'discount':
        return terms.discount(line, (value) => money(value, currency))
      case 'tax':
        return terms.tax(line)
      case 'comment':
        return line.comment
    }
  }

  const describe = ({ kind, before, after }: LineChange): ReactNode => {
    const line = after ?? before
    if (!line) return null
    const title = (
      <>
        {t(`changes.products.${kind}`)} <b>{name(line)}</b>
      </>
    )
    if (!before || !after) {
      const currency = after ? currencies.after : currencies.before
      const parts = [
        ...(line.quantity === null ? [] : [number(line.quantity)]),
        ...(line.unitPrice === null ? [] : [money(line.unitPrice, currency)]),
      ]
      return (
        <>
          {title}
          {parts.length > 0 && `, ${parts.join(' × ')}`}
          {(['discount', 'tax', 'comment'] as const)
            .map((part) => [part, partValue(part, line, currency)] as const)
            .filter(([, value]) => value !== null)
            .map(([part, value]) => `, ${t(`changes.products.${part}`)} ${value}`)}
        </>
      )
    }
    return (
      <>
        {title}:{' '}
        {changedParts(before, after).map((part, index) => (
          <Fragment key={part}>
            {index > 0 && ', '}
            {t(`changes.products.${part}`)}{' '}
            <b>{partValue(part, before, currencies.before) ?? '—'}</b> →{' '}
            <b>{partValue(part, after, currencies.after) ?? '—'}</b>
          </Fragment>
        ))}
      </>
    )
  }

  const label = t('fields.products')
  if (!oldLines || !newLines) {
    return (
      <>
        {label}: <b>{rawValue(before)}</b> → <b>{rawValue(after)}</b>
      </>
    )
  }
  const [first] = shown
  if (!first) {
    return (
      <>
        {label}: {t('changes.products.same')}
      </>
    )
  }
  if (changes.length === 1) {
    return (
      <>
        {label}: {describe(first)}
      </>
    )
  }
  return (
    <>
      {label}:
      <ul className="timeline__change-list">
        {shown.map((change) => (
          <li key={`${change.kind}-${(change.after ?? change.before)?.key}`}>{describe(change)}</li>
        ))}
        {changes.length > SHOWN && (
          <li>{t('changes.products.more', { n: changes.length - SHOWN })}</li>
        )}
      </ul>
    </>
  )
}
