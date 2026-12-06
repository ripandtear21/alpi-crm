import { useTranslation } from 'react-i18next'
import { useFormat } from '../../../format/format-provider.tsx'
import type { DealCurrency } from '../deals-api.ts'

// Итог сделок в гривнах по курсу НБУ (тикет crm-rates/02) — шапка колонки канбана и строка
// итогов списка сделок: «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на <дата>» (дата — по личным настройкам).
// Курса нет — суммы по валютам, как раньше, и пометка «курс НБУ недоступний».
// Шапка колонки канбана (тикет crm-pipedrive-look/11, решение владельца 2026-12-04 по вопросу 2,
// вариант А) — вариант `compact`: одна короткая сумма, всё остальное — в подсказке. При ответе Б
// («€сумма») меняется только он.

export interface UahTotalProps {
  /** Суммы по валютам: только валюты, где сделки есть. */
  sums: Partial<Record<DealCurrency, number>>
  /** Итог в гривнах по курсу на `rateDate`; нет — курсов нет. */
  totalUah?: number | undefined
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
  /**
   * Одна строка для шапки колонки канбана: «≈ N ₴», без курса — суммы по валютам через «·»;
   * пометка «курс НБУ недоступний» уходит в подсказку; сумм нет — «0 ₴» без подсказки.
   */
  compact?: boolean
}

export function UahTotal({ sums, totalUah, rateDate, compact = false }: UahTotalProps) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  const bySum = Object.entries(sums).map(
    ([currency, amount]) => [currency, format.formatMoney(amount ?? 0, currency)] as const,
  )
  const rated = totalUah !== undefined && rateDate !== null
  if (compact && bySum.length === 0) {
    return <span className="uah-total">{format.formatMoney(0, 'UAH')}</span>
  }
  if (!rated && !compact) {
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
    rated ? t('totals.rate', { date: format.formatDate(rateDate) }) : t('totals.noRate'),
  ].join(' · ')
  // Подсказка — title для мыши и тот же текст скрыто для скринридера (title он читает не всегда).
  return (
    <span className="uah-total" title={hint}>
      {rated
        ? t('totals.uah', { amount: format.formatMoney(totalUah, 'UAH') })
        : bySum.map(([, text]) => text).join(' · ')}
      <span className="visually-hidden"> ({hint})</span>
    </span>
  )
}
