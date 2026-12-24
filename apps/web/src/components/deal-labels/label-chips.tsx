import type { DealLabelSummary } from '@alpi/shared'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LabelChip } from './label-chip.tsx'
import './deal-labels.css'

// Метки сделки чипами (тикет crm-fields/10): у сделки их до 100, поэтому сначала видны первые
// CHIPS_SHOWN в порядке справочника и кнопка «ще N», которая раскрывает остальные; раскрытый
// список сворачивает «Згорнути». «Підсумок» сделки, ячейка списка и выбор меток без права менять.

/** Сколько чипов видно, пока список не раскрыт. */
export const CHIPS_SHOWN = 10

export function LabelChips({
  labels,
  label,
}: {
  /** Метки сделки из справочника (labelsOf). */
  labels: readonly DealLabelSummary[]
  /** Доступное имя списка. */
  label?: string
}) {
  const { t } = useTranslation('deal-labels')
  const [open, setOpen] = useState(false)
  const rest = labels.length - CHIPS_SHOWN
  const shown = open ? labels : labels.slice(0, CHIPS_SHOWN)
  return (
    <ul className="deal-label-picker__chips" aria-label={label}>
      {shown.map((item) => (
        <li key={item.id}>
          <LabelChip label={item} />
        </li>
      ))}
      {rest > 0 && (
        <li>
          <button
            type="button"
            className="deal-label-chips__more"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
          >
            {open ? t('chips.less') : t('chips.more', { n: rest })}
          </button>
        </li>
      )}
    </ul>
  )
}
