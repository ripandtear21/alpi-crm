import { type HttpsUrl, parseHttpsUrl } from '@alpi/shared'
import type { ReactNode } from 'react'

// Ссылка на внешний адрес из данных (тикет crm-deals/23): файл-ссылка и место задачи.

/** Текст целиком — внешний адрес (parseHttpsUrl); иначе null, и он показывается текстом. */
export function httpsUrl(text: string | null): HttpsUrl | null {
  const value = text?.trim() ?? ''
  return /^https:\/\/\S+$/i.test(value) ? parseHttpsUrl(value) : null
}

/** Новая вкладка; сайту не передаётся ни адрес страницы CRM, ни доступ к её окну. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}
