import { hasNul } from '@alpi/shared'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { AUTH_BASE_PATH } from '../auth/auth.ts'
import { isFileUpload } from '../files/files.ts'
import { problem } from './problem.ts'

// Символ с кодом 0 в запросе (тикет crm-integrations-api/28). PostgreSQL не хранит его ни в text,
// ни в jsonb: строка с ним, дошедшая до базы, — ошибка 500. Поэтому он отклоняется здесь, одним
// местом для всех маршрутов после проверки входа: 400 INVALID_INPUT с путём до разбора маршрутом.
//
// - Проверяются путь и параметры адреса (`%00`) и тело: значения и ключи JSON на любой глубине.
//   Форму читает только Better Auth (вход, `/auth/sign-in/email`): у его маршрутов проверяются и
//   разобранные поля формы — имена и значения. Остальные маршруты читают JSON при любом типе.
// - Тело не меняется и читается копией: маршрут и Better Auth прочтут его как раньше. Не JSON —
//   не наша ошибка: ответит маршрут.
// - Не проверяется загрузка файла: в содержимом нулевые байты законны, а имя файла очищает
//   readFileName. Приём заявок (/intake) стоит раньше: он такой символ убирает, а не отказывает
//   (packages/shared/src/intake/registration.ts).
// - Строки внутри строк отсюда не видны: JSON параметра `filter` проверяет parseFilter
//   (packages/shared/src/filters), курсор — validCursorValue (filters/page.ts).

/** Имя первого параметра адреса или поля формы с символом 0; null — его нет. */
function nulInParams(params: URLSearchParams): string | null {
  for (const [name, value] of params) {
    if (hasNul(name) || hasNul(value)) return name
  }
  return null
}

/** Параметр адреса с символом 0; '' — он в пути; null — адрес чистый. */
function nulInUrl(url: string): string | null {
  // Другой записи этого символа в адресе нет: `%2500` — текст «%00».
  return url.includes('%00') ? (nulInParams(new URL(url).searchParams) ?? '') : null
}

/** Значение внутри тела и дорога к нему: путь собирается, только если символ нашёлся. */
interface Item {
  value: unknown
  key: string
  parent: Item | null
}

function pathOf(item: Item): string {
  const keys: string[] = []
  for (let at: Item = item; at.parent !== null; at = at.parent) keys.unshift(at.key)
  return keys.join('.')
}

/**
 * Путь первого значения с символом 0 в разобранном JSON; символ в ключе — путь его объекта; null —
 * символа нет. Без рекурсии: тело из одних скобок переполнило бы стек.
 */
function nulInJson(body: unknown): string | null {
  const items: Item[] = [{ value: body, key: '', parent: null }]
  // Список растёт во время обхода: дети дописываются в конец.
  for (const item of items) {
    const { value } = item
    if (typeof value === 'string' && hasNul(value)) return pathOf(item)
    if (typeof value !== 'object' || value === null) continue
    for (const [key, child] of Object.entries(value)) {
      if (hasNul(key)) return pathOf(item)
      items.push({ value: child, key, parent: item })
    }
  }
  return null
}

async function nulInBody(c: Context): Promise<string | null> {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return null
  const text = await c.req.raw.clone().text()
  // Поля разбираются так же, как их разберёт Better Auth: по тексту не видно ни сырого байта 0, ни
  // того, что тело, похожее на JSON, прочтут как форму.
  if (c.req.path.startsWith(`${AUTH_BASE_PATH}/`)) {
    const type = c.req.header('content-type')?.toLowerCase() ?? ''
    const field = type.includes('application/x-www-form-urlencoded')
      ? nulInParams(new URLSearchParams(text))
      : null
    if (field !== null) return field
  }
  // В JSON у символа одна запись — `\u0000`: сырой байт 0 внутри строки разбор не пропускает.
  if (!text.includes('\\u0000')) return null
  // JSON — при любом Content-Type: маршруты его не проверяют, а у curl по умолчанию — форма.
  try {
    return nulInJson(JSON.parse(text))
  } catch {
    return null
  }
}

/** Отклоняет запрос с символом 0; ставится после bodyLimit (тело уже ограничено). */
export function rejectNul() {
  return createMiddleware(async (c, next) => {
    if (isFileUpload(c.req.method, c.req.path)) return next()
    const path = nulInUrl(c.req.url) ?? (await nulInBody(c))
    if (path !== null) return problem(c, 400, 'INVALID_INPUT', { details: { path } })
    await next()
  })
}
