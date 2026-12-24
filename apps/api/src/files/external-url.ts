/** Наибольшая длина адреса файла-ссылки — как в таблице file (миграция 0079). */
const MAX_EXTERNAL_URL_LENGTH = 2048

/**
 * Адрес файла-ссылки (тикет crm-deals/23): только `https`, без имени и пароля в адресе — иначе
 * undefined. Возвращает адрес в едином виде (URL.href). Сервер по нему не ходит: ссылку открывает
 * браузер того, кто её нажал.
 */
export function readExternalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return undefined
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
  return url.href.length > MAX_EXTERNAL_URL_LENGTH ? undefined : url.href
}
