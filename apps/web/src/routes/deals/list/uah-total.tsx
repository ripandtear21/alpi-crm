import type { CurrencyCode } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../../format/format-provider.tsx'

// Итог сделок в гривнах по курсу НБУ (тикет crm-rates/02) — шапка колонки канбана и строка
// итогов списка сделок: «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на <дата>» (дата — по личным настройкам).
// Курса нет — суммы по валютам, как раньше, и пометка «курс НБУ недоступний».
// Валюта, которой у НБУ нет, итога не прячет: он — по остальным, а её сумма стоит рядом, «без курсу:
// 1 200 PLN» (тикет crm-build/40).
// Шапка колонки канбана (тикет crm-pipedrive-look/11, решение владельца 2026-12-04 по вопросу 2,
// вариант А) — вариант `compact`: одна короткая сумма, всё остальное — в подсказке. При ответе Б
// («€сумма») меняется только он.

type Sums = Partial<Record<CurrencyCode, number>>

/** Деньги сделок в ответах API: этапа канбана и списка. */
export interface DealSums {
  /** Суммы по валютам: только валюты, где сделки есть. */
  sums: Sums
  /** Итог в гривнах по курсу НБУ на `rateDate`; нет — курсов нет или вся сумма в `unrated`. */
  totalUah?: number | undefined
  /** Суммы в валютах без курса: в `totalUah` не входят (тикет crm-build/40). */
  unrated?: Sums | undefined
}

export interface UahTotalProps extends DealSums {
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
  /**
   * Одна строка для шапки колонки канбана: «≈ N ₴», без курса — суммы по валютам через «·»;
   * пометка «курс НБУ недоступний» уходит в подсказку; сумм нет — «0 ₴» без подсказки. Суммы без
   * курса (UnratedSums) шапка ставит сама, своими строками, а когда других нет — вместо итога.
   */
  compact?: boolean
}

export function UahTotal({ sums, totalUah, unrated, rateDate, compact = false }: UahTotalProps) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  const bySum = Object.entries(sums).map(([currency, amount]) => {
    const text = format.formatMoney(amount ?? 0, currency)
    return [currency, unrated?.[currency] ? t('totals.unrated', { amount: text }) : text] as const
  })
  const rated = totalUah !== undefined && rateDate !== null
  if (compact && bySum.length === 0) {
    return <span className="uah-total">{format.formatMoney(0, 'UAH')}</span>
  }
  // Все деньги — в валютах без курса: итога нет, а курсы есть, и «курс НБУ недоступний» был бы неправдой.
  if (!rated && unrated) return <UnratedSums unrated={unrated} />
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
    <>
      <span className="uah-total" title={hint}>
        {rated
          ? t('totals.uah', { amount: format.formatMoney(totalUah, 'UAH') })
          : bySum.map(([, text]) => text).join(' · ')}
        <span className="visually-hidden"> ({hint})</span>
      </span>
      {unrated && !compact && <UnratedSums unrated={unrated} />}
    </>
  )
}

/** «без курсу: 1 200 PLN» — по одной отметке на каждую валюту без курса. */
export function UnratedSums({ unrated }: { unrated: Sums }) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  return Object.entries(unrated).map(([currency, amount]) => (
    <span key={currency} className="uah-total__unrated">
      {t('totals.unrated', { amount: format.formatMoney(amount ?? 0, currency) })}
    </span>
  ))
}
