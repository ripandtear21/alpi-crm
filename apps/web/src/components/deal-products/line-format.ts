import {
  type DiscountType,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  type TaxMethod,
} from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'

/** Количество, скидка и налог строки товара словами: в блоке товаров и в истории сделки. */
export function useLineFormat() {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const percent = (value: number) =>
    `${format.formatNumber(value, { maximumFractionDigits: LINE_PERCENT_DECIMALS })} %`
  return {
    quantity: (value: number) =>
      format.formatNumber(value, { maximumFractionDigits: LINE_QUANTITY_DECIMALS }),
    /** «10 %», «50 €»; скидки нет — null. `money` — сумма в валюте строки. */
    discount: (
      line: { discount: number; discountType: DiscountType },
      money: (value: number) => string,
    ): string | null => {
      if (line.discount === 0) return null
      return line.discountType === 'percentage' ? percent(line.discount) : money(line.discount)
    },
    /** «20 % (зверху)»; налога нет — null. */
    tax: (line: { tax: number; taxMethod: TaxMethod }): string | null =>
      line.tax === 0 && line.taxMethod === 'none'
        ? null
        : `${percent(line.tax)} (${t(`products.taxMethods.${line.taxMethod}`)})`,
  }
}
