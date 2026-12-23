import { type ReactNode, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { SessionCache, SessionTrouble } from '../session-cache.ts'
import { Button } from '../ui/button.tsx'
import { ModalLayerProvider, useModalRegion } from '../ui/modal-region.ts'
import './session-notice.css'

/**
 * Сессию не удалось прочитать (429, сервер недоступен, нет сети): чтение повторяется само
 * (session-cache.ts), а открытый экран с введённым остаётся. Полоса — вокруг экранов, а не в них:
 * при первой загрузке их ещё нет.
 *
 * Без окон она внизу страницы, поверх неё. Открыто окно — полоса встаёт в верхнее из них, строкой
 * под заголовком: снаружи кнопка была бы недоступна, а щелчок по ней закрывал бы окно
 * (ui/modal-region.ts). В окне она занимает своё место и ничего не закрывает.
 */
export function SessionNoticeProvider({
  sessionCache,
  children,
}: {
  sessionCache: SessionCache
  children: ReactNode
}) {
  const [region] = useState(createRegion)
  const addLayer = useModalRegion(region, putRegion)
  return (
    <ModalLayerProvider value={addLayer}>
      {children}
      {createPortal(<SessionNotice sessionCache={sessionCache} region={region} />, region)}
    </ModalLayerProvider>
  )
}

interface NoticeProps {
  sessionCache: SessionCache
  region: HTMLElement
}

function SessionNotice(props: NoticeProps) {
  const { subscribe, trouble: read } = props.sessionCache
  const trouble = useSyncExternalStore(subscribe, read)
  return trouble && <Notice {...props} trouble={trouble} />
}

function Notice({ sessionCache, region, trouble }: NoticeProps & { trouble: SessionTrouble }) {
  const { t } = useTranslation()
  useFocusReturn(region)

  // Уведомления внизу страницы встают над полосой (session-notice.css): им нужна её высота.
  useLayoutEffect(() => {
    const { style } = document.documentElement
    const measure = () =>
      style.setProperty('--session-notice-room', `calc(${region.offsetHeight}px + var(--s-2))`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    return () => {
      observer.disconnect()
      style.removeProperty('--session-notice-room')
    }
  }, [region])

  return (
    <div className="ui-notice">
      {t(`session.${trouble}`)}
      {/* Щелчок не уводит фокус из поля: Safari кнопке его не даёт, и он пропал бы сразу. */}
      <Button
        size="sm"
        onMouseDown={(event) => event.preventDefault()}
        onClick={sessionCache.retry}
      >
        {t('session.retry')}
      </Button>
    </div>
  )
}

const FIELD = 'input, select, textarea, [contenteditable]'

/**
 * Полоса исчезает вместе с кнопкой. Был фокус на ней — он возвращается в поле, где человек был до
 * этого, а если полей не было — туда, откуда он пришёл на кнопку. Поля уже нет на странице — никуда.
 */
function useFocusReturn(region: HTMLElement) {
  useLayoutEffect(() => {
    let previous: HTMLElement | null = null
    const remember = (node: EventTarget | null) => {
      if (!(node instanceof HTMLElement) || node === document.body || region.contains(node)) return
      const kept = previous?.isConnected && previous.matches(FIELD)
      if (node.matches(FIELD) || !kept) previous = node
    }
    const onFocusIn = (event: FocusEvent) => remember(event.target)
    remember(document.activeElement)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      // Очистка идёт до удаления узла: кнопка ещё на странице.
      if (region.contains(document.activeElement)) previous?.focus()
    }
  }, [region])
}

/**
 * Область стоит на странице всегда, пустая не видна: читалка объявляет то, что в неё добавили. Без
 * role="status": эта роль — у сообщений экранов, и пустая область мешала бы их находить.
 */
function createRegion(): HTMLDivElement {
  const region = document.createElement('div')
  region.className = 'session-notice'
  region.setAttribute('aria-live', 'polite')
  return region
}

/** В окне — сразу после заголовка (первого узла Dialog), на странице — последней. */
function putRegion(region: HTMLElement, host: HTMLElement) {
  if (region.parentNode === host) return
  if (host instanceof HTMLDialogElement && host.firstElementChild) {
    host.firstElementChild.after(region)
  } else host.appendChild(region)
}
