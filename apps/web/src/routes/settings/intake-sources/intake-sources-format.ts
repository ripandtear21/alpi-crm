import { type FieldNames, fieldName } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../../format/format-provider.tsx'
import { useOfflineText } from '../../../offline.ts'
import { RolesApiError } from '../roles-api.ts'

// Общее для частей экрана «Джерела» (тикет crm-intake/07): дата и время по личным настройкам
// формата (модуль format/, тикет crm-pipedrive-look/40) и текст отказа API по его коду.

/** `medium` — с секундами: журнал входящих, где важен порядок событий одной минуты. */
export function useDateFormat(timeStyle: 'short' | 'medium' = 'short') {
  const format = useFormat()
  return (value: string) => format.formatDateTime(value, { seconds: timeStyle === 'medium' })
}

export function useErrorText() {
  const { t } = useTranslation('intake-sources')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return code ? t(`errors.${code}`, { defaultValue: t('errors.unknown') }) : t('errors.unknown')
  }
}

/** Название поля сделки на языке интерфейса. */
export function useFieldName() {
  const { i18n } = useTranslation()
  return (names: FieldNames) => fieldName(names, i18n.language === 'ru' ? 'ru' : 'uk')
}
