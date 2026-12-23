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
 * сервера — загруженное остаётся; сервер отказал (нет права, ошибка) — прежние данные убираются.
 */
export function loadFailed<Q extends { isError: boolean; data: unknown; error: unknown }>(
  query: Q,
): query is Extract<Q, { isLoadingError: true }> {
  return query.isError && (query.data === undefined || serverAnswered(query.error))
}
