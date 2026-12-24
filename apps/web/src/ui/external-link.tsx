import type { ReactNode } from 'react'

// Ссылка на внешний адрес из данных (тикет crm-deals/23): файл-ссылка и место задачи.

/**
 * Текст целиком — адрес `https` без имени и пароля; иначе null, и он показывается текстом.
 * Имя в адресе прячет настоящий сайт: `https://bank.example@other.example`.
 */
export function httpsUrl(text: string | null): URL | null {
  const value = text?.trim() ?? ''
  if (!/^https:\/\/\S+$/i.test(value) || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.username === '' && url.password === '' ? url : null
}

/** Новая вкладка; сайту не передаётся ни адрес страницы CRM, ни доступ к её окну. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}
