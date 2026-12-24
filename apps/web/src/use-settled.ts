import { useEffect, useState } from 'react'

/** Пауза в наборе перед поиском на сервере: не запрос на каждую букву. */
export const SEARCH_DELAY_MS = 250

/** `value`, каким оно было, когда набор остановился на `delayMs`; пока ждём — прежнее. */
export function useSettled(value: string, delayMs: number): string {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return settled
}

/**
 * Пора ли искать `text`: набор остановился. Запрос хранится под ключом с самим `text`, поэтому
 * запоздавший ответ на прежний текст нового не затирает.
 */
export const useSearchReady = (text: string): boolean => useSettled(text, SEARCH_DELAY_MS) === text
