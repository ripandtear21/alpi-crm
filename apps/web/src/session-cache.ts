import { QueryClient } from '@tanstack/react-query'
import type { AuthApi, Session } from './routes/auth/auth-api.ts'

// Кэш запросов — за вошедшим пользователем (тикет crm-pipedrive-look/68). Ключи запросов
// пользователя не содержат, а ответы сервера зависят от его прав: в одной вкладке ответ одному
// человеку не должен достаться другому. Каркас узнаёт сессию на каждом переходе, и здесь id
// пользователя сравнивается с прежним. Так видны все пути: выход, истёкшая сессия, вход другим
// человеком без выхода. О входе в другой вкладке (cookie общая) сообщает запись в localStorage.
//
// Другому пользователю — новый QueryClient, прежний очищается: его запросы отменены, а правка,
// которая ещё идёт, допишет ответ в прежний кэш, а не в новый. Тот же человек вошёл снова — кэш
// остаётся.
//
// Экраны прежнего снимаются раньше, чем придёт новый кэш (тикет crm-pipedrive-look/77): `viewer`
// меняется, как только вкладка узнала о другом человеке, — до запроса проектов, а по записи другой
// вкладки и до запроса сессии. Каркас рисует экраны только тому, чей это `viewer`; отказ запроса
// его не возвращает.

const USER_KEY = 'alpi.session.user'

/** Чьи ответы лежат в кэше. */
const cacheUsers = new WeakMap<QueryClient, string>()

export interface OpenSession {
  session: Session | null
  /** Кэш вошедшего пользователя. */
  queryClient: QueryClient
  /** Меняется вместе с кэшем: ключ каркаса, чтобы экраны прежнего пользователя снялись. */
  cacheKey: number
}

export interface SessionCache {
  /** Прочитать сессию и отдать кэш её пользователя. */
  open(): Promise<OpenSession>
  /** Другая вкладка сообщила о другом человеке: кто это, скажет следующий `open`. */
  leave(): void
  /** Кому показывать экраны: id; null — вошёл другой, кто — ещё неизвестно; undefined — сессию не читали. */
  viewer(): string | null | undefined
  /** Следить за `viewer`. Возвращает отписку. */
  subscribe(listener: () => void): () => void
}

export function createSessionCache(auth: AuthApi, initial: QueryClient): SessionCache {
  // Правка без сети не ждёт её, а сразу получает отказ (тикет crm-pipedrive-look/77): по умолчанию
  // TanStack Query отложил бы запрос и отправил сам, когда сеть появится, — уже без человека.
  // Новому пользователю настройка переходит вместе с остальными.
  const defaults = initial.getDefaultOptions()
  initial.setDefaultOptions({
    ...defaults,
    mutations: { networkMode: 'always', ...defaults.mutations },
  })
  let queryClient = initial
  let cacheKey = 0
  let asked = 0
  let viewer: string | null | undefined
  const listeners = new Set<() => void>()
  const show = (next: string | null) => {
    if (next === viewer) return
    viewer = next
    for (const listener of listeners) listener()
  }
  return {
    viewer: () => viewer,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    leave() {
      // Ответ о сессии, спрошенный раньше, — о прежнем человеке: экраны он не вернёт.
      asked += 1
      show(null)
    },
    async open() {
      asked += 1
      const request = asked
      const session = await auth.getSession()
      // Ответ, который обогнал более поздний, — уже не о том, кто вошёл: его переход отменён.
      if (session && request === asked) {
        const userId = session.user.id
        const known = cacheUsers.get(queryClient)
        if (known !== undefined && known !== userId) {
          const previous = queryClient
          queryClient = new QueryClient({ defaultOptions: previous.getDefaultOptions() })
          cacheKey += 1
          previous.clear()
        }
        cacheUsers.set(queryClient, userId)
        storeUser(userId)
        show(userId)
      }
      return { session, queryClient, cacheKey }
    },
  }
}

/**
 * Следить, не вошёл ли в другой вкладке другой человек. `pageshow` — страница вернулась из кэша
 * браузера («назад»): событий `storage` она не получала. Возвращает отписку.
 */
export function watchOtherUser(userId: string, onChange: () => void): () => void {
  const check = () => {
    const stored = readUser()
    if (stored !== null && stored !== userId) onChange()
  }
  window.addEventListener('storage', check)
  window.addEventListener('pageshow', check)
  return () => {
    window.removeEventListener('storage', check)
    window.removeEventListener('pageshow', check)
  }
}

function readUser(): string | null {
  try {
    return window.localStorage.getItem(USER_KEY)
  } catch {
    // localStorage недоступен — смену заметит ближайший переход.
    return null
  }
}

function storeUser(userId: string): void {
  try {
    window.localStorage.setItem(USER_KEY, userId)
  } catch {
    // Не записали — другие вкладки заметят смену на своём ближайшем переходе.
  }
}
