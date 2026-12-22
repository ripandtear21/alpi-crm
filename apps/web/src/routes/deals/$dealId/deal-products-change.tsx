import type { ProductSummary } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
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
    }
  })
}

/** Разница списков: добавленные, убранные, изменённые (количество или цена). */
function diffLines(before: Line[], after: Line[]): LineChange[] {
  const old = new Map(before.map((line) => [line.key, line]))
  const kept = new Set(after.map((line) => line.key))
  const added = after.filter((line) => !old.has(line.key))
  const removed = before.filter((line) => !kept.has(line.key))
  const changed = after.flatMap((line): LineChange[] => {
    const was = old.get(line.key)
    if (!was || (was.quantity === line.quantity && was.unitPrice === line.unitPrice)) return []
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

  const number = (value: number | null) => (value === null ? '—' : format.formatNumber(value))
  const money = (value: number | null, currency: string | null) =>
    value === null || currency === null ? number(value) : format.formatMoney(value, currency)
  const name = (line: Line): string => {
    if (line.name !== null) return line.name
    const known = catalogue.data?.find((product) => product.id === line.productId)
    // Пока каталог не пришёл, товар неизвестным не называем.
    if (!known && line.productId !== null && catalogue.isLoading) return '…'
    return known?.name ?? t('changes.products.unknown')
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
        </>
      )
    }
    const quantity = before.quantity !== after.quantity
    const price = before.unitPrice !== after.unitPrice
    return (
      <>
        {title}:{' '}
        {quantity && (
          <>
            {t('changes.products.quantity')} <b>{number(before.quantity)}</b> →{' '}
            <b>{number(after.quantity)}</b>
          </>
        )}
        {quantity && price && ', '}
        {price && (
          <>
            {t('changes.products.price')} <b>{money(before.unitPrice, currencies.before)}</b> →{' '}
            <b>{money(after.unitPrice, currencies.after)}</b>
          </>
        )}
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
