export interface HttpsUrl {
  readonly href: string
  readonly hostname: string
}

// Как в notes/html.ts: пакет собирается без библиотек DOM и типов Node, URL есть и там и там.
declare const URL: {
  new (
    text: string,
  ): HttpsUrl & {
    readonly protocol: string
    readonly username: string
    readonly password: string
  }
  canParse(text: string): boolean
}

/**
 * Внешний адрес, который CRM записывает и открывает ссылкой (тикет crm-deals/23): только `https`,
 * без имени и пароля — они прячут настоящий сайт: `https://bank.example@other.example`. Иначе null.
 */
export function parseHttpsUrl(text: string): HttpsUrl | null {
  if (!URL.canParse(text)) return null
  const url = new URL(text)
  return url.protocol === 'https:' && url.username === '' && url.password === '' ? url : null
}
