import type { Query } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

// Отказ без ответа сервера — одно правило на всё приложение (тикеты crm-pipedrive-look/77, 83).
// Запрос уходит всегда: признак браузера «сети нет» бывает неверным и только объясняет отказ,
// когда сервер не ответил. Ждать сеть правке не даёт networkMode каркаса (session-cache.ts).

/** Сервер ответил отказом: ошибка любого клиента API несёт код ответа, обрыв fetch — нет. */
export function serverAnswered(error: unknown): boolean {
  return error instanceof Error && 'status' in error && typeof error.status === 'number'
}

/** Ответ на первый вопрос об ошибке — при отказе: сеть вернётся, а показанный текст не сменится. */
const asked = new WeakMap<Error, boolean>()

/** Запрос отказал, потому что сети нет: ответа сервера нет, и браузер говорит то же. */
export function isOffline(error: unknown): boolean {
  if (!(error instanceof Error) || serverAnswered(error)) return false
  const known = asked.get(error)
  if (known !== undefined) return known
  const offline = !window.navigator.onLine
  asked.set(error, offline)
  return offline
}

/** Текст «нет сети» для отказа правки; null — дело не в сети, текст выбирает экран. */
export function useOfflineText(): (error: unknown) => string | null {
  const { t } = useTranslation()
  return (error) => (isOffline(error) ? t('errors.offline') : null)
}

/**
 * Показать «не удалось загрузить» вместо данных запроса. Перечитывание оборвалось без ответа
 * сервера — загруженное остаётся, рядом `StaleNotice`; сервер ответил ошибкой — прежние данные
 * не показываются. После отказа в доступе их нет и в кэше (denied-data.ts).
 */
export function loadFailed<Q extends { isError: boolean; data: unknown; error: unknown }>(
  query: Q,
): query is Extract<Q, { isLoadingError: true }> {
  return query.isError && (query.data === undefined || serverAnswered(query.error))
}

/**
 * На экране прежние данные: перечитывание оборвалось без ответа сервера или ждёт, пока браузер
 * сообщит о сети. Следующая страница списка — не перечитывание: о ней говорит сам список.
 */
export function notRefreshed({ state }: Query): boolean {
  if (state.data === undefined || state.fetchMeta?.fetchMore) return false
  if (state.fetchStatus === 'paused') return true
  // Запрос с повторами (метки) ещё идёт, но первая попытка уже оборвалась.
  const retried = state.fetchStatus === 'fetching' ? state.fetchFailureReason : null
  const error = retried ?? state.error
  return error !== null && !serverAnswered(error)
}
