import { useTranslation } from 'react-i18next'

// Запрос, который база не успела выполнить: API отвечает 503 QUERY_TIMEOUT (apps/api/src/http/
// query-limit.ts, тикет crm-build/24). Человеку — что произошло и что сделать, вместо общего «не
// удалось загрузить»; сам запрос не повторяется: тот же отбор снова упрётся в предел.

export const isQueryTimeout = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'QUERY_TIMEOUT'

/** Повторы запросов по умолчанию: как у TanStack Query (3), но не после предела времени. */
export const retryUnlessTimeout = (failures: number, error: unknown): boolean =>
  !isQueryTimeout(error) && failures < 3

/** Текст отказа чтения: предел времени — свой, иначе `fallback` экрана. */
export function useReadFailureText(): (error: unknown, fallback: string) => string {
  const { t } = useTranslation('common')
  return (error, fallback) => (isQueryTimeout(error) ? t('queryTimeout') : fallback)
}
