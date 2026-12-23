import type { QueryClient } from '@tanstack/react-query'

// Сервер отказал в доступе — прочитанное раньше человеку больше не показывают (тикет
// crm-pipedrive-look/83). TanStack Query после отказа хранит прежние данные запроса, и следующий
// обрыв связи заменил бы «нет права» на ошибку сети: экран, который при обрыве оставляет
// загруженное, показал бы скрытое снова. Поэтому данные убираются из кэша, а не прячутся на
// каждом экране: вернёт их только новый удачный ответ сервера.

/** Нет права (403) или сессии (401). Код ответа несёт ошибка любого клиента API. */
function accessDenied(error: unknown): boolean {
  return (
    error instanceof Error && 'status' in error && (error.status === 401 || error.status === 403)
  )
}

/** Запрос, который ещё ни разу не прочитали. */
const UNREAD = { data: undefined, dataUpdatedAt: 0, error: null, status: 'pending' } as const

/**
 * Убирать данные запроса, которому отказали в доступе. Право отняли у человека, а не у одного
 * экрана, и те же записи лежат под ключами других экранов: сохранённое для экранов, которых сейчас
 * нет, убирается вместе с ним и прочитается заново. Открытые запросы ждут своего ответа.
 */
export function dropDeniedData(queryClient: QueryClient): void {
  const cache = queryClient.getQueryCache()
  cache.subscribe((event) => {
    if (event.type !== 'updated') return
    const { action, query: denied } = event
    // `failed` — отказ попытки, за которой запрос повторится сам: последняя может и оборваться.
    if ((action.type !== 'error' && action.type !== 'failed') || !accessDenied(action.error)) return
    // Данных и не было: право не отняли, его не было с самого начала.
    if (denied.state.data === undefined) return
    if (action.type === 'error') denied.setState({ data: undefined, dataUpdatedAt: 0 })
    else denied.setState(UNREAD)
    for (const query of cache.getAll()) {
      const unseen = query !== denied && query.getObserversCount() === 0
      if (unseen && query.state.data !== undefined) query.setState(UNREAD)
    }
  })
}
