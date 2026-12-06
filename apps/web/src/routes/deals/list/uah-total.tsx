import { useTranslation } from 'react-i18next'
import { useFormat } from '../../../format/format-provider.tsx'
import type { DealCurrency } from '../deals-api.ts'

// Итог сделок в гривнах по курсу НБУ (тикет crm-rates/02) — шапка колонки канбана и строка
// итогов списка сделок: «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на <дата>» (дата — по личным настройкам).
// Курса нет — суммы по валютам, как раньше, и пометка «курс НБУ недоступний».

export interface UahTotalProps {
  /** Суммы по валютам: только валюты, где сделки есть. */
  sums: Partial<Record<DealCurrency, number>>
  /** Итог в гривнах по курсу на `rateDate`; нет — курсов нет. */
  totalUah?: number | undefined
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
}

export function UahTotal({ sums, totalUah, rateDate }: UahTotalProps) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  const bySum = Object.entries(sums).map(
    ([currency, amount]) => [currency, format.formatMoney(amount ?? 0, currency)] as const,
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
    // Дата курса — календарный день ГГГГ-ММ-ДД: модуль пишет его без сдвига пояса.
    t('totals.rate', { date: format.formatDate(rateDate) }),
  ].join(' · ')
  // Подсказка — title для мыши и тот же текст скрыто для скринридера (title он читает не всегда).
  return (
    <span className="uah-total" title={hint}>
      {t('totals.uah', { amount: format.formatMoney(totalUah, 'UAH') })}
      <span className="visually-hidden"> ({hint})</span>
    </span>
  )
}
