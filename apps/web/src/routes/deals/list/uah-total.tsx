import { useTranslation } from 'react-i18next'
import { formatMoney } from '../../../components/deal-card/deal-card.tsx'
import type { DealCurrency } from '../deals-api.ts'

// Итог сделок в гривнах по курсу НБУ (тикет crm-rates/02) — шапка колонки канбана и строка
// итогов списка сделок: «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на ДД.ММ.РРРР».
// Курса нет — суммы по валютам, как раньше, и пометка «курс НБУ недоступний».

export interface UahTotalProps {
  /** Суммы по валютам: только валюты, где сделки есть. */
  sums: Partial<Record<DealCurrency, number>>
  /** Итог в гривнах по курсу на `rateDate`; нет — курсов нет. */
  totalUah?: number | undefined
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
}

/** ГГГГ-ММ-ДД → ДД.ММ.РРРР: календарная дата строкой, без часового пояса. */
function formatRateDate(date: string): string {
  const [year, month, day] = date.split('-')
  return `${day}.${month}.${year}`
}

export function UahTotal({ sums, totalUah, rateDate }: UahTotalProps) {
  const { t, i18n } = useTranslation('deals')
  const bySum = Object.entries(sums).map(
    ([currency, amount]) => [currency, formatMoney(amount ?? 0, currency, i18n.language)] as const,
  )
  if (totalUah === undefined || rateDate === null) {
    return (
      <>
        {bySum.map(([currency, text]) => (
          <span key={currency}>{text}</span>
        ))}
        <span className="uah-total__no-rate">{t('totals.noRate')}</span>
      </>
    )
  }
  const hint = [
    ...bySum.map(([, text]) => text),
    t('totals.rate', { date: formatRateDate(rateDate) }),
  ].join(' · ')
  // Подсказка — title для мыши и тот же текст скрыто для скринридера (title он читает не всегда).
  return (
    <span className="uah-total" title={hint}>
      {t('totals.uah', { amount: formatMoney(totalUah, 'UAH', i18n.language) })}
      <span className="visually-hidden"> ({hint})</span>
    </span>
  )
}
