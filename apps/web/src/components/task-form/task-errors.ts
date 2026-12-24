import { useTranslation } from 'react-i18next'
import { useOfflineText } from '../../offline.ts'
import { TasksApiError } from './tasks-api.ts'

// Отказ API задач — понятным текстом на языке интерфейса, без кодов и номеров ответа.
// 403 за охватом различается по `details.path`: ответственный вне охвата записи задач или
// сделка вне охвата сделок (apps/api/src/tasks/tasks.ts).

const CODES = [
  'OWNER_NOT_MEMBER',
  'TASK_TYPE_ARCHIVED',
  'TASK_TYPE_NOT_FOUND',
  'TASK_RESULT_ARCHIVED',
  'CONTACT_NOT_FOUND',
  'ORGANIZATION_NOT_FOUND',
  'INVALID_TASK',
] as const

type Code = (typeof CODES)[number]

const isCode = (code: string): code is Code => (CODES as readonly string[]).includes(code)

export function useTaskErrorText(): (error: unknown) => string {
  const { t } = useTranslation('tasks')
  const offlineText = useOfflineText()
  return (error) => {
    if (!(error instanceof TasksApiError)) return offlineText(error) ?? t('errors.unknown')
    if (error.status === 403) {
      if (error.path === 'ownerId') return t('errors.ownerDenied')
      if (error.path === 'dealId') return t('errors.dealDenied')
      return t('errors.denied')
    }
    if (isCode(error.code)) return t(`errors.${error.code}`)
    if (error.status === 404) return t('errors.notFound')
    return t('errors.unknown')
  }
}
