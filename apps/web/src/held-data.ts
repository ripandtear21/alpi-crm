import { useEffect, useRef } from 'react'

/**
 * Данные, на которых стоит открытая форма: последнее, что запрос прочитал, пока она открыта
 * (тикет crm-pipedrive-look/83). После отказа в доступе данные уходят из кэша (denied-data.ts), а
 * форма с введённым остаётся: можно ли сохранить, ответит сервер. Закрылась форма — ушли и они.
 * Только для форм: то, что экран показывает, после отказа исчезает.
 *
 * `key` — о чём данные; сменился — прежние не в счёт.
 */
export function useHeld<T>(value: T | undefined, key = ''): T | undefined {
  const held = useRef({ key, value })
  useEffect(() => {
    if (value !== undefined || held.current.key !== key) held.current = { key, value }
  })
  if (value !== undefined) return value
  return held.current.key === key ? held.current.value : undefined
}
