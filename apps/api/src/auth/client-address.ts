import { isForbiddenAddress } from '../events/ssrf.ts'

// Адрес клиента за прокси (тикет crm-build/22). Пределы входа считаются по нему, поэтому ошибка
// настройки прокси опасна и незаметна: адрес не определён или у всех один и тот же внутренний —
// и вся система делит один счётчик. Запросы при этом работают, а сервер пишет предупреждение.
// Публичный адрес чужого прокси (CDN) здесь не узнать: один публичный адрес у всех — это и обычный
// офис. Как проверить после развёртывания — в .env.example.

/** Как часто повторять предупреждение, мс. */
export const ADDRESS_WARNING_EVERY_MS = 60 * 60 * 1000

/** Что не так с адресом клиента; null — всё в порядке. Свой компьютер (loopback) — в порядке. */
export function addressProblem(ip: string | null): string | null {
  if (ip === null) {
    return 'адрес клиента не определён: нет X-Forwarded-For или в нём несколько адресов, а TRUSTED_PROXIES пуст'
  }
  if (isForbiddenAddress(ip, true)) {
    return `адрес клиента внутренний (${ip}): либо клиент в той же локальной сети, что и сервер, и всё в порядке, либо перед Caddy есть ещё прокси, а CADDY_TRUSTED_PROXIES не задан`
  }
  return null
}

/** Проверка адреса каждого запроса: предупреждение — сразу, затем не чаще раза в час. */
export function createAddressWatch(warn: (text: string) => void = console.warn) {
  let quietUntil = 0
  return (ip: string | null): void => {
    const now = Date.now()
    if (now < quietUntil) return
    const problem = addressProblem(ip)
    if (problem === null) return
    quietUntil = now + ADDRESS_WARNING_EVERY_MS
    warn(`Пределы входа, возможно, считают всех клиентов вместе: ${problem}. См. .env.example`)
  }
}
