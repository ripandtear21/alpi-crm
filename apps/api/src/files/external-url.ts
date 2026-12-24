import { parseHttpsUrl } from '@alpi/shared'

/** Наибольшая длина адреса файла-ссылки — как в таблице file (миграция 0079). */
const MAX_EXTERNAL_URL_LENGTH = 2048

/**
 * Адрес файла-ссылки (тикет crm-deals/23) в едином виде (URL.href); не подходит (parseHttpsUrl) или
 * слишком длинный — undefined. Сервер по нему не ходит: ссылку открывает браузер того, кто её нажал.
 */
export function readExternalUrl(raw: unknown): string | undefined {
  const href = typeof raw === 'string' ? parseHttpsUrl(raw)?.href : undefined
  return href === undefined || href.length > MAX_EXTERNAL_URL_LENGTH ? undefined : href
}
