import { createContext, type ReactNode, use, useState } from 'react'

type ShowWindow = (window: ReactNode) => void

const HostContext = createContext<ShowWindow | null>(null)

/**
 * Место экрана для окна создания (тикет crm-pipedrive-look/83). Кнопка «+ …» стоит на карточке, в
 * строке или колонке, а они после отказа в доступе (401, 403) уходят с экрана: окно внутри них
 * ушло бы вместе с введённым. Здесь оно стоит рядом с экраном: права и воронки получает при
 * открытии и закрывается само или вместе со страницей.
 */
export function CreateWindowHost({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<ReactNode>(null)
  return (
    <HostContext value={setShown}>
      {children}
      {shown}
    </HostContext>
  )
}

/**
 * Открыть окно создания: `show(<TaskDialog … />)`, закрыть — `show(null)`. `own` надо показать у
 * себя: там окно части, которая стоит без `CreateWindowHost`; с ним — всегда null.
 */
export function useCreateWindow(): { show: ShowWindow; own: ReactNode } {
  const host = use(HostContext)
  const [own, setOwn] = useState<ReactNode>(null)
  return host ? { show: host, own: null } : { show: setOwn, own }
}
