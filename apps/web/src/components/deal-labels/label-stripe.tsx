import type { DealLabelSummary } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import './deal-labels.css'

// Полоска меток сверху карточки сделки (тикет crm-pipedrive-look/01; карточка канбана —
// тикет 10; docs/research/pipedrive-screens.md, §2.3): во всю ширину карточки, несколько меток
// делят её поровну по цветам в порядке справочника. Подсказка при наведении и доступное имя —
// названия всех меток. Меток больше STRIPE_SHOWN (тикет crm-fields/10, у сделки их до 100) — в
// полоске цвета первых и справа от неё «ще N»; высота карточки от этого не меняется
// (deal-labels.css). Метки, которой уже нет в справочнике (удалили, пока экран был открыт), не
// видно; не осталось ни одной — нет и полоски.

/** Сколько меток показывает полоска: в колонке канбана 184 px часть уже 10 px не разглядеть. */
export const STRIPE_SHOWN = 10

/** Метки сделки из справочника в его порядке; id, которых нет в справочнике, пропущены. */
export function labelsOf(
  labelIds: readonly string[],
  labels: readonly DealLabelSummary[],
): DealLabelSummary[] {
  const wanted = new Set(labelIds)
  return labels.filter((label) => wanted.has(label.id))
}

export function LabelStripe({
  labelIds,
  labels,
}: {
  /** `labelIds` сделки из ответа API. */
  labelIds: readonly string[]
  /** Справочник меток проекта (useDealLabels). */
  labels: readonly DealLabelSummary[]
}) {
  const { t } = useTranslation('deal-labels')
  const all = labelsOf(labelIds, labels)
  if (all.length === 0) return null
  const names = all.map((label) => label.name).join(', ')
  const rest = all.length - STRIPE_SHOWN
  const stripe = (
    <div className="deal-label-stripe" role="img" aria-label={names} title={names}>
      {all.slice(0, STRIPE_SHOWN).map((label) => (
        <span
          key={label.id}
          className={`deal-label-stripe__part deal-label--${label.color}`}
          data-color={label.color}
        />
      ))}
    </div>
  )
  if (rest <= 0) return stripe
  return (
    <div className="deal-label-stripe-row">
      {stripe}
      {/* Для чтения с экрана — лишнее: в имени полоски названия всех меток. */}
      <span className="deal-label-stripe-row__more" aria-hidden="true" title={names}>
        {t('chips.more', { n: rest })}
      </span>
    </div>
  )
}
