import type { ReactNode } from 'react'
import type { DealCurrency } from '../deals-api.ts'

// Итог сделок в гривнах по курсу НБУ (тикет crm-rates/02) — шапка колонки канбана и строка
// итогов списка сделок: «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на ДД.ММ.РРРР».
// Курса нет — суммы по валютам, как раньше, и пометка «курс НБУ недоступний».

export interface UahTotalProps {
  /** Суммы по валютам: только валюты, где сделки есть. */
  sums: Partial<Record<DealCurrency, number>>
  /** Итог в гривнах по курсу на `rateDate`; нет — курсов нет. */
  totalUah?: number
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
}

export function UahTotal(_props: UahTotalProps): ReactNode {
  return null
}
