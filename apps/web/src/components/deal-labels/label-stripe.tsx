import type { DealLabelSummary } from '@alpi/shared'
import './deal-labels.css'

// Полоска меток сверху карточки сделки (тикет crm-pipedrive-look/01; карточка канбана —
// тикет 10; docs/research/pipedrive-screens.md, §2.3): во всю ширину карточки, несколько меток
// делят её поровну по цветам в порядке справочника. Подсказка при наведении и доступное имя —
// названия меток. Метки, которой уже нет в справочнике (удалили, пока экран был открыт), не
// видно; не осталось ни одной — нет и полоски.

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
  const shown = labelsOf(labelIds, labels)
  if (shown.length === 0) return null
  const names = shown.map((label) => label.name).join(', ')
  return (
    <div className="deal-label-stripe" role="img" aria-label={names} title={names}>
      {shown.map((label) => (
        <span
          key={label.id}
          className={`deal-label-stripe__part deal-label--${label.color}`}
          data-color={label.color}
        />
      ))}
    </div>
  )
}
