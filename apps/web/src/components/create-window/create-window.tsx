import { createContext, type ReactNode, use, useCallback, useState } from 'react'

type ShowWindow = (window: ReactNode) => void

/** Открытое окно и часть экрана, из которой его открыли; `undefined` — из самого экрана. */
interface Shown {
  window: ReactNode
  part: string | undefined
}

const HostContext = createContext<((window: ReactNode, part?: string) => void) | null>(null)
const PartContext = createContext<string | undefined>(undefined)

/**
 * Место экрана для окна создания (тикет crm-pipedrive-look/83). Кнопка «+ …» стоит на карточке, в
 * строке или колонке, а они после отказа в доступе (401, 403) уходят с экрана: окно внутри них
 * ушло бы вместе с введённым. Здесь оно стоит рядом с экраном: права и воронки получает при
 * открытии и закрывается само или вместе со страницей.
 *
 * `part` — какая часть экрана открыта сейчас (сделка боковой панели канбана). Закрыли или сменили
 * её — закрывается и окно, открытое из неё (CreateWindowPart, тикет 86). Отказ в доступе часть не
 * закрывает: он только убирает её с экрана.
 */
export function CreateWindowHost({
  children,
  part,
}: {
  children: ReactNode
  part?: string | undefined
}) {
  const [shown, setShown] = useState<Shown | null>(null)
  if (shown?.part !== undefined && shown.part !== part) setShown(null)
  const show = useCallback(
    (window: ReactNode, from?: string) => setShown(window === null ? null : { window, part: from }),
    [],
  )
  return (
    <HostContext value={show}>
      {children}
      {shown?.window}
    </HostContext>
  )
}

/** Часть экрана `part`: окна, открытые из неё, закрываются вместе с ней (CreateWindowHost). */
export function CreateWindowPart({ part, children }: { part: string; children: ReactNode }) {
  return <PartContext value={part}>{children}</PartContext>
}

/**
 * Открыть окно создания: `show(<TaskDialog … />)`, закрыть — `show(null)`. `own` надо показать у
 * себя: там окно части, которая стоит без `CreateWindowHost`; с ним — всегда null.
 */
export function useCreateWindow(): { show: ShowWindow; own: ReactNode } {
  const host = use(HostContext)
  const part = use(PartContext)
  const [own, setOwn] = useState<ReactNode>(null)
  return host ? { show: (window) => host(window, part), own: null } : { show: setOwn, own }
}
