import { onlineManager } from '@tanstack/react-query'
import { act } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'

// Сеть — как в браузере: без связи каждый запрос отклоняется сразу, а признак navigator.onLine и
// события online/offline приходят отдельно и могут опоздать или ошибаться.

/**
 * `connected` — запросы доходят до сервера; `reported` — что о сети говорит браузер; `refused` —
 * код, которым сервер отвечает на каждый запрос (401 — сессия истекла, 403 — нет права);
 * `delay` — сколько идёт ответ, мс: экран успевает показать ожидание; `open` — сколько запросов с
 * такой задержкой ещё без ответа.
 */
export const network = {
  connected: true,
  reported: true,
  refused: null as number | null,
  delay: 0,
  open: 0,
}

/** Отказ сервера: код ответа несёт ошибка любого клиента API. */
const refusal = (status: number) => Object.assign(new Error('refused'), { status, code: 'ANY' })

export const report = (online: boolean) => {
  network.reported = online
  window.dispatchEvent(new Event(online ? 'online' : 'offline'))
}

export const goOffline = () =>
  act(async () => {
    network.connected = false
    report(false)
  })

/** Сеть появилась; отложенной правке хватило бы времени уйти. */
export const goOnline = () =>
  act(async () => {
    network.connected = true
    report(true)
    await new Promise((done) => setTimeout(done, 20))
  })

/** Клиент API, запросы которого без связи отклоняются, как fetch браузера. */
export function overNetwork<T extends object>(api: T): T {
  return new Proxy(api, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        if (!network.connected) return Promise.reject(new TypeError('Failed to fetch'))
        const answer = () => {
          if (network.refused !== null) throw refusal(network.refused)
          return value.apply(target, args) as unknown
        }
        if (network.delay === 0 && network.refused === null) return answer()
        network.open += 1
        return new Promise((done) => setTimeout(done, network.delay)).then(answer).finally(() => {
          network.open -= 1
        })
      }
    },
  })
}

/** Подменить сеть в тестах файла: каждый тест начинается со связью. */
export function mockNetwork(): void {
  beforeEach(() => {
    network.connected = true
    network.reported = true
    network.refused = null
    network.delay = 0
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => network.reported)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    onlineManager.setOnline(true)
  })
}
