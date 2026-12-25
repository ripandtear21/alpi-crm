import { useEffect, useRef, useState } from 'react'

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

/**
 * `value`, а пока `frozen` — каким оно было до этого: пояс поля, в котором уже что-то введено
 * (тикет crm-build/35). Поле стоит на экране постоянно, и пояс могут сменить в другой вкладке:
 * введённое не должно сдвинуться.
 */
export function useFrozen<T>(value: T, frozen: boolean): T {
  const [kept, keep] = useState(() => value)
  if (frozen) return kept
  if (kept !== value) keep(() => value)
  return value
}
