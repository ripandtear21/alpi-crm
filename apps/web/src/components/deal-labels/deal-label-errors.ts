import { MAX_DEAL_LABELS_PER_PROJECT, MAX_LABELS_PER_DEAL } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useOfflineText } from '../../offline.ts'
import { DEAL_LABEL_ERROR_CODES, DealLabelsApiError } from './deal-labels-api.tsx'

// Текст отказа API меток (тикет crm-pipedrive-look/01): у кодов справочника и меток на сделке
// (deal-labels-api.tsx, DEAL_LABEL_ERROR_CODES) — свой текст uk и ru, у остальных — общий.

/** Пределы меток для текстов отказов: числа — из @alpi/shared, в переводах их нет. */
export const LABEL_LIMITS = {
  perDeal: MAX_LABELS_PER_DEAL,
  perProject: MAX_DEAL_LABELS_PER_PROJECT,
} as const

export function useDealLabelErrorText(): (error: unknown) => string {
  const { t } = useTranslation('deal-labels')
  const offlineText = useOfflineText()
  return (error) => {
    const code =
      error instanceof DealLabelsApiError
        ? DEAL_LABEL_ERROR_CODES.find((known) => known === error.code)
        : undefined
    return code ? t(`errors.${code}`, LABEL_LIMITS) : (offlineText(error) ?? t('errors.unknown'))
  }
}
