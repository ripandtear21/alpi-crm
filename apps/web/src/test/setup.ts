import {
  STARTER_CURRENCIES,
  STARTER_VALUES,
  VALUE_LIST_KEYS,
  VALUE_LIST_PATHS,
} from '@alpi/shared'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { setViewportWidth } from './viewport.ts'

// Глобальные функции Vitest выключены, поэтому Testing Library сама не чистит DOM — чистим здесь.
afterEach(() => {
  cleanup()
  window.localStorage.clear()
  setViewportWidth(1024)
})

// Сеть в тестах (тикет crm-filters/26). Клиенты API по умолчанию настоящие (createAppRouter,
// контексты шапки): тест, который подставил не все, шёл fetch на адрес страницы happy-dom —
// http://localhost:3000, где никто не слушает. Каждый такой запрос печатал ECONNREFUSED (сотни
// строк в выводе Vitest): колокольчик уведомлений и предупреждение о вебхуках в шапке, поля,
// воронки, права проекта и другие запросы экранов.
// - Запросы к /api/v1/notifications получают ответ «тихого» колокольчика по форме NotificationsApi
//   (layout/notifications-bell.tsx): пусто, 0 непрочитанных, напоминание за 15 минут и в 9. Колокольчик
//   есть в шапке каждого экрана.
// - Остальные запросы к адресу страницы не уходят в сеть и не завершаются (как сервер, который
//   не ответил): запрос экрана остаётся в загрузке, отмена (signal) его отклоняет. Не отказ сразу:
//   отказ — ошибка экрана, и её предупреждение появлялось бы раньше проверяемого в тесте
//   (webhook-alert-banner.test.tsx ищет первое role="alert"), а раньше его задерживала сеть.
// - Запросы к /api/v1/view-settings получают настройки вида без выбора (тикет
//   crm-pipedrive-look/13): канбан ждёт их ответа до первых запросов колонок, а клиент настроек —
//   из контекста (routes/deals/view-settings-api.ts), не из createAppRouter. Запись принимается и
//   не запоминается.
// - Запросы на чтение справочников /api/v1/task-results и /api/v1/contact-languages (тикет
//   crm-tasks/19) получают начальные значения проекта: названия и варианты берут из них карточки,
//   формы, ленты и списки. Клиент — из контекста (components/value-lists), не из createAppRouter.
// - Так же /api/v1/currencies (тикет crm-build/38): начальные валюты проекта, по умолчанию EUR.
// Тесты, которые подставляют клиент провайдером или подменяют fetch сами, сюда не доходят.
// Запросы на другие адреса идут как были.
const NOTIFICATIONS_PATH = '/api/v1/notifications'
const VIEW_SETTINGS_PATH = '/api/v1/view-settings'
const NO_VIEW_SETTINGS = {
  dealKanbanSort: { column: 'createdAt', direction: 'desc' },
  kanbanPipelineId: null,
  kanbanSelection: null,
}
const DIRECTORIES = new Map<string, unknown>(
  VALUE_LIST_KEYS.map((list) => [
    `/api/v1/${VALUE_LIST_PATHS[list]}`,
    STARTER_VALUES[list].map((value, index) => ({
      ...value,
      id: `${list}-${value.code}`,
      position: index + 1,
      archivedAt: null,
      used: true,
    })),
  ]),
)
DIRECTORIES.set(
  '/api/v1/currencies',
  STARTER_CURRENCIES.map((code, index) => ({
    code,
    position: index + 1,
    isDefault: index === 0,
    archivedAt: null,
    used: true,
  })),
)
const pageFetch = globalThis.fetch

function quietNotifications(method: string, path: string, body: unknown): unknown {
  if (path === '/unread-count') return { count: 0 }
  if (path === '/read') return {}
  if (path === '/settings') {
    return { reminderMinutes: 15, morningHour: 9, ...(method === 'PUT' ? (body as object) : {}) }
  }
  return { data: [], next_cursor: null }
}

/** Ответ, который не приходит; отмена запроса отклоняет его с причиной отмены. */
function unanswered(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason)
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
  if (url.origin !== window.location.origin) return pageFetch(input, init)
  if (url.pathname === VIEW_SETTINGS_PATH) {
    const change = typeof init?.body === 'string' ? (JSON.parse(init.body) as object) : {}
    return Response.json({ ...NO_VIEW_SETTINGS, ...change })
  }
  const values = DIRECTORIES.get(url.pathname)
  if (values && (init?.method ?? 'GET') === 'GET') return Response.json(values)
  if (!url.pathname.startsWith(NOTIFICATIONS_PATH)) return unanswered(init?.signal)
  // Клиент уведомлений шлёт адрес строкой, тело — строкой JSON.
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null
  const payload = quietNotifications(
    init?.method ?? 'GET',
    url.pathname.slice(NOTIFICATIONS_PATH.length),
    body,
  )
  return Response.json(payload)
}
