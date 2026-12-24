import { useTranslation } from 'react-i18next'
import { useToast } from '../../ui/toast.tsx'

/** Предупреждения API об ответственном сделки (apps/api/src/deals/owner-access.ts). */
export interface DealWarnings {
  warnings?: string[]
}

/**
 * Роли нового ответственного закрыта воронка сделки (тикет crm-build/33): он назначен, но сделки не
 * увидит. Показывает уведомление, если об этом сказал ответ API.
 */
export function useOwnerWarning() {
  const { t } = useTranslation('deals')
  const toast = useToast()
  return ({ warnings }: DealWarnings, name: string) => {
    if (warnings?.includes('OWNER_PIPELINE_HIDDEN')) toast(t('ownerPipelineHidden', { name }))
  }
}
