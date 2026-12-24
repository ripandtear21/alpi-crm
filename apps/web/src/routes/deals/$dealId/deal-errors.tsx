import { useTranslation } from 'react-i18next'
import { readRequiredFieldsMissing } from '../../../components/custom-fields/required-fields.ts'
import { useMissingFieldsText } from '../../../components/custom-fields/required-fields-form.tsx'
import { useFillErrorText } from '../../../components/custom-fields/system-fields-form.tsx'
import { ParticipantAlreadyCreatedError } from '../../../components/participants/new-participant.ts'
import { useOfflineText } from '../../../offline.ts'
import { DealCardApiError } from './deal-card-api.ts'

// Отказы API на действия карточки.

/**
 * Текст отказа по коду; неизвестный код — общий текст. Незаполненные обязательные поля
 * (тикет crm-fields/04) — со списком названий.
 */
export function useCardErrorText() {
  const { t } = useTranslation('deal-card')
  const missingText = useMissingFieldsText()
  const fillErrorText = useFillErrorText()
  const offlineText = useOfflineText()
  return (error: unknown): string => {
    const offline = offlineText(error)
    if (offline) return offline
    if (error instanceof ParticipantAlreadyCreatedError) {
      return t('participants.alreadyCreated', { name: error.contactName })
    }
    const code = error instanceof DealCardApiError ? error.code : ''
    const missing =
      error instanceof DealCardApiError ? readRequiredFieldsMissing(code, error.details) : null
    if (missing) {
      return t(`errors.${code}`, {
        fields: missingText(missing),
        defaultValue: t('errors.unknown'),
      })
    }
    return fillErrorText(error) ?? t(`errors.${code}`, { defaultValue: t('errors.unknown') })
  }
}

export function ActionError({ error }: { error: unknown }) {
  const errorText = useCardErrorText()
  if (error === null || error === undefined) return null
  return (
    <p className="ui-notice" role="alert">
      {errorText(error)}
    </p>
  )
}
