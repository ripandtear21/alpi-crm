import type { DealLabelSummary } from '@alpi/shared'
import { cx } from '../../ui/cx.ts'
import './deal-labels.css'

// Чип метки сделки (тикет crm-pipedrive-look/01): плашка цвета метки с названием («Підсумок»
// сделки, тикет 26) или цветная точка с названием (выбор меток, настройка — тикет 25).
// Цвет — ключ метки, его токены в обеих темах — deal-labels.css.

export type LabelChipVariant = 'pill' | 'dot'

export function LabelChip({
  label,
  variant = 'pill',
  className,
}: {
  label: Pick<DealLabelSummary, 'name' | 'color'>
  variant?: LabelChipVariant
  className?: string
}) {
  return (
    <span
      className={cx(
        'deal-label-chip',
        `deal-label-chip--${variant}`,
        `deal-label--${label.color}`,
        className,
      )}
    >
      {variant === 'dot' ? <span className="deal-label-chip__dot" aria-hidden="true" /> : null}
      <span className="deal-label-chip__name">{label.name}</span>
    </span>
  )
}
